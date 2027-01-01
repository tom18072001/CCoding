import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { checkRefs, extractRefs } from '../src/tools/refcheck.js';

/** Máy chủ giả: API handle của doi.org (10.1234/* có, còn lại không) + vài trang web. */
async function fakeRefs() {
  const hits: string[] = [];
  const srv = http.createServer((req, res) => {
    const url = req.url ?? '';
    hits.push(url);
    const h = /^\/api\/handles\/(.+)$/.exec(url);
    if (h) {
      const doi = decodeURIComponent(h[1]);
      const ok = doi.startsWith('10.1234/');
      res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ responseCode: ok ? 1 : 100, handle: doi }));
    }
    if (url === '/trang') return res.writeHead(200, { 'content-type': 'text/html' }).end('<p>x</p>');
    if (url === '/chuyen') return res.writeHead(301, { location: '/trang' }).end();
    if (url === '/chan-bot') return res.writeHead(403).end();
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, hits, base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` };
}

test('extractRefs: DOI dạng trần / doi.org / doi: là DOI; URL thường; không trùng', () => {
  const r = extractRefs('Xem https://doi.org/10.1234/ABC, doi: 10.1234/abc và 10.5555/x.y. Trang https://example.org/a). Lại https://example.org/a');
  assert.deepEqual(r, [
    { ref: '10.1234/abc', kind: 'doi' },
    { ref: '10.5555/x.y', kind: 'doi' },
    { ref: 'https://example.org/a', kind: 'url' },
  ]);
  assert.deepEqual(extractRefs('https://x.org/p?token=abc https://x.org/p?u=a@b.vn https://u:p@x.org/ https://x.org/ok?page=2'), [{ ref: 'https://x.org/ok?page=2', kind: 'url' }], 'URL có tham số định danh không gửi đi');
});

test('checkRefs: DOI có/không theo doi.org; URL 2xx/3xx có, 404 không, 403 chưa rõ (không ghi)', async () => {
  const f = await fakeRefs();
  const env = { doi: process.env.CCODING_DOI_URL, priv: process.env.CCODING_WEB_ALLOW_PRIVATE };
  process.env.CCODING_DOI_URL = f.base;
  process.env.CCODING_WEB_ALLOW_PRIVATE = '1';
  try {
    const res = await checkRefs([
      { ref: '10.1234/co', kind: 'doi' },
      { ref: '10.9999/bia', kind: 'doi' },
      { ref: `${f.base}/chuyen`, kind: 'url' },
      { ref: `${f.base}/mat`, kind: 'url' },
      { ref: `${f.base}/chan-bot`, kind: 'url' },
    ]);
    const by = Object.fromEntries(res.map((r) => [r.ref.replace(f.base, ''), r.ok]));
    assert.deepEqual(by, { '10.1234/co': true, '10.9999/bia': false, '/chuyen': true, '/mat': false });
  } finally {
    process.env.CCODING_DOI_URL = env.doi;
    process.env.CCODING_WEB_ALLOW_PRIVATE = env.priv;
    if (env.doi === undefined) delete process.env.CCODING_DOI_URL;
    if (env.priv === undefined) delete process.env.CCODING_WEB_ALLOW_PRIVATE;
    f.srv.close();
  }
});

test('Phòng Nghiên cứu: CCoding kiểm DOI trong sản phẩm trước review — DOI bịa thành lỗi kiểm tra máy, DOI thật là bằng chứng; nhãn Bảo mật không gửi ra ngoài', async () => {
  const f = await fakeRefs();
  process.env.CCODING_DOI_URL = f.base;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-refcheck-'));
  const base = loadConfig();
  const app = createApp({
    dataDir,
    workspacesDir: path.join(dataDir, 'workspaces'),
    runner: 'process',
    runtime: { ...base.runtime, default: 'mock', order: ['mock'] },
    runtimes: { ...base.runtimes, mock: { minDelayMs: 1, maxDelayMs: 5, reviewRejectRate: 0, acceptRejectRate: 0 } },
    tools: { ...base.tools, refCheck: { departments: ['research'], majorFrom: '2000-01-01' } },
    herdr: { ...base.herdr, notify: false, agentPanes: false },
  });
  try {
    // agent giả chép 50 ký tự đầu đề bài vào sản phẩm → sản phẩm có hai DOI, một có thật, một bịa
    const t = app.orchestrator.submit({ brief: 'Tổng quan 10.1234/that và 10.5555/bia', mode: 'department', department: 'research', options: { discussionRounds: 0, maxRevisions: 0 } });
    const d = await app.orchestrator.waitFor(t.id);
    const refs = Object.fromEntries((d.refChecks ?? []).map((r) => [r.ref, r.ok]));
    assert.deepEqual(refs, { '10.1234/that': true, '10.5555/bia': false });
    const run = d.runs[0];
    assert.equal(run.review?.approved, false, 'DOI bịa (major) → không duyệt');
    assert.ok(run.review?.issues.some((i) => i.comment.startsWith('[nguon-khong-ton-tai]') && i.comment.includes('10.5555/bia')));
    assert.ok(app.logs.query({ task: t.id, limit: 500 }).some((e) => e.kind === 'refcheck.done'));
    const n = f.hits.length;
    // nhãn Bảo mật: không gọi ra ngoài
    const ws = fs.mkdtempSync(path.join(dataDir, 'mat-'));
    app.store.saveProject({ id: 'mat', name: 'Mật', department: 'research', workspace: ws, classification: 'confidential', toolAccess: 'read', createdAt: new Date().toISOString() });
    const s = app.orchestrator.submit({ brief: 'Tổng quan 10.1234/that và 10.5555/bia', mode: 'department', department: 'research', projectId: 'mat', options: { discussionRounds: 0, maxRevisions: 0 } });
    const ds = await app.orchestrator.waitFor(s.id);
    assert.equal(ds.classification, 'confidential');
    assert.equal(ds.refChecks, undefined);
    assert.equal(f.hits.length, n);
  } finally {
    delete process.env.CCODING_DOI_URL;
    f.srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backCriteria, backing, evidenceIndex, normRef, refsIn } from '../src/evidence.js';
import type { Task } from '../src/types.js';
import { testApp } from './helpers.js';

test('bằng chứng máy: lệnh đã chạy và đạt, tệp có thật, nguồn đã mở — lời khai suông thì không', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-evidence-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'api.ts'), 'x');
    fs.writeFileSync(path.join(dir, 'research-FINAL.md'), 'x');
    const idx = { commands: ['npm test', 'npm run typecheck', 'pytest tests/ -q'], roots: [dir], refs: new Set([normRef('https://doi.org/10.48550/arXiv.2005.11401')]) };
    assert.match(backing('`npm test` → 42/42 đạt', idx)!, /lệnh/);
    assert.match(backing('Chạy npm run typecheck không lỗi', idx)!, /lệnh/);
    assert.equal(backing('npm run build đạt', idx), undefined, 'lệnh chưa từng chạy');
    assert.match(backing('Xem src/api.ts:12-30', idx)!, /tệp src\/api\.ts/);
    assert.match(backing('research-FINAL.md, mục 3', idx)!, /tệp/);
    assert.equal(backing('Xem src/khong-co.ts', idx), undefined);
    assert.equal(backing('Xem ../ngoai/api.ts', idx), undefined, 'không tra ra ngoài thư mục gốc');
    assert.match(backing('Lewis et al. 10.48550/arxiv.2005.11401.', idx)!, /nguồn/);
    assert.equal(backing('https://example.org/bai-viet', idx), undefined, 'URL chưa mở');
    assert.equal(backing('Báo cáo tổng hợp nói đã xong', idx), undefined);
    assert.equal(backing('Phiên bản 1.2.3 đã cập nhật', idx), undefined, 'số phiên bản không phải tệp');

    const { criteria, downgraded } = backCriteria(
      [
        { name: 'A', result: 'pass', evidence: '`npm test` đạt' },
        { name: 'B', result: 'pass', evidence: 'Theo báo cáo' },
        { name: 'C', result: 'fail', evidence: '' },
      ],
      idx,
    );
    assert.equal(downgraded, 1);
    assert.deepEqual(criteria.map((c) => c.result), ['pass', 'unknown', 'fail']);
    assert.match(criteria[1].evidence, /^Theo báo cáo — CCoding: .*Chưa kiểm được/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refsIn/normRef: DOI dạng URL và dạng trần là một; bỏ dấu câu cuối', () => {
  assert.deepEqual(refsIn('Xem https://doi.org/10.1000/ABC.1), và 10.1000/abc.1; cả https://www.example.org/a/.'), ['10.1000/abc.1', 'example.org/a']);
});

test('evidenceIndex: lệnh kiểm tra của dự án + lệnh kiểm tra agent/reviewer chạy đạt; lệnh khảo sát và lệnh lỗi không tính', () => {
  const task = {
    projectChecks: { latest: [{ command: 'npm test', ok: true }, { command: 'npm run lint', ok: false }] },
    runs: [{ review: { checks: [{ command: 'npx tsc --noEmit', ok: true }, { command: 'git status', ok: true }] } }],
  } as unknown as Task;
  const idx = evidenceIndex(task, os.tmpdir(), [
    { name: 'run_command', args: 'command=pytest -q', ok: true, ms: 1, outputChars: 1 },
    { name: 'run_command', args: 'command=ls -la', ok: true, ms: 1, outputChars: 1 },
    { name: 'run_command', args: 'command=go test ./...', ok: false, ms: 1, outputChars: 1 },
    { name: 'fetch_url', args: 'url=https://arxiv.org/abs/2005.11401', ok: true, ms: 1, outputChars: 1 },
  ]);
  assert.deepEqual(idx.commands.sort(), ['npm test', 'npx tsc --noEmit', 'pytest -q']);
  assert.ok(idx.refs.has('arxiv.org/abs/2005.11401'));
});

test('CTO ghi "Đạt" mà bằng chứng trỏ tới tệp không còn → hạ "Chưa kiểm được", không nghiệm thu, có nhật ký; tắt được theo nhiệm vụ', async () => {
  const app = testApp();
  try {
    const t = app.orchestrator.submit({ brief: 'Thiết kế API quản lý hồ sơ', mode: 'department', department: 'dev', options: { discussionRounds: 0 } });
    const d = await app.orchestrator.waitFor(t.id);
    assert.equal(d.acceptance?.accepted, true, 'CTO (mock) trích tệp báo cáo có thật của phòng');
    // báo cáo của phòng mất → bằng chứng không còn kiểm được
    const fin = d.runs[0].finalPath!;
    fs.renameSync(path.join(app.store.runDir(t.id), fin), path.join(app.store.runDir(t.id), `${fin}.bak`));
    app.orchestrator.resume(t.id, { from: 'accept' });
    const r = await app.orchestrator.waitFor(t.id);
    assert.equal(r.acceptance?.accepted, false);
    assert.ok(r.acceptance!.criteria.every((c) => c.result === 'unknown' && /CCoding: bằng chứng không trỏ tới/.test(c.evidence)));
    assert.equal(r.attention?.reason, 'acceptance');
    assert.ok(app.logs.query({ task: t.id, limit: 500 }).some((e) => e.kind === 'accept.unbacked'));

    const off = app.orchestrator.submit({ brief: 'Thiết kế API quản lý hồ sơ', mode: 'department', department: 'dev', options: { discussionRounds: 0, acceptEvidence: false } });
    assert.equal(off.options.acceptEvidence, false);
    await app.orchestrator.waitFor(off.id);
  } finally {
    app.cleanup();
  }
});

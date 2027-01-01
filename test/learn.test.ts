import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { addCheck, applyProposal, loadQueue, rejectProposal, scanLearning, taskSignals, type LearnQueue } from '../src/learn.js';
import { checkFixtures, parseBuffer } from '../src/buffers.js';
import { createServer } from '../src/server.js';
import { ccodingTools } from '../src/mcp/ccoding.js';
import type { Task } from '../src/types.js';
import { testApp } from './helpers.js';

let n = 0;
/** Nhiệm vụ giả đã xong của Phòng Sản phẩm với review có vấn đề (chỉ các trường vòng học đọc). */
function fakeTask(over: Partial<Task> = {}, issues: string[] = [], verified?: boolean): Task {
  n++;
  return {
    id: `T-2027010${n % 10}-00000${n}-abc`,
    status: 'done',
    classification: 'internal',
    options: {},
    createdAt: '2026-12-31T00:00:00Z',
    updatedAt: '2026-12-31T01:00:00Z',
    finishedAt: '2026-12-31T01:00:00Z',
    runs: [{ department: 'dev', subtasks: [], review: { approved: false, summary: 'x', issues: issues.map((c) => ({ subtask: 'S1', severity: 'major', comment: c })), verified } }],
    ...over,
  } as unknown as Task;
}

test('tín hiệu lỗi: kiểm tra máy, review không chạy lệnh, vấn đề review theo loại, hồi quy; bench và việc chưa xong bị bỏ', () => {
  const t = fakeTask({}, ['[diff-bo-sot-ma] Mã bị lược — trích: "// ... existing code"', 'Còn TODO ở hàm lưu hồ sơ', 'Giao diện màu chưa đẹp', 'Lệnh `npm test` đạt trước khi sửa nhưng lỗi sau khi sửa'], false);
  t.projectChecks = { baseline: [{ command: 'npm test', ok: true }], latest: [{ command: 'npm test', ok: false }] } as Task['projectChecks'];
  assert.deepEqual(taskSignals(t).map((s) => s.kind).sort(), ['check:diff-bo-sot-ma', 'issue:giu-cho', 'regression', 'review-unverified']);
  assert.deepEqual(taskSignals(fakeTask({ options: { variant: 'b/V0#1' } as Task['options'] }, ['Còn TODO'])), []);
  assert.deepEqual(taskSignals(fakeTask({ status: 'running' }, ['Còn TODO'])), []);
});

test('quét: lỗi ở ≥ 3 nhiệm vụ → đề xuất (kiểm tra máy nếu bộ đệm chưa có, không thì bài học); áp bằng mã sau khi duyệt; từ chối chỉ mở lại khi gấp đôi', () => {
  const app = testApp();
  try {
    const bufs = [...app.registry.buffers.values()];
    const tasks = [1, 2, 3].map(() => fakeTask({}, ['Còn TODO ở phần xử lý lỗi', '[diff-bo-sot-ma] x'], false));
    const q: LearnQueue = { version: 1, proposals: [] };
    const two = scanLearning({ version: 1, proposals: [] }, tasks.slice(0, 2), bufs, { now: new Date('2027-01-01T00:00:00Z') });
    assert.equal(two.opened.length, 0, '2 nhiệm vụ chưa đủ');
    const { opened } = scanLearning(q, tasks, bufs, { now: new Date('2027-01-01T00:00:00Z') });
    const by = Object.fromEntries(opened.map((p) => [p.kind, p]));
    assert.deepEqual(Object.keys(by).sort(), ['check:diff-bo-sot-ma', 'issue:giu-cho', 'review-unverified']);
    assert.equal(by['issue:giu-cho'].type, 'check', 'bộ đệm product chưa có diff-khong-giu-cho');
    assert.equal(by['issue:giu-cho'].buffer, 'product');
    assert.equal(by['review-unverified'].type, 'lesson');
    assert.equal(by['check:diff-bo-sot-ma'].count, 3);
    for (const p of opened) assert.ok(!p.text.includes('xử lý lỗi'), 'không chép lời review vào đề xuất');
    // quét lại không nhân bản
    assert.equal(scanLearning(q, tasks, bufs, { now: new Date('2027-01-01T00:00:00Z') }).opened.length, 0);
    assert.equal(q.proposals.length, 3);

    const localDir = path.join(app.config.dataDir, 'buffers');
    const product = app.registry.buffers.get('product')!;
    const file = applyProposal(by['issue:giu-cho'], product, localDir, app.registry.departments.keys(), 'test', new Date('2027-01-01T00:00:00Z'));
    const saved = parseBuffer(file, fs.readFileSync(file, 'utf8'));
    const added = saved.checks.find((c) => c.id === 'diff-khong-giu-cho')!;
    assert.equal(added.on, 'diff');
    assert.equal(added.majorFrom, '2027-01-08', 'chạy thử 7 ngày');
    assert.deepEqual(checkFixtures(saved), []);
    assert.ok(saved.checks.length === product.checks.length + 1, 'giữ các kiểm tra cũ');
    assert.match(fs.readFileSync(file, 'utf8'), /# chạy trên dòng thêm|diff-bo-sot-ma/, 'giữ nội dung cũ');
    assert.equal(by['issue:giu-cho'].status, 'applied');
    assert.throws(() => applyProposal(by['issue:giu-cho'], product, localDir, [], 'test'), /applied/);

    const lessonFile = applyProposal(by['review-unverified'], app.registry.buffers.get('product')!, localDir, app.registry.departments.keys(), 'test', new Date('2027-01-02T00:00:00Z'));
    assert.match(fs.readFileSync(lessonFile, 'utf8'), /## Bài học[\s\S]*- 2027-01-02 — Reviewer chạy ít nhất một lệnh kiểm tra/);

    rejectProposal(by['check:diff-bo-sot-ma'], 'test', 'đã có kiểm tra');
    const more = [...tasks, ...[1, 2, 3].map(() => fakeTask({}, ['[diff-bo-sot-ma] x']))];
    const again = scanLearning(q, more, bufs, { now: new Date('2027-01-01T00:00:00Z') });
    assert.deepEqual(again.opened.map((p) => p.kind), ['check:diff-bo-sot-ma'], 'mở lại khi 3 → 6 nhiệm vụ');
  } finally {
    app.cleanup();
  }
});

test('addCheck giữ chú thích YAML và thêm majorFrom cho kiểm tra major', () => {
  const src = '---\nid: a\napplies: [dev]   # phòng\nchecks:\n  - id: cu\n    label: Cũ\n    forbid: x\n    fixtures: { fail: ["x"] }\n---\n## Chỉ dẫn bắt buộc\n- y\n';
  const out = addCheck(src, { id: 'moi', label: 'Mới', forbid: 'z', severity: 'major', fixtures: { fail: ['z'] } }, '2027-01-08');
  assert.match(out, /# phòng/);
  const b = parseBuffer('a.md', out);
  assert.deepEqual(b.checks.map((c) => [c.id, c.majorFrom]), [['cu', undefined], ['moi', '2027-01-08']]);
  assert.match(out, /## Chỉ dẫn bắt buộc\n- y/);
});

test('API vòng học + máy chủ MCP chỉ đọc: quét, áp, từ chối; nhãn Bảo mật không lộ tiêu đề', async () => {
  const app = testApp();
  const s0 = createServer(app);
  await new Promise<void>((r) => s0.listen(0, '127.0.0.1', r));
  const port = (s0.address() as AddressInfo).port;
  s0.close();
  app.config.server.port = port;
  const srv = createServer(app);
  await new Promise<void>((r) => srv.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
  const post = (p: string, body: unknown) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    for (const t of [1, 2, 3].map(() => fakeTask({ title: 'Hồ sơ nội bộ A' }, ['Còn TODO trong mã'], false))) {
      fs.mkdirSync(app.store.runDir(t.id), { recursive: true });
      fs.writeFileSync(path.join(app.store.runDir(t.id), 'task.json'), JSON.stringify({ ...t, mode: 'department', usage: { input: 1, output: 1, cacheRead: 0 } }));
      app.store.tasks.set(t.id, t);
    }
    const scan = (await (await post('/api/learning/scan', {})).json()) as { opened: string[] };
    assert.equal(scan.opened.length, 2);
    const q = loadQueue(app.config.dataDir);
    const chk = q.proposals.find((p) => p.type === 'check')!;
    const les = q.proposals.find((p) => p.type === 'lesson')!;
    assert.equal((await post(`/api/learning/${chk.id}/apply`, {})).status, 200);
    assert.ok(app.registry.buffers.get('product')!.checks.some((c) => c.id === 'diff-khong-giu-cho'), 'registry nạp lại');
    assert.equal((await post(`/api/learning/${chk.id}/apply`, {})).status, 409);
    assert.equal((await post(`/api/learning/${les.id}/reject`, { reason: 'không cần' })).status, 200);
    assert.equal(loadQueue(app.config.dataDir).proposals.find((p) => p.id === les.id)?.reason, 'không cần');
    assert.ok(app.logs.query({ limit: 500 }).some((e) => e.kind === 'learn.apply'));

    // MCP chỉ đọc
    const tools = Object.fromEntries(ccodingTools(app.config).map((t) => [t.name, t]));
    assert.deepEqual(Object.keys(tools).sort(), ['get_task', 'harness_metrics', 'learning_queue', 'list_tasks']);
    assert.match(await tools.list_tasks.run({}), /Hồ sơ nội bộ A/);
    const secret = fakeTask({ title: 'Dự án mật B', classification: 'confidential' }, ['Còn TODO']);
    fs.mkdirSync(app.store.runDir(secret.id), { recursive: true });
    fs.writeFileSync(path.join(app.store.runDir(secret.id), 'task.json'), JSON.stringify({ ...secret, mode: 'department', usage: { input: 1, output: 1, cacheRead: 0 } }));
    const list = await tools.list_tasks.run({});
    assert.doesNotMatch(list, /Dự án mật B/);
    assert.match(list, /nhãn confidential — ẩn tiêu đề/);
    const one = await tools.get_task.run({ id: secret.id });
    assert.doesNotMatch(one, /Còn TODO|Dự án mật/);
    assert.match(await tools.learning_queue.run({ all: true }), /applied|rejected/);
    assert.match(await tools.harness_metrics.run({}), /\S/);
  } finally {
    srv.close();
    app.cleanup();
  }
});

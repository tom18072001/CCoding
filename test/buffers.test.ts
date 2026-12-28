import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { ROOT } from '../src/config.js';
import { Registry } from '../src/registry.js';
import { appendLesson, bufferBlock, BUFFER_MAX_CHARS, bufferSection, lintOutput, loadBuffers, parseBuffer, SECTIONS_BY_PHASE, validateBufferText } from '../src/buffers.js';
import { routePrompt } from '../src/prompts.js';
import { createServer } from '../src/server.js';
import { testApp } from './helpers.js';

// Bộ đệm: chỉ dẫn thường trực theo phòng (buffers/*.md) — văn xuôi theo pha + kiểm tra máy trên sản phẩm trước review.

const reg = () => new Registry(path.join(ROOT, 'agents'), path.join(ROOT, 'departments'), path.join(ROOT, 'buffers'));

test('bộ đệm trong repo hợp lệ: chung cho mọi phòng, riêng cho Nghiên cứu và Sản phẩm, trong trần độ dài', () => {
  const r = reg();
  assert.deepEqual(r.errors, []);
  assert.deepEqual([...r.buffers.keys()].sort(), ['office', 'product', 'research']);
  assert.deepEqual(r.warnings, [], 'văn xuôi bộ đệm vượt ngưỡng cảnh báo');
  assert.deepEqual(r.buffersFor('dev').map((b) => b.id), ['office', 'product'], 'bộ đệm chung đứng trước');
  assert.deepEqual(r.buffersFor('research').map((b) => b.id), ['office', 'research']);
  assert.equal(r.department('dev').name, 'Phòng Sản phẩm');
  for (const b of r.buffers.values()) {
    for (const c of b.checks) assert.ok(c.label && c.message, `${b.id}/${c.id} thiếu nhãn hoặc lời nhắn`);
    // mỗi phòng làm việc có đủ các mục chính
    if (b.id !== 'office') for (const s of ['Chỉ dẫn bắt buộc', 'Định cỡ & loại việc', 'Định nghĩa xong', 'Nhận diện']) assert.ok(bufferSection(b.body, s), `${b.id} thiếu mục ${s}`);
  }
  // không vượt trần của pha nào (không bị cắt cụt khi gửi)
  for (const d of ['dev', 'research'])
    for (const phase of Object.keys(SECTIONS_BY_PHASE) as (keyof typeof SECTIONS_BY_PHASE)[]) {
      const block = bufferBlock(r.buffersFor(d), phase);
      assert.ok(!block.includes('bộ đệm đã rút gọn'), `${d}/${phase}: ${block.length} ký tự > trần ${BUFFER_MAX_CHARS[phase]}`);
    }
});

test('mỗi pha chỉ nhận mục cần thiết; chú thích HTML không gửi cho model', () => {
  const r = reg();
  const plan = bufferBlock(r.buffersFor('dev'), 'plan');
  assert.match(plan, /^# Bộ đệm — chỉ dẫn thường trực/);
  assert.ok(plan.includes('#### Định cỡ & loại việc') && plan.includes('#### Bối cảnh thường trực'));
  const exec = bufferBlock(r.buffersFor('dev'), 'execute');
  assert.ok(exec.includes('#### Chỉ dẫn bắt buộc') && exec.includes('#### Định nghĩa xong'));
  assert.ok(!exec.includes('Định cỡ & loại việc'), 'thực thi không cần bảng định cỡ');
  const accept = bufferBlock(r.buffersFor('research'), 'accept');
  assert.ok(accept.includes('#### Định nghĩa xong') && !accept.includes('Chỉ dẫn bắt buộc'));
  for (const phase of Object.keys(SECTIONS_BY_PHASE) as (keyof typeof SECTIONS_BY_PHASE)[]) assert.ok(!bufferBlock(r.buffersFor('dev'), phase).includes('<!--'), `${phase} lộ chú thích HTML`);
  assert.equal(bufferBlock([], 'plan'), '');
  // định tuyến: dòng "Nhận diện" của từng phòng
  const route = routePrompt({ id: 'T-1', brief: 'Tổng quan tài liệu về RAG', title: 'x' } as never, [...r.departments.values()], undefined, [...r.buffers.values()]);
  assert.match(route, /Nhận diện: Đầu ra là tri thức có trích dẫn/);
  assert.match(route, /Phòng Sản phẩm dùng kết quả/);
});

test('cú pháp bộ đệm: lỗi rõ ràng, không chặn tệp khác; bản trên máy đè bản repo', () => {
  assert.throws(() => parseBuffer('x.md', '---\nid: x\n---\nthân'), /applies/);
  assert.throws(() => parseBuffer('x.md', "---\nid: x\napplies: [dev]\nchecks:\n  - id: a\n    require: 'a'\n    forbid: 'b'\n---\n"), /đúng một kiểu/);
  assert.throws(() => parseBuffer('x.md', "---\nid: x\napplies: [dev]\nchecks:\n  - id: a\n    section: 'a'\n---\n"), /đi cùng nhau/);
  assert.throws(() => parseBuffer('x.md', "---\nid: x\napplies: [dev]\nchecks:\n  - id: a\n    forbid: '(('\n---\n"), /biểu thức chính quy/);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccoding-buf-'));
  try {
    const repo = path.join(tmp, 'repo');
    const local = path.join(tmp, 'local');
    fs.mkdirSync(repo);
    fs.mkdirSync(local);
    fs.writeFileSync(path.join(repo, 'a.md'), '---\nid: a\napplies: [dev]\n---\n## Chỉ dẫn bắt buộc\n- bản repo\n');
    fs.writeFileSync(path.join(repo, 'hong.md'), '---\nid: hong\n---\n');
    fs.writeFileSync(path.join(repo, '_nhap.md'), 'không nạp');
    fs.writeFileSync(path.join(local, 'a.md'), '---\nid: a\napplies: [dev]\n---\n## Chỉ dẫn bắt buộc\n- bản trên máy\n');
    const { buffers, errors } = loadBuffers(repo, local);
    assert.equal(buffers.length, 1);
    assert.equal(errors.length, 1, 'tệp hỏng báo lỗi riêng');
    assert.equal(buffers[0].source, 'local');
    assert.ok(buffers[0].repoFile?.endsWith('a.md'));
    assert.match(bufferBlock(buffers, 'execute'), /bản trên máy/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('kiểm tra máy: require / forbid / từng dòng trong mục; lọc theo hạng mục và người chạy lệnh', () => {
  const r = reg();
  const research = r.buffersFor('research').flatMap((b) => b.checks);
  const product = r.buffersFor('dev').flatMap((b) => b.checks);
  const ids = (f: { check: string }[]) => f.map((x) => x.check).sort();

  // trích dẫn giữ chỗ + dòng tài liệu tham khảo thiếu DOI/URL
  const bad = '## Tóm tắt\nKết luận.\n\nTheo (Tác giả, 2023) thì…\n\n## Tài liệu tham khảo\n- Smith, J. (2021). A paper. https://doi.org/10.1145/1234\n- Nguyễn (2020). Một bài không có nguồn.\n- Lê (2019). Bài chưa đọc được [CHƯA KIỂM CHỨNG]\n\n## Phụ lục\n- dòng ngoài mục, không xét\n';
  const f1 = lintOutput(bad, research, { title: 'Tổng quan tài liệu RAG' });
  assert.deepEqual(ids(f1), ['nguon-co-dau-vet', 'trich-dan-gia']);
  assert.match(f1.find((x) => x.check === 'nguon-co-dau-vet')!.message, /1\/3 dòng/);
  assert.match(f1.find((x) => x.check === 'nguon-co-dau-vet')!.sample!, /Nguyễn \(2020\)/);
  const good = '## Tóm tắt\nKết luận.\n\n## Tài liệu tham khảo\n1. Smith (2021). https://arxiv.org/abs/2101.00001\n2. Lê (2019) [CHƯA KIỂM CHỨNG]\n';
  assert.deepEqual(lintOutput(good, research, { title: 'Tổng quan' }), []);
  // thiếu "Tóm tắt" chỉ là minor
  const noSum = lintOutput('Kết luận ngay.', research, { title: 'Tổng quan' });
  assert.deepEqual(noSum.map((x) => [x.check, x.severity]), [['tom-tat', 'minor']]);

  // sản phẩm: bỏ sót mã, TODO thay việc
  const lazy = '## Tóm tắt\nĐã sửa.\n```ts\nfunction a() {}\n// ... phần còn lại giữ nguyên\n// TODO: implement validation\n```\nĐã chạy `npm test`.';
  assert.deepEqual(ids(lintOutput(lazy, product, { title: 'Sửa lỗi API', canRun: true })), ['khong-bo-sot-ma', 'khong-todo-thay-viec']);
  // không nêu lệnh kiểm chứng: chỉ bắt khi hạng mục là code VÀ người làm chạy được lệnh
  const noCheck = '## Tóm tắt\nĐã thêm endpoint /users.';
  assert.deepEqual(ids(lintOutput(noCheck, product, { title: 'Thêm endpoint API', canRun: true })), ['co-kiem-chung']);
  assert.deepEqual(lintOutput(noCheck, product, { title: 'Thêm endpoint API', canRun: false }), [], 'không chạy được lệnh thì không đòi');
  assert.deepEqual(lintOutput(noCheck, product, { title: 'Viết đặc tả MVP', canRun: true }), [], 'hạng mục không phải code');
  for (const ok of ['Đã chạy npm run typecheck: đạt.', 'Chưa chạy — máy thiếu Docker.', 'pytest: 12/12 đạt', 'Kết quả: 148/148 pass'])
    assert.deepEqual(lintOutput(`## Tóm tắt\n${ok}`, product, { title: 'Sửa lỗi', canRun: true }), [], ok);
});

test('thêm bài học: dòng có ngày vào cuối mục "Bài học", giữ các mục sau', () => {
  const day = new Date('2026-12-28T10:00:00Z');
  const src = '---\nid: a\napplies: [dev]\n---\n\n## Chỉ dẫn bắt buộc\n- x\n\n## Bài học\n\n- 2026-01-01 — cũ\n\n## Nhận diện\nSản phẩm.\n';
  const out = appendLesson(src, '  Không   dùng mock trong test tích hợp ', day);
  assert.match(out, /- 2026-01-01 — cũ\n- 2026-12-28 — Không dùng mock trong test tích hợp\n\n## Nhận diện\nSản phẩm\.\n$/);
  assert.match(appendLesson('---\nid: a\napplies: [dev]\n---\n## Chỉ dẫn bắt buộc\n- x', 'mới', day), /## Bài học\n\n- 2026-12-28 — mới\n$/);
  // vẫn đọc được và mục Bài học có dòng mới
  assert.match(bufferSection(parseBuffer('a.md', out).body, 'Bài học'), /Không dùng mock/);
});

test('lưu bộ đệm chặn khóa bí mật, dữ liệu cá nhân, phòng không tồn tại', () => {
  const ok = '---\nid: a\napplies: [dev]\n---\n## Chỉ dẫn bắt buộc\n- x\n';
  assert.equal(validateBufferText('a', ok, ['dev']).id, 'a');
  assert.throws(() => validateBufferText('a', ok.replace('- x', '- key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'), ['dev']), /khóa bí mật/);
  assert.throws(() => validateBufferText('a', ok.replace('- x', '- gọi 0912345678 hoặc a.b@example.com'), ['dev']), /dữ liệu cá nhân/);
  assert.throws(() => validateBufferText('a', ok, ['research']), /Phòng không tồn tại: dev/);
  assert.throws(() => validateBufferText('b', ok, ['dev']), /khác id/);
  assert.throws(() => validateBufferText('A B', ok, ['dev']), /không hợp lệ/);
});

test('nhiệm vụ thật: bộ đệm vào prompt các pha; API xem trước, thêm bài học, sửa, khôi phục', async () => {
  const app = testApp();
  // máy chủ chỉ nhận Host đúng cổng cấu hình → lấy một cổng trống rồi đặt vào cấu hình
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
    const t = app.orchestrator.submit({ brief: 'Viết đề cương nghiên cứu về RAG cho tài liệu tiếng Việt', mode: 'department', department: 'research', options: { discussionRounds: 0 } });
    const done = await app.orchestrator.waitFor(t.id);
    assert.equal(done.status, 'done', done.error);
    const dir = path.join(app.store.runDir(t.id), 'prompts');
    const files = fs.readdirSync(dir);
    const read = (phase: string) => files.filter((f) => f.endsWith(`-${phase}.md`)).map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
    const plan = read('plan');
    assert.ok(plan.length && plan.every((p) => p.includes('Bộ đệm Phòng Nghiên cứu') && p.includes('Định cỡ & loại việc')), 'kế hoạch nhận bộ đệm của phòng');
    assert.ok(plan.every((p) => p.includes('ranh giới (phần KHÔNG làm')), 'quy tắc đề bài hạng mục tự đủ');
    assert.ok(read('execute').every((p) => p.includes('#### Chỉ dẫn bắt buộc') && !p.includes('Bộ đệm Phòng Sản phẩm')), 'thực thi nhận đúng bộ đệm của phòng');
    assert.ok(read('review').every((p) => p.includes('Kiểm tra máy của bộ đệm')), 'reviewer thấy kết quả kiểm tra máy');
    assert.ok(read('accept').every((p) => p.includes('#### Định nghĩa xong')), 'CTO nhận tiêu chí thường trực');

    // API
    const list = (await (await fetch(`${base}/api/buffers`)).json()) as { buffers: Array<{ id: string; source: string; text: string }> };
    assert.deepEqual(list.buffers.map((b) => b.id).sort(), ['office', 'product', 'research']);
    const pv = (await (await fetch(`${base}/api/buffers/preview?dept=dev&phase=review`)).json()) as { text: string; chars: number };
    assert.ok(pv.text.includes('Bộ đệm Phòng Sản phẩm') && pv.chars === pv.text.length);
    assert.equal((await fetch(`${base}/api/buffers/preview?dept=khong-co&phase=plan`)).status, 400);
    const lr = await post('/api/buffers/research/lessons', { text: 'Ưu tiên ACL Anthology cho bài NLP tiếng Việt.' });
    assert.equal(lr.status, 201);
    assert.equal(app.registry.buffers.get('research')!.source, 'local');
    assert.match(bufferSection(app.registry.buffers.get('research')!.body, 'Bài học'), /ACL Anthology/);
    assert.ok(fs.existsSync(path.join(app.config.dataDir, 'buffers', 'research.md')), 'bản sửa nằm trong data/');
    assert.ok(!fs.readFileSync(path.join(ROOT, 'buffers', 'research.md'), 'utf8').includes('ACL Anthology'), 'không ghi vào repo');
    assert.equal((await post('/api/buffers/research/lessons', { text: 'liên hệ 0912345678' })).status, 400);
    const cur = list.buffers.find((b) => b.id === 'product')!.text;
    assert.equal((await post('/api/buffers/product', { text: cur.replace('applies: [dev]', 'applies: [khong-co]') })).status, 400);
    assert.equal((await post('/api/buffers/product', { text: cur.replace('## Bài học', '## Bài học\n- 2026-12-28 — sửa qua API') })).status, 200);
    assert.equal(app.registry.buffers.get('product')!.source, 'local');
    assert.equal((await fetch(`${base}/api/buffers/product/local`, { method: 'DELETE', headers: { 'content-type': 'application/json' } })).status, 200);
    assert.equal(app.registry.buffers.get('product')!.source, 'repo');
    const kinds = app.logs.query({ limit: 200 }).map((e) => e.kind);
    for (const k of ['buffer.lesson', 'buffer.update', 'buffer.reset']) assert.ok(kinds.includes(k), `thiếu nhật ký ${k}`);
  } finally {
    srv.close();
    app.cleanup();
  }
});

test('kiểm tra máy mức major chưa đạt: không duyệt dù reviewer duyệt, hạng mục được sửa, có nhật ký', async () => {
  const app = testApp({ reviewRejectRate: 0 });
  try {
    // bộ đệm trên máy (data/buffers) cho phòng Sản phẩm với một kiểm tra luôn trượt
    fs.mkdirSync(path.join(app.config.dataDir, 'buffers'), { recursive: true });
    fs.writeFileSync(
      path.join(app.config.dataDir, 'buffers', 'thu.md'),
      "---\nid: thu\napplies: [dev]\nchecks:\n  - id: luon-truot\n    label: Có dấu XYZZY\n    require: 'XYZZY-KHONG-CO'\n    severity: major\n    message: Thiếu dấu XYZZY.\n---\n## Chỉ dẫn bắt buộc\n- Ghi dấu XYZZY.\n",
    );
    app.registry.reload();
    assert.ok(app.registry.buffers.has('thu'));
    const t = app.orchestrator.submit({ brief: 'Sửa lỗi nhỏ trong API đăng nhập', mode: 'department', department: 'dev', options: { discussionRounds: 0, maxRevisions: 1, acceptance: false } });
    const done = await app.orchestrator.waitFor(t.id);
    const run = done.runs[0];
    assert.ok(run.review, 'có review');
    assert.equal(run.review!.reviewerApproved, true, 'reviewer (mock) duyệt');
    assert.equal(run.review!.approved, false, 'CCoding không duyệt vì kiểm tra máy');
    assert.ok(run.review!.issues.some((i) => i.comment.startsWith('[luon-truot]') && i.severity === 'major'));
    assert.ok(run.subtasks.some((s) => s.attempts > 1), 'hạng mục được giao sửa');
    assert.ok(app.logs.query({ limit: 300 }).some((e) => e.kind === 'buffer.check'), 'có nhật ký buffer.check');
    assert.ok(app.store.transcript(t.id).some((m) => m.kind === 'review' && m.text.includes('🤖 Kiểm tra máy (bộ đệm)')));
  } finally {
    app.cleanup();
  }
});

test('kiểm tra "unlessVerified": bỏ qua khi đã có bằng chứng chạy thật', () => {
  const product = reg().buffersFor('dev').flatMap((b) => b.checks);
  const noCheck = '## Tóm tắt\nĐã thêm endpoint /users.';
  assert.deepEqual(lintOutput(noCheck, product, { title: 'Thêm endpoint API', canRun: true }).map((f) => f.check), ['co-kiem-chung']);
  assert.deepEqual(lintOutput(noCheck, product, { title: 'Thêm endpoint API', canRun: true, verified: true }), [], 'đã có lệnh kiểm tra chạy thật → không đòi lời khai');
});

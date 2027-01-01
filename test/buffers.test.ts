import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { ROOT } from '../src/config.js';
import { Registry } from '../src/registry.js';
import { appendLesson, bufferBlock, BUFFER_MAX_CHARS, bufferSection, checkFixtures, effectiveSeverity, enforcementTable, fixtureDiff, isWaived, lintDiff, lintFinal, lintOutput, loadBuffers, parseBuffer, SECTIONS_BY_PHASE, validateBufferText } from '../src/buffers.js';
import { addedLines, git } from '../src/git.js';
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

test('mỗi kiểm tra máy trong repo có mẫu fixture: mẫu fail bị bắt, mẫu pass không bị bắt', () => {
  const r = reg();
  for (const b of r.buffers.values()) {
    for (const c of b.checks) assert.ok(c.fixtures && c.fixtures.fail.length, `${b.id}/${c.id} thiếu mẫu fixture fail (lỗi thật mà kiểm tra phải bắt)`);
    assert.deepEqual(checkFixtures(b), [], `${b.id}: mẫu fixture không khớp`);
    // bản repo phải lưu lại được qua trang Bộ đệm (mẫu fixture không được giống khóa bí mật / dữ liệu cá nhân)
    assert.doesNotThrow(() => validateBufferText(b.id, fs.readFileSync(b.file, 'utf8'), r.departments.keys()), b.id);
  }
  // fixture sai → lỗi khi nạp và không lưu được
  const bad = "---\nid: sai\napplies: [dev]\nchecks:\n  - id: k\n    forbid: 'XYZ'\n    message: m\n    fixtures:\n      fail: ['không có gì']\n      pass: ['XYZ']\n---\n## Chỉ dẫn bắt buộc\n1. x\n";
  const errs = checkFixtures(parseBuffer('sai.md', bad));
  assert.equal(errs.length, 2);
  assert.match(errs[0], /KHÔNG bắt mẫu fail #1/);
  assert.match(errs[1], /bắt nhầm mẫu pass #1/);
  assert.throws(() => validateBufferText('sai', bad, ['dev']), /Mẫu fixture không khớp/);
  assert.throws(() => parseBuffer('x.md', "---\nid: x\napplies: [dev]\nchecks:\n  - id: k\n    forbid: 'a'\n    fixtures:\n      pass: ['b']\n---\n"), /ít nhất một mẫu fail/);
});

test('kiểm tra trên diff: forbid/require theo tệp khớp paths, trích tệp:dòng; kiểm tra báo cáo và diff không lẫn nhau', () => {
  const b = parseBuffer(
    'd.md',
    "---\nid: d\napplies: [dev]\nchecks:\n  - id: no-skip\n    on: diff\n    paths: '\\.test\\.ts$'\n    forbid: 'it\\.skip\\('\n    severity: major\n    message: Tắt test\n  - id: has-test\n    on: diff\n    paths: '\\.test\\.ts$'\n    require: '\\S'\n    when: 'sửa lỗi'\n    message: Thiếu test\n  - id: report\n    require: 'Tóm tắt'\n    message: Thiếu tóm tắt\n---\n",
  );
  const files = [
    { file: 'src/a.ts', added: [{ line: 3, text: "it.skip('không phải tệp test')" }] },
    { file: 'test/a.test.ts', added: [{ line: 10, text: 'it(1)' }, { line: 11, text: "it.skip('x', () => {})" }] },
  ];
  const f = lintDiff(files, b.checks, { title: 'Sửa lỗi đăng nhập' });
  assert.deepEqual(f.map((x) => x.check), ['no-skip']);
  assert.equal(f[0].sample, "test/a.test.ts:11: it.skip('x', () => {})");
  assert.deepEqual(lintDiff([{ file: 'src/a.ts', added: [{ line: 1, text: 'x' }] }], b.checks, { title: 'Sửa lỗi đăng nhập' }).map((x) => x.check), ['has-test']);
  assert.deepEqual(lintDiff([], b.checks, { title: 'Thêm tính năng' }), [], 'when không khớp → không đòi test');
  assert.deepEqual(lintOutput('không có gì', b.checks, { title: '' }).map((x) => x.check), ['report'], 'lintOutput chỉ chạy kiểm tra báo cáo');
  assert.deepEqual(fixtureDiff('# file: a/b.py\nx = 1\ny'), [{ file: 'a/b.py', added: [{ line: 1, text: 'x = 1' }, { line: 2, text: 'y' }] }]);
  assert.throws(() => parseBuffer('e.md', "---\nid: e\napplies: [dev]\nchecks:\n  - id: k\n    section: 'X'\n    each: 'y'\n    on: diff\n---\n"), /chỉ dùng cho báo cáo/);
  assert.throws(() => parseBuffer('e.md', "---\nid: e\napplies: [dev]\nchecks:\n  - id: k\n    require: 'X'\n    paths: 'y'\n---\n"), /paths chỉ dùng với on: diff/);
});

test('kiểm tra on: final chạy trên báo cáo tổng hợp lúc nghiệm thu: không lẫn với báo cáo hạng mục hay diff; fixture, bảng luật; bộ đệm chung có đủ mục "Định nghĩa xong"', () => {
  const b = parseBuffer(
    'f.md',
    "---\nid: f\napplies: [dev]\nchecks:\n  - id: fin\n    on: final\n    require: '^##\\s+Bước tiếp theo'\n    severity: major\n    message: thiếu bước tiếp theo\n    fixtures:\n      fail: ['## Tóm tắt']\n      pass: ['## Bước tiếp theo']\n  - id: rep\n    require: 'Tóm tắt'\n    message: thiếu tóm tắt\n---\n## Chỉ dẫn bắt buộc\n1. Có bước tiếp theo.\n",
  );
  assert.equal(b.checks[0].on, 'final');
  assert.deepEqual(lintFinal('## Tóm tắt', b.checks, { title: '' }).map((x) => x.check), ['fin'], 'lintFinal chỉ chạy kiểm tra on: final');
  assert.deepEqual(lintOutput('không có gì', b.checks, { title: '' }).map((x) => x.check), ['rep'], 'báo cáo hạng mục không chạy kiểm tra on: final');
  assert.deepEqual(lintDiff([{ file: 'a.ts', added: [{ line: 1, text: 'x' }] }], b.checks, { title: '' }), []);
  assert.deepEqual(checkFixtures(b), []);
  assert.equal(checkFixtures({ id: 'f', checks: [{ ...b.checks[0], fixtures: { fail: ['## Bước tiếp theo'], pass: [] } }] }).length, 1, 'fixture on: final chạy bằng lintFinal');
  assert.match(enforcementTable([b]), /`fin` — regex trên báo cáo tổng hợp \(nghiệm thu\)/);
  assert.throws(() => parseBuffer('e.md', "---\nid: e\napplies: [dev]\nchecks:\n  - id: k\n    on: final\n    require: 'X'\n    runners: true\n---\n"), /runners\/unlessVerified chỉ dùng cho báo cáo hạng mục/);
  assert.throws(() => parseBuffer('e.md', "---\nid: e\napplies: [dev]\nchecks:\n  - id: k\n    on: bua\n    require: 'X'\n---\n"), /on chỉ nhận report, diff hoặc final/);
  // bộ đệm chung: mục "Định nghĩa xong" (Tóm tắt; việc còn mở và rủi ro; bước tiếp theo) có kiểm tra máy trên báo cáo tổng hợp
  const office = reg().buffers.get('office')!;
  assert.deepEqual(office.checks.filter((c) => c.on === 'final').map((c) => c.id), ['final-tom-tat', 'final-viec-mo-rui-ro', 'final-buoc-tiep']);
  assert.match(bufferSection(office.body, 'Định nghĩa xong'), /Tóm tắt.*việc còn mở và rủi ro.*bước tiếp theo/);
});

test('kiểm tra mới chạy thử mức minor tới majorFrom; ngoại lệ có lý do + hạn + người duyệt, hết hạn thì chạy lại và cảnh báo', () => {
  const src = (extra: string) => `---\nid: t\napplies: [dev]\nchecks:\n  - id: k\n    forbid: 'XYZ'\n    severity: major\n    message: m\n${extra}---\n## Chỉ dẫn bắt buộc\n1. Không XYZ.\n`;
  const trial = parseBuffer('t.md', src("    majorFrom: 2027-01-08\n")).checks[0];
  assert.equal(effectiveSeverity(trial, new Date('2027-01-07T12:00:00Z')), 'minor');
  assert.equal(effectiveSeverity(trial, new Date('2027-01-08T00:00:00Z')), 'major');
  assert.equal(lintOutput('XYZ', [trial], { title: '' }, new Date('2027-01-02'))[0].severity, 'minor');
  assert.throws(() => parseBuffer('t.md', src("    waive:\n      until: 2027-02-01\n      by: Tom\n")), /cần reason/);
  const w = parseBuffer('t.md', src("    rule: 1\n    waive:\n      reason: repo cũ còn XYZ, dọn ở CC-120\n      until: 2027-02-01\n      by: Tom\n")).checks[0];
  assert.equal(isWaived(w, new Date('2027-02-01T23:00:00Z')), true);
  assert.equal(isWaived(w, new Date('2027-02-02T00:00:00Z')), false);
  assert.deepEqual(lintOutput('XYZ', [w], { title: '' }, new Date('2027-01-15')), [], 'đang miễn');
  assert.equal(lintOutput('XYZ', [w], { title: '' }, new Date('2027-03-01')).length, 1, 'hết hạn → chạy lại');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-waive-'));
  try {
    fs.writeFileSync(path.join(dir, 't.md'), src("    waive:\n      reason: r\n      until: 2020-01-01\n      by: Tom\n"));
    assert.ok(loadBuffers(dir).warnings.some((x) => /ngoại lệ của kiểm tra k đã hết hạn 2020-01-01/.test(x)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const table = enforcementTable([parseBuffer('t.md', src("    rule: 1\n    majorFrom: 2027-01-08\n"))], new Date('2027-01-02'));
  assert.match(table, /\| t \| 1\. Không XYZ\. \| `k` — regex trên báo cáo \| minor \(thử, major từ 2027-01-08\) \| \*\*thiếu\*\* \|/);
  assert.match(enforcementTable(reg().buffersFor('dev')), /chỉ văn bản \(model tự theo\)/);
});

test('addedLines: dòng thêm so với commit gốc, gồm thay đổi chưa commit và tệp mới; bỏ .ccoding/ và tệp nhị phân', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-added-'));
  try {
    const g = (...a: string[]) => assert.ok(git(repo, a).ok, a.join(' '));
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 'b@x');
    g('config', 'user.name', 'b');
    fs.writeFileSync(path.join(repo, 'a.ts'), 'một\nhai\nba\n');
    g('add', '.');
    g('commit', '-qm', 'gốc');
    const base = git(repo, ['rev-parse', 'HEAD']).out.trim();
    fs.writeFileSync(path.join(repo, 'a.ts'), 'một\nHAI MỚI\nba\nbốn\n');
    g('commit', '-qam', 'đã commit');
    fs.appendFileSync(path.join(repo, 'a.ts'), 'năm chưa commit\n');
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src', 'moi.ts'), 'x\ny\n');
    fs.mkdirSync(path.join(repo, '.ccoding'));
    fs.writeFileSync(path.join(repo, '.ccoding', 'ghi-chu.md'), 'bỏ qua\n');
    fs.writeFileSync(path.join(repo, 'anh.bin'), Buffer.from([1, 0, 2]));
    const out = addedLines(repo, base);
    const a = out.find((f) => f.file === 'a.ts');
    assert.deepEqual(a?.added, [{ line: 2, text: 'HAI MỚI' }, { line: 4, text: 'bốn' }, { line: 5, text: 'năm chưa commit' }]);
    assert.deepEqual(out.find((f) => f.file === 'src/moi.ts')?.added.map((x) => x.text), ['x', 'y', '']);
    assert.ok(!out.some((f) => f.file.startsWith('.ccoding') || f.file === 'anh.bin'));
    assert.deepEqual(addedLines(repo, undefined), []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('nhiệm vụ thật: kiểm tra trên diff bắt mã giữ chỗ trong worktree (dù báo cáo sạch) → không duyệt, có nhật ký', async () => {
  const app = testApp({ reviewRejectRate: 0 });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-diffcheck-'));
  try {
    const g = (...a: string[]) => assert.ok(git(repo, a).ok, a.join(' '));
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 'b@x');
    g('config', 'user.name', 'b');
    // "lệnh kiểm tra" của dự án giả lập agent để lại tệp mã có chú thích giữ chỗ trong worktree
    fs.writeFileSync(path.join(repo, 'mk.js'), "require('fs').writeFileSync('placeholder.ts', 'export const a = 1;\\n// ... existing code unchanged\\n');\n");
    g('add', '.');
    g('commit', '-qm', 'gốc');
    app.store.saveProject({ id: 'repo', name: 'Repo', department: 'dev', workspace: repo, classification: 'internal', toolAccess: 'exec', checkCommands: ['node mk.js'], createdAt: new Date().toISOString() });
    fs.mkdirSync(path.join(app.config.dataDir, 'buffers'), { recursive: true });
    fs.writeFileSync(
      path.join(app.config.dataDir, 'buffers', 'thu.md'),
      "---\nid: thu\napplies: [dev]\nchecks:\n  - id: diff-giu-cho\n    on: diff\n    paths: '\\.ts$'\n    forbid: 'existing code unchanged'\n    severity: major\n    message: Mã còn chú thích giữ chỗ.\n    fixtures:\n      fail: ['// ... existing code unchanged']\n---\n## Chỉ dẫn bắt buộc\n1. Viết đủ mã.\n",
    );
    app.registry.reload();
    assert.deepEqual(app.registry.errors, []);
    const t = app.orchestrator.submit({ brief: 'Thêm hằng số a vào module', projectId: 'repo', options: { discussionRounds: 0, maxRevisions: 1, acceptance: false } });
    const done = await app.orchestrator.waitFor(t.id);
    const run = done.runs[0];
    assert.ok(run.review, done.error ?? 'có review');
    assert.equal(run.review!.reviewerApproved, true, 'reviewer (mock) duyệt');
    assert.equal(run.review!.approved, false, 'CCoding không duyệt vì diff còn mã giữ chỗ');
    const issue = run.review!.issues.find((i) => i.comment.startsWith('[diff-giu-cho]'));
    assert.ok(issue, JSON.stringify(run.review!.issues));
    assert.match(issue!.comment, /placeholder\.ts:2: \/\/ \.\.\. existing code unchanged/);
    assert.ok(app.logs.query({ limit: 500 }).some((e) => e.kind === 'buffer.check' && JSON.stringify(e.data ?? {}).includes('diff-giu-cho')));
  } finally {
    app.cleanup();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

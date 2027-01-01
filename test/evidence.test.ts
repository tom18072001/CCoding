import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backCriteria, backing, decideAcceptance, DONE_NAME, doneCriterion, evidenceIndex, normRef, passedChecks, projectChecksGreen, refsIn } from '../src/evidence.js';
import { parseBuffer } from '../src/buffers.js';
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

test('lệnh ghép: "cd app/server; npm test" đã đạt thì bằng chứng "npm test" có thật; đoạn không chắc đã đạt (trước ;, trong ống |, nhóm có ||) thì không', () => {
  assert.deepEqual(passedChecks('cd app/server; npm test'), ['npm test']);
  assert.deepEqual(passedChecks('cd app/server && npm run check'), ['npm run check']);
  assert.deepEqual(passedChecks('cd x && npx tsc --noEmit && npm test'), ['npx tsc --noEmit', 'npm test']);
  assert.deepEqual(passedChecks('node -e "a; b" && npm test'), ['npm test'], 'dấu ; trong nháy không tách lệnh');
  assert.deepEqual(passedChecks('npm test; echo xong'), [], 'mã thoát là của echo');
  assert.deepEqual(passedChecks('npm test 2>&1 | tail -5'), [], 'mã thoát là của tail');
  assert.deepEqual(passedChecks('npm test || true'), []);
  assert.deepEqual(passedChecks('git diff && npm test'), ['npm test'], 'chỉ lệnh kiểm tra');
  // bench 01/01/2027: lệnh kiểm tra của dự án là "cd app/server; npm test" — CTO ghi "npm test xanh" bị hạ nhầm
  const idx = { commands: ['cd app/server; npm test', 'cd app/server; npm run check'], roots: [], refs: new Set<string>() };
  assert.match(backing('Diffstat có 2 ADR; npm test xanh gồm test đếm truy vấn', idx)!, /lệnh `cd app\/server; npm test`/);
  assert.match(backing('npm run check exit 0 (485/485)', idx)!, /npm run check/);
  assert.equal(backing('npm test xanh', { ...idx, commands: ['npm test; echo ok'] }), undefined);
  assert.equal(backing('Diffstat 9 tệp, chỉ mã và test', idx), undefined);
});

// Tiêu chí CTO thật (rút gọn bằng chứng) của bench 01/01/2027 — 12/13 lượt văn phòng bị "cần xem" dù test ẩn đều qua.
const pass = (name: string, evidence = 'cd app/server; npm test exit 0 (485/485)') => ({ name, result: 'pass' as const, evidence });
const unknown = (name: string, evidence: string) => ({ name, result: 'unknown' as const, evidence });
const B1 = [
  pass('Quyền tự động chỉ dành cho UNIT_LEADER active trong chính nghị định'),
  pass('Quyền NĐ57 của hồ sơ cũ giữ nguyên'),
  pass('npm test và npm run check xanh, không hồi quy'),
  unknown('Định nghĩa xong của bộ đệm Phòng Sản phẩm', 'Báo cáo tổng hợp có Tóm tắt, việc còn mở, rủi ro, bước tiếp theo, giới hạn, không secret'),
];
const DONE_OK = { name: DONE_NAME, result: 'pass' as const, evidence: 'CCoding kiểm bằng máy — Đạt: `dev-FINAL.md` đủ mục Tóm tắt' };
const IDX = { commands: ['cd app/server; npm test', 'cd app/server; npm run check'], roots: [], refs: new Set<string>() };

test('nghiệm thu: "Định nghĩa xong" do máy kiểm thay tiêu chí CTO tự rút (lời khai không đường dẫn) — hết "cần xem" nhầm', () => {
  const d = decideAcceptance({ criteria: B1, claimed: false, idx: IDX, done: DONE_OK, checksGreen: true });
  assert.equal(d.replaced, 1);
  assert.deepEqual(d.criteria.map((c) => [c.name, c.result]).slice(-1), [[DONE_NAME, 'pass']]);
  assert.equal(d.accepted, true, 'tiêu chí CTO chưa cho đạt duy nhất là Định nghĩa xong, máy đã kiểm đạt');
  assert.equal(d.attention, false);
  // máy kiểm thấy báo cáo thiếu mục → Không, vẫn cần xem
  const bad = decideAcceptance({ criteria: B1, claimed: false, idx: IDX, done: { ...DONE_OK, result: 'fail' }, checksGreen: true });
  assert.equal(bad.accepted, false);
  assert.equal(bad.attention, true);
  // không có kiểm tra máy cho Định nghĩa xong → giữ tiêu chí CTO, qua cổng bằng chứng như cũ
  const old = decideAcceptance({ criteria: B1, claimed: false, idx: IDX, checksGreen: true });
  assert.equal(old.attention, true);
  assert.equal(old.criteria.find((c) => /Định nghĩa xong/.test(c.name))?.result, 'unknown');
});

test('nghiệm thu: "thử đỏ" chỉ có lời khai vẫn "Chưa kiểm được" nhưng không tính "cần xem" khi lệnh kiểm tra của dự án đều đạt; tiêu chí nghiệp vụ chưa kiểm được hay Không vẫn cần xem', () => {
  const C2 = [pass('Quyền tự động chỉ dành cho UNIT_LEADER'), pass('Test mới ở decree-access.test.js', 'npm test 485/485'), unknown('Thử đỏ: trả lại nhánh cũ thì test đỏ', 'Chỉ có lời khai trong báo cáo S1 (2 test đỏ); reviewer và CTO không chạy lại'), B1[3]];
  const d = decideAcceptance({ criteria: C2, claimed: false, idx: IDX, done: DONE_OK, checksGreen: true });
  assert.equal(d.accepted, false, 'vẫn chưa nghiệm thu: thử đỏ chưa kiểm được');
  assert.equal(d.attention, false);
  assert.deepEqual(d.claims.map((c) => c.name), ['Thử đỏ: trả lại nhánh cũ thì test đỏ']);
  assert.match(d.criteria[2].evidence, /lời khai thủ tục, máy chưa chạy lại/);
  assert.equal(d.criteria[2].result, 'unknown');
  // lệnh kiểm tra của dự án không chạy / có lệnh lỗi → lời khai không được miễn
  assert.equal(decideAcceptance({ criteria: C2, claimed: false, idx: IDX, done: DONE_OK, checksGreen: false }).attention, true);
  // D#1: thử đỏ + tiêu chí nghiệp vụ "trên PostgreSQL thật" chưa kiểm được → cần xem (không nới cho tiêu chí nghiệp vụ)
  const D1 = [...C2.slice(0, 3), unknown('Bảng quyền đúng trên PostgreSQL thật', 'Đề bài cấm dùng DB thật; chỉ kiểm bằng mock Prisma')];
  const d1 = decideAcceptance({ criteria: D1, claimed: false, idx: IDX, done: DONE_OK, checksGreen: true });
  assert.equal(d1.attention, true);
  assert.deepEqual(d1.needsHuman.map((c) => c.name), ['Bảng quyền đúng trên PostgreSQL thật']);
  // V1#2: lỗi thật (ADR còn nhãn [chờ S1]) → cần xem
  const V12 = [...C2.slice(0, 3), { name: 'ADR-002 mục 5 và ADR-003 mục 11 cập nhật khớp', result: 'fail' as const, evidence: 'docs/adr/ADR-003-decree-cycles.md:308 còn nhãn [chờ S1]' }];
  assert.equal(decideAcceptance({ criteria: V12, claimed: false, idx: IDX, done: DONE_OK, checksGreen: true }).attention, true);
  // CTO ghi accepted=false mà mọi tiêu chí đều đạt → vẫn cần xem (kết luận chung không khớp bảng)
  const odd = decideAcceptance({ criteria: [pass('A')], claimed: false, idx: IDX, checksGreen: true });
  assert.deepEqual([odd.accepted, odd.attention], [false, true]);
  assert.equal(projectChecksGreen({ projectChecks: { latest: [{ command: 'npm test', ok: true }] } } as never), true);
  assert.equal(projectChecksGreen({ projectChecks: { latest: [{ command: 'npm test', ok: true }, { command: 'npm run lint', ok: false }] } } as never), false);
  assert.equal(projectChecksGreen({} as never), false);
});

test('doneCriterion: kiểm tra on: final của bộ đệm chung chạy trên báo cáo tổng hợp — đủ mục thì Đạt, thiếu mục hay không có báo cáo thì Không', () => {
  const office = parseBuffer('office.md', fs.readFileSync(new URL('../buffers/office.md', import.meta.url), 'utf8'));
  const checks = office.checks;
  assert.ok(checks.filter((c) => c.on === 'final').length >= 3);
  const target = { title: 'Gói 3d', description: 'Sửa lỗi phân quyền' };
  // mục lục thật của dev-FINAL.md (T-20270101-152817-cd2) và research-FINAL.md
  const dev = '# ND57 Gói 3d\n\n## Tóm tắt\nĐã bỏ nhánh.\n## Kết quả theo hạng mục\n| S1 |\n## Quyết định\n## Kết quả review\n## Việc còn mở & rủi ro\n- DB thật.\n## Bước tiếp theo\n- Gói 3e.\n';
  const research = '## Tóm tắt\nKết luận.\n## Kết quả theo RQ\n## Kết quả theo hạng mục\n## Phương pháp & giới hạn\n## Phản biện đã xử lý\n## Bước tiếp theo\n## Tài liệu tham khảo\n';
  const ok = doneCriterion([{ file: 'dev-FINAL.md', text: dev, checks }, { file: 'research-FINAL.md', text: research, checks }], target)!;
  assert.equal(ok.name, DONE_NAME);
  assert.equal(ok.result, 'pass', ok.evidence);
  assert.match(ok.evidence, /`dev-FINAL\.md` đủ mục Tóm tắt, mục việc còn mở \/ rủi ro, mục bước tiếp theo/);
  const miss = doneCriterion([{ file: 'dev-FINAL.md', text: dev.replace(/## Bước tiếp theo[\s\S]*/, ''), checks }], target)!;
  assert.equal(miss.result, 'fail');
  assert.match(miss.evidence, /Thiếu: `dev-FINAL\.md`: báo cáo tổng hợp thiếu mục bước tiếp theo/);
  assert.equal(doneCriterion([{ file: 'dev-FINAL.md', text: '', checks }], target)!.result, 'fail');
  // kiểm tra đang chạy thử (majorFrom tương lai) chỉ ghi chú, không làm Không
  const trial = checks.map((c) => (c.on === 'final' ? { ...c, majorFrom: '2999-01-01' } : c));
  const t = doneCriterion([{ file: 'dev-FINAL.md', text: '## Tóm tắt\nXong.', checks: trial }], target)!;
  assert.equal(t.result, 'pass');
  assert.match(t.evidence, /Chạy thử, chưa tính/);
  // bộ đệm không có kiểm tra on: final → máy không quyết tiêu chí này
  assert.equal(doneCriterion([{ file: 'dev-FINAL.md', text: dev, checks: checks.filter((c) => c.on !== 'final') }], target), undefined);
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
    // "Định nghĩa xong" do máy kiểm trên báo cáo tổng hợp, ghi vào bảng và ACCEPTANCE.md
    assert.deepEqual(d.acceptance!.criteria.filter((c) => c.name === DONE_NAME).map((c) => c.result), ['pass']);
    assert.match(fs.readFileSync(path.join(app.store.runDir(t.id), 'ACCEPTANCE.md'), 'utf8'), /## CCoding kiểm bằng máy\n- Định nghĩa xong của bộ đệm: Đạt/);
    // báo cáo của phòng mất → bằng chứng không còn kiểm được
    const fin = d.runs[0].finalPath!;
    fs.renameSync(path.join(app.store.runDir(t.id), fin), path.join(app.store.runDir(t.id), `${fin}.bak`));
    app.orchestrator.resume(t.id, { from: 'accept' });
    const r = await app.orchestrator.waitFor(t.id);
    assert.equal(r.acceptance?.accepted, false);
    const cto = r.acceptance!.criteria.filter((c) => c.name !== DONE_NAME);
    assert.ok(cto.length && cto.every((c) => c.result === 'unknown' && /CCoding: bằng chứng không trỏ tới/.test(c.evidence)));
    // máy kiểm "Định nghĩa xong" trên báo cáo tổng hợp: báo cáo không còn → Không
    assert.deepEqual(r.acceptance!.criteria.filter((c) => c.name === DONE_NAME).map((c) => c.result), ['fail']);
    assert.equal(r.attention?.reason, 'acceptance');
    assert.ok(app.logs.query({ task: t.id, limit: 500 }).some((e) => e.kind === 'accept.unbacked'));

    const off = app.orchestrator.submit({ brief: 'Thiết kế API quản lý hồ sơ', mode: 'department', department: 'dev', options: { discussionRounds: 0, acceptEvidence: false } });
    assert.equal(off.options.acceptEvidence, false);
    await app.orchestrator.waitFor(off.id);
  } finally {
    app.cleanup();
  }
});

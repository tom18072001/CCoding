import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSpec, runInput, schedule } from '../src/bench.js';
import { variantOptions } from '../src/orchestrator.js';
import { readJsonl } from '../src/util/fsx.js';
import { testApp } from './helpers.js';

const ABLATION = {
  name: 'ab',
  projectId: 'p',
  brief: 'Thêm API lọc hồ sơ',
  ablation: true,
  options: { budgetTokens: 2_000_000 },
  variants: [
    { id: 'B', label: 'văn phòng đầy đủ', options: {} },
    { id: 'A', label: 'một agent, cùng công cụ và bộ đệm', mode: 'agent', agentId: 'backend-dev' },
    { id: 'C', label: 'bỏ họp', options: { discussionRounds: 0 } },
    { id: 'D', label: 'bỏ reviewer LLM', options: { reviewMode: 'machine' } },
    { id: 'E', label: 'reviewer họ model khác', options: { phaseRuntimes: { review: 'codex-cli' }, phaseModels: { review: 'gpt-5' } } },
  ],
};

test('spec ablation A–E: cùng ngân sách, biến thể một agent, reviewer chỉ cổng tất định, reviewer runtime khác', () => {
  const spec = parseSpec(ABLATION);
  assert.equal(spec.ablation, true);
  assert.equal(spec.options?.budgetMode, 'complete');
  const inputs = Object.fromEntries(schedule(spec).filter((r) => r.repeat === 1).map((r) => [r.variant, runInput(spec, r)]));
  for (const v of ['A', 'B', 'C', 'D', 'E']) assert.equal(inputs[v].options?.budgetTokens, 2_000_000, `${v} cùng ngân sách`);
  assert.equal(inputs.A.mode, 'agent');
  assert.equal(inputs.A.agentId, 'backend-dev');
  assert.equal(inputs.B.mode, 'project');
  assert.equal(inputs.D.options?.reviewMode, 'machine');
  assert.deepEqual(inputs.E.options?.phaseRuntimes, { review: 'codex-cli' });

  assert.throws(() => parseSpec({ ...ABLATION, options: {} }), /cần "options.budgetTokens" chung/);
  assert.throws(() => parseSpec({ ...ABLATION, variants: [...ABLATION.variants, { id: 'F', options: { budgetTokens: 9_000_000 } }] }), /"F" không được đặt lại budgetTokens/);
  assert.throws(() => parseSpec({ ...ABLATION, variants: [...ABLATION.variants, { id: 'G', mode: 'agent' }] }), /cần "agentId"/);
  assert.throws(() => parseSpec({ ...ABLATION, variants: [...ABLATION.variants, { id: 'H', mode: 'bừa' }] }), /"mode" không hợp lệ/);
  // spec không phải ablation vẫn được đổi ngân sách theo biến thể như trước
  assert.doesNotThrow(() => parseSpec({ ...ABLATION, ablation: undefined, variants: [...ABLATION.variants, { id: 'F', options: { budgetTokens: 9_000_000 } }] }));
});

test('variantOptions: runtime theo pha chỉ nhận pha hợp lệ và id an toàn; reviewMode/replanOnReject', () => {
  const o = variantOptions({ phaseRuntimes: { review: 'codex-cli', bua: 'x', execute: 'rm -rf /' } as never, reviewMode: 'machine', replanOnReject: 'true' as never });
  assert.deepEqual(o.phaseRuntimes, { review: 'codex-cli' });
  assert.equal(o.reviewMode, 'machine');
  assert.equal(o.replanOnReject, true);
  assert.deepEqual(variantOptions({ reviewMode: 'llm' }), {});
});

test('reviewMode machine: không gọi reviewer LLM — cổng tất định quyết định, KPI không chấm reviewer', async () => {
  const app = testApp({ reviewRejectRate: 1 });
  try {
    const t = app.orchestrator.submit({ brief: 'Thiết kế API quản lý hồ sơ', mode: 'department', department: 'dev', options: { discussionRounds: 0, reviewMode: 'machine' } });
    const d = await app.orchestrator.waitFor(t.id);
    assert.equal(d.status, 'done');
    const calls = readJsonl<{ phase: string }>(app.store.callsFile(t.id));
    assert.equal(calls.filter((c) => c.phase === 'review').length, 0, 'không có lượt gọi review');
    assert.equal(d.runs[0].review?.approved, true, 'không có cổng tất định nào lỗi');
    assert.match(d.runs[0].review!.summary, /Chỉ cổng tất định/);
    assert.equal(d.runs[0].review?.reviewerApproved, undefined);
  } finally {
    app.cleanup();
  }
});

test('replanOnReject: review cuối chưa duyệt → trưởng phòng lập lại kế hoạch MỘT lần, hạng mục mới được làm và review lại', async () => {
  const app = testApp({ reviewRejectRate: 1 });
  try {
    const t = app.orchestrator.submit({ brief: 'Thiết kế API quản lý hồ sơ', mode: 'department', department: 'dev', options: { discussionRounds: 0, maxRevisions: 0, replanOnReject: true } });
    const d = await app.orchestrator.waitFor(t.id);
    const run = d.runs[0];
    assert.equal(run.replanned, true);
    const replans = app.logs.query({ task: t.id, limit: 1000 }).filter((e) => e.kind === 'plan.replan');
    assert.equal(replans.length, 1, 'chỉ một lần');
    const added = (replans[0].data as { added: number }).added;
    assert.ok(added >= 1 && added <= 4);
    const n0 = run.subtasks.length - added;
    assert.ok(run.subtasks.slice(n0).every((s) => s.status === 'done' && s.id === `S${run.subtasks.indexOf(s) + 1}`), 'hạng mục mới đánh số tiếp và đã làm');
    const calls = readJsonl<{ phase: string }>(app.store.callsFile(t.id));
    assert.equal(calls.filter((c) => c.phase === 'plan').length, 2);
    assert.equal(calls.filter((c) => c.phase === 'review').length, 2, 'review lại sau khi lập lại kế hoạch');
    assert.equal(d.status, 'done');

    // mặc định tắt
    const off = app.orchestrator.submit({ brief: 'Thiết kế API quản lý hồ sơ', mode: 'department', department: 'dev', options: { discussionRounds: 0, maxRevisions: 0 } });
    const d2 = await app.orchestrator.waitFor(off.id);
    assert.equal(d2.runs[0].replanned, undefined);
  } finally {
    app.cleanup();
  }
});

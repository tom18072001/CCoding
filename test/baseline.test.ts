import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { baselineMarkdown, computeBaseline, runtimeHasTools } from '../src/baseline.js';
import type { Task } from '../src/types.js';

const task = (id: string, over: Partial<Task>): Task =>
  ({
    id,
    title: 'BÍ MẬT — tiêu đề không được chép',
    brief: 'đề bài bí mật',
    mode: 'department',
    classification: 'internal',
    status: 'done',
    departments: ['dev'],
    runs: [{ department: 'dev', status: 'done', subtasks: [] }],
    options: {},
    usage: {},
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...over,
  }) as unknown as Task;

test('baseline: tách việc đạt có kết quả máy / chỉ tự khai, duyệt sai, thực thi trên runtime không công cụ; không chép đề bài', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-baseline-'));
  try {
    const ok = { command: 'npm test', ok: true, code: 0, ms: 1 };
    const fail = { command: 'npm test', ok: false, code: 1, ms: 1 };
    const tasks = [
      // xong, lệnh kiểm tra đạt, CTO đạt → đạt có kết quả máy
      task('A', { projectChecks: { baseline: [ok], latest: [ok] }, acceptance: { accepted: true, parsed: true, criteria: [{ name: 'c', result: 'pass', evidence: 'npm test' }] } as never }),
      // xong, reviewer duyệt nhưng lệnh kiểm tra hồi quy → duyệt sai
      task('B', { projectChecks: { baseline: [ok], latest: [fail] }, runs: [{ department: 'dev', status: 'done', subtasks: [], review: { approved: true, summary: '', issues: [], verified: false }, reviewRound: 1 }] as never }),
      // xong, không có gì đo → chỉ tự khai
      task('C', { departments: ['research'], runs: [{ department: 'research', status: 'done', subtasks: [] }] as never }),
      task('D', { status: 'failed' }),
      task('Q', { status: 'queued' }),
      task('V', { options: { variant: 'b/V0#1' } as never }),
    ];
    const calls: Record<string, unknown[]> = {
      A: [
        { ts: '2026-12-01T01:00:00Z', callId: '1', taskId: 'A', department: 'dev', agentId: 'dev-lead', phase: 'discuss', runtime: 'claude-cli', model: 'x', input: 9000, output: 10, cacheRead: 0, durationMs: 1 },
        { ts: '2026-12-01T01:00:00Z', callId: '2', taskId: 'A', department: 'dev', agentId: 'backend-dev', phase: 'execute', runtime: 'claude-cli', model: 'x', input: 1000, output: 990, cacheRead: 0, durationMs: 1 },
      ],
      B: [{ ts: '2026-12-02T01:00:00Z', callId: '3', taskId: 'B', department: 'dev', agentId: 'backend-dev', phase: 'execute', runtime: 'anthropic-api', model: 'x', input: 100, output: 10, cacheRead: 0, durationMs: 1, attempts: [{ kind: 'rate' }] }],
    };
    for (const [id, rows] of Object.entries(calls)) {
      fs.mkdirSync(path.join(dir, id), { recursive: true });
      fs.writeFileSync(path.join(dir, id, 'calls.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    }
    const store = { list: () => tasks, callsFile: (id: string) => path.join(dir, id, 'calls.jsonl') };
    const agents = new Map([['backend-dev', { role: 'member' }], ['dev-lead', { role: 'lead' }]]);
    const b = computeBaseline({ store: store as never, registry: { agents } as never, config: { runtimes: {}, dataDir: path.join(dir, 'none') } as never });

    assert.equal(b.sample.tasks, 4, 'bỏ việc đang chờ và lượt bench');
    assert.equal(b.sample.enough, false);
    assert.deepEqual(b.overall.verifiedSuccess, { n: 1, of: 3, pct: 33.3 });
    assert.equal(b.overall.doneUnmeasured.n, 1);
    assert.equal(b.overall.checks.regressed, 1);
    assert.equal(b.overall.review.falseApprovals, 1);
    assert.equal(b.overall.review.unverified, 1);
    assert.equal(b.overall.review.revisedRuns, 1);
    assert.deepEqual(
      b.departments.map((d) => d.id),
      ['dev', 'research'],
    );
    // họp: phần lớn đầu vào, rất ít đầu ra
    const discuss = b.phases.find((x) => x.phase === 'discuss')!;
    assert.ok(discuss.inputPct > 80 && discuss.outputPct < 2);
    assert.equal(b.noToolExec.calls, 1);
    assert.deepEqual(b.noToolExec.tasks, ['B']);
    assert.deepEqual(b.errorsByRole, { member: { rate: 1 } });
    assert.equal(b.gates.find((g) => g.id === 'no-tool-exec')?.ok, undefined);
    assert.equal(b.gates.find((g) => g.id === 'bench-complete')?.ok, false);

    const md = baselineMarkdown(b);
    assert.match(md, /chưa kết luận/);
    assert.doesNotMatch(md + JSON.stringify(b), /BÍ MẬT|đề bài bí mật/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtimeHasTools: theo loại runtime trong cấu hình', () => {
  const cfg = { runtimes: { ollama: { type: 'openai-api' }, chu: { type: 'openai-api', supportsTools: false }, ext: { type: 'process' } } } as never;
  assert.equal(runtimeHasTools(cfg, 'claude-cli'), true);
  assert.equal(runtimeHasTools(cfg, 'ollama'), true);
  assert.equal(runtimeHasTools(cfg, 'chu'), false);
  assert.equal(runtimeHasTools(cfg, 'ext'), false);
  assert.equal(runtimeHasTools(cfg, 'anthropic-api'), false);
  assert.equal(runtimeHasTools(cfg, 'mock'), false);
});

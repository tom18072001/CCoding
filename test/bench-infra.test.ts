import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { archiveRun, createBench, infraFailure, loadState, outsideLinks, parseSpec, quotaResetAt, removeLeftover, reportMarkdown, runBench, runtimeDrift, summarize, type BenchClient, type BenchEvent, type BenchRun, type BenchState, type RunMetrics } from '../src/bench.js';
import { git } from '../src/git.js';
import type { CallRow } from '../src/kpi.js';
import type { Task, TaskStatus } from '../src/types.js';

// Lỗi bench ngày 01/01/2027: claude-cli chạm hạn mức 5 giờ → mọi lượt sau hỏng dồn dập (~1 phút/lượt, model "<synthetic>", 0 công cụ).
const LIMIT = "You've hit your 5-hour limit · resets 5:10pm (Asia/Bangkok)";
const T0 = Date.parse('2027-01-01T09:52:00Z'); // 16:52 giờ Bangkok

const call = (o: Partial<CallRow>): CallRow => ({ ts: '', callId: 'c', taskId: 't', department: 'dev', agentId: 'a', phase: 'execute', runtime: 'claude-cli', model: 'claude-sonnet', input: 10, output: 10, cacheRead: 0, durationMs: 1000, ...o });
const limited = (ts: number, o: Partial<CallRow> = {}) => call({ ts: new Date(ts).toISOString(), model: '<synthetic>', error: LIMIT, output: 16, ...o });

function task(id: string, status: TaskStatus): Task {
  return {
    id,
    status,
    title: id,
    createdAt: '2027-01-01T00:00:00Z',
    startedAt: '2027-01-01T00:00:00Z',
    finishedAt: '2027-01-01T00:01:00Z',
    updatedAt: '2027-01-01T00:01:00Z',
    runs: [{ department: 'dev', status, subtasks: [{ id: 'S1', status: status === 'done' ? 'done' : 'failed' }], usage: {} }],
    options: {},
  } as unknown as Task;
}

/** Server giả: mỗi lần giao tạo T<n> đã kết thúc ngay với trạng thái/lượt gọi theo `plan(n, lúc giao)`. */
function fakeServer(plan: (n: number, at: number) => { status: TaskStatus; calls: CallRow[]; events?: BenchEvent[]; pause?: Task['pause'] }) {
  let clock = T0;
  const tasks = new Map<string, { t: Task; calls: CallRow[]; events: BenchEvent[] }>();
  const submits: Array<{ id: string; at: number; title: string }> = [];
  const cancelled: string[] = [];
  const client: BenchClient = {
    list: async () => [],
    get: async (id) => tasks.get(id)?.t,
    submit: async (input) => {
      const id = `T${submits.length + 1}`;
      const p = plan(submits.length + 1, clock);
      const t = task(id, p.status);
      if (p.pause) t.pause = p.pause;
      tasks.set(id, { t, calls: p.calls, events: p.events ?? [] });
      submits.push({ id, at: clock, title: input.title ?? '' });
      return tasks.get(id)!.t;
    },
    cancel: async (id) => {
      cancelled.push(id);
      const x = tasks.get(id);
      if (x) x.t = { ...x.t, status: 'cancelled' };
    },
    calls: (id) => tasks.get(id)?.calls ?? [],
    events: (id) => tasks.get(id)?.events ?? [],
  };
  const logs: string[] = [];
  const deps = { sleep: async (ms: number) => void (clock += ms), now: () => clock, log: (m: string) => logs.push(m) };
  return { client, deps, submits, logs, cancelled, now: () => clock };
}

function benchDir(extra: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bench-quota-'));
  const spec = parseSpec({
    name: 'hm',
    projectId: 'p',
    brief: 'Sửa lỗi phân quyền',
    variants: [{ id: 'B', options: {} }, { id: 'C', options: { discussionRounds: 0 } }],
    repeats: 1,
    idle: { quietSec: 0, pollSec: 1 },
    isolate: false,
    ...extra,
  });
  return { root, dir: createBench(root, spec).dir };
}

test('quotaResetAt: đọc giờ mở lại từ thông báo hạn mức (giờ treo tường theo múi giờ trong ngoặc), không đọc được thì undefined', () => {
  assert.equal(quotaResetAt(LIMIT, T0), Date.parse('2027-01-01T10:10:00Z'), '17:10 Bangkok = 10:10 UTC');
  assert.equal(quotaResetAt(LIMIT, Date.parse('2027-01-01T10:30:00Z')), Date.parse('2027-01-02T10:10:00Z'), 'đã qua 17:10 → 17:10 ngày mai');
  assert.equal(quotaResetAt("You've hit your weekly limit · resets Jan 3, 5pm (Asia/Bangkok)", T0), Date.parse('2027-01-03T10:00:00Z'));
  assert.equal(quotaResetAt('resets 12am (UTC)', T0), Date.parse('2027-01-02T00:00:00Z'));
  assert.equal(quotaResetAt('Claude AI usage limit reached|1798797600', T0), 1798797600 * 1000, 'epoch như parseRetryAt');
  assert.equal(quotaResetAt('Claude AI usage limit reached', T0), undefined);
  assert.equal(quotaResetAt('resets 5 (Asia/Bangkok)', T0), undefined, 'không có phút hay am/pm → không đoán');
});

test('bench chạm hạn mức: lượt hỏng vì hạn mức được đưa về chờ, đợi tới giờ mở lại (+2 phút) rồi chạy lại; lượt xong mà pha sau chạm hạn mức thì giữ kết quả nhưng lượt kế tiếp phải chờ', async () => {
  const { root, dir } = benchDir();
  try {
    const s = fakeServer((n, at) => {
      if (n === 1) return { status: 'failed', calls: [limited(at), limited(at + 2000, { phase: 'synthesize' })] }; // B#1 lần 1: hỏng ngay vì hạn mức
      if (n === 2) return { status: 'done', calls: [call({ ts: new Date(at).toISOString(), tools: [{ name: 'Read', args: 'a', ok: true, ms: 1, outputChars: 1 }] }), limited(at + 60_000, { phase: 'accept', error: "You've hit your 5-hour limit · resets 10pm (Asia/Bangkok)" })] };
      return { status: 'done', calls: [call({ ts: new Date(at).toISOString() })] };
    });
    const st = await runBench(dir, s.client, s.deps);
    assert.equal(st.status, 'done', s.logs.join('\n'));
    assert.deepEqual(st.runs.map((r) => [r.key, r.status, r.taskId]), [['B#1', 'done', 'T2'], ['C#1', 'done', 'T3']]);
    const b = st.runs[0];
    assert.equal(b.retries?.length, 1);
    assert.equal(b.retries![0].taskId, 'T1');
    assert.match(b.retries![0].reason, /5-hour limit/);
    assert.ok(s.submits[1].at >= Date.parse('2027-01-01T10:12:00Z') && s.submits[1].at < Date.parse('2027-01-01T10:14:00Z'), `lần giao lại lúc ${new Date(s.submits[1].at).toISOString()}`);
    assert.match(s.submits[1].title, /\[bench hm B#1\]/, 'chạy lại đúng lượt B#1');
    // T2 xong nhưng pha nghiệm thu chạm hạn mức "resets 10pm" → C#1 chỉ giao sau 22:02 Bangkok
    assert.deepEqual(b.metrics?.quota, { calls: 1, phases: ['accept'] });
    assert.ok(s.submits[2].at >= Date.parse('2027-01-01T15:02:00Z'), `C#1 giao lúc ${new Date(s.submits[2].at).toISOString()}`);
    assert.ok(s.logs.some((l) => /↻ B#1: T1 hỏng vì chạm hạn mức/.test(l)));
    assert.equal(loadState(dir).quotaUntil, undefined, 'đã chờ xong thì bỏ mốc chờ');
    const md = reportMarkdown(st);
    assert.match(md, /B#1: lần giao T1 bỏ vì hạn mức/);
    assert.match(md, /chạm hạn mức ở pha accept/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bench chạm hạn mức liên tục: quá trần thử lại thì dừng (stopped) và gợi ý resume; không đọc được giờ thì chờ waitMin; resume làm tiếp', async () => {
  const { root, dir } = benchDir({ quota: { maxRetries: 1, waitMin: 30 } });
  try {
    let blocked = true;
    const s = fakeServer((_n, at) => (blocked ? { status: 'failed', calls: [limited(at, { error: 'Claude AI usage limit reached' })] } : { status: 'done', calls: [call({ ts: new Date(at).toISOString() })] }));
    const st = await runBench(dir, s.client, s.deps);
    assert.equal(st.status, 'stopped');
    assert.equal(s.submits.length, 2, 'lần đầu + 1 lần thử lại, không giao lượt khác');
    assert.ok(s.submits[1].at - s.submits[0].at >= 30 * 60_000, 'chờ waitMin khi không đọc được giờ mở lại');
    assert.deepEqual(st.runs.map((r) => r.status), ['pending', 'pending']);
    assert.equal(st.runs[0].retries?.length, 2);
    assert.equal(st.runs[0].taskId, undefined);
    assert.ok(s.logs.some((l) => /chạm hạn mức 2 lần liên tiếp .* ccoding bench resume/.test(l)), s.logs.join('\n'));
    // hạn mức mở lại → resume: vẫn chờ hết mốc đã ghi, rồi chạy tiếp
    blocked = false;
    const st2 = await runBench(dir, s.client, s.deps);
    assert.equal(st2.status, 'done', s.logs.join('\n'));
    assert.deepEqual(st2.runs.map((r) => r.status), ['done', 'done']);
    assert.equal(st2.runs[0].retries?.length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bench sau khi claude-cli báo lỗi hạn mức có phân loại: bộ điều phối chuyển runtime (log runtime.error quota) hoặc tạm dừng nhiệm vụ (pause quota) — bench nhận ra qua log/pause, hủy nhiệm vụ tạm dừng, chạy lại lượt sau giờ mở lại; lẫn runtime khác cũng chạy lại', async () => {
  const { root, dir } = benchDir({ options: { runtime: 'claude-cli' } });
  try {
    const ev = (at: number, until: string): BenchEvent => ({ ts: new Date(at).toISOString(), kind: 'runtime.error', phase: 'execute', msg: `Backend · claude-cli/sonnet: [quota] ${LIMIT}`, data: { kind: 'quota', until } });
    const s = fakeServer((n, at) => {
      // B#1 lần 1: claude-cli hết hạn mức → bộ điều phối chuyển sang nvidia, nhiệm vụ "xong" nhưng trên model khác
      if (n === 1) return { status: 'done', calls: [call({ ts: new Date(at).toISOString(), runtime: 'nvidia', model: 'qwen' })], events: [ev(at, '2027-01-01T10:10:00.000Z')] };
      // B#1 lần 2: không còn tài nguyên → nhiệm vụ tạm dừng chờ tới 18:00 Bangkok
      if (n === 2) return { status: 'paused', calls: [], pause: { reason: 'quota', detail: 'Tất cả tài nguyên đã thử đều lỗi/hết hạn mức', at: new Date(at).toISOString(), resumeAt: '2027-01-01T11:00:00.000Z' } };
      // C#1 lần 1: không chạm hạn mức nhưng một lượt gọi chạy trên runtime khác (lỗi mạng → chuyển tài nguyên)
      if (n === 4) return { status: 'done', calls: [call({ ts: new Date(at).toISOString() }), call({ ts: new Date(at).toISOString(), runtime: 'cerebras', model: 'x', phase: 'review' })] };
      return { status: 'done', calls: [call({ ts: new Date(at).toISOString() }), call({ ts: new Date(at).toISOString(), runtime: 'n/a', error: 'x' })] };
    });
    const st = await runBench(dir, s.client, s.deps);
    assert.equal(st.status, 'done', s.logs.join('\n'));
    assert.deepEqual(st.runs.map((r) => [r.key, r.status, r.taskId]), [['B#1', 'done', 'T3'], ['C#1', 'done', 'T5']]);
    assert.deepEqual(st.runs[0].retries?.map((r) => r.taskId), ['T1', 'T2']);
    assert.deepEqual(s.cancelled, ['T2'], 'nhiệm vụ tạm dừng vì hạn mức bị hủy, không chờ nhiều giờ');
    assert.ok(s.submits[1].at >= Date.parse('2027-01-01T10:12:00Z'), `lần 2 giao lúc ${new Date(s.submits[1].at).toISOString()} — chờ tới giờ mở lại trong log (+2 phút)`);
    assert.ok(s.submits[2].at >= Date.parse('2027-01-01T11:02:00Z'), `lần 3 giao lúc ${new Date(s.submits[2].at).toISOString()} — chờ tới resumeAt của nhiệm vụ tạm dừng`);
    assert.deepEqual(st.runs[1].retries?.map((r) => r.taskId), ['T4']);
    assert.match(st.runs[1].retries![0].reason, /chuyển runtime: cerebras\/x/);
    assert.ok(s.submits[4].at - s.submits[3].at < 5 * 60_000, 'lẫn runtime mà không chạm hạn mức thì chạy lại ngay, không chờ waitMin');
    assert.ok(s.logs.some((l) => /↻ C#1: T4 lẫn runtime khác runtime yêu cầu/.test(l)), s.logs.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runtimeDrift: chỉ khi lượt bench yêu cầu runtime; bỏ qua lượt hỏng không có runtime (n/a) và mock', () => {
  const calls = [call({}), call({ runtime: 'n/a' }), call({ runtime: 'mock' }), call({ runtime: 'nvidia' })];
  assert.deepEqual(runtimeDrift({ options: { runtime: 'claude-cli' } }, calls).map((c) => c.runtime), ['nvidia']);
  assert.deepEqual(runtimeDrift({ options: {} }, calls), []);
});

function gitRepo(root: string) {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const g = (cwd: string, ...a: string[]) => {
    const r = git(cwd, a);
    assert.ok(r.ok, `${a.join(' ')}: ${r.out}`);
    return r.out;
  };
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, 'config', 'user.email', 'b@x');
  g(repo, 'config', 'user.name', 'b');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
  fs.writeFileSync(path.join(repo, 'a.js'), 'module.exports = 1;\n');
  g(repo, 'add', '.');
  g(repo, 'commit', '-qm', 'gốc');
  return { repo, g, base: g(repo, 'rev-parse', 'HEAD').trim() };
}

test('archiveRun: nhánh không có commit → không tạo bundle (git từ chối bundle rỗng) nhưng vẫn gỡ worktree + nhánh khi sạch; còn thay đổi chưa commit thì giữ lại', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bench-empty-'));
  try {
    const { repo, g, base } = gitRepo(root);
    const out = path.join(root, 'bench');
    fs.mkdirSync(out);
    const wt = path.join(root, 'wt-T2');
    g(repo, 'worktree', 'add', '-q', '-b', 'ccoding/t2', wt, base);
    fs.mkdirSync(path.join(wt, '.ccoding', 'T2'), { recursive: true }); // CCoding tự bỏ qua .ccoding/
    fs.writeFileSync(path.join(wt, '.ccoding', '.gitignore'), '*\n');
    const a = archiveRun(out, { key: 'B#2' }, { workspace: wt, branch: 'ccoding/t2', baseRef: base });
    assert.deepEqual(a, { empty: true });
    assert.ok(!fs.existsSync(wt), 'đã gỡ worktree');
    assert.doesNotMatch(g(repo, 'branch', '--list'), /ccoding\/t2/);
    assert.deepEqual(fs.readdirSync(out), [], 'không có bundle/patch rỗng');

    const wt3 = path.join(root, 'wt-T3');
    g(repo, 'worktree', 'add', '-q', '-b', 'ccoding/t3', wt3, base);
    fs.writeFileSync(path.join(wt3, 'a.js'), 'module.exports = 3; // chưa commit\n');
    const b = archiveRun(out, { key: 'B#3' }, { workspace: wt3, branch: 'ccoding/t3', baseRef: base });
    assert.equal(b.empty, true);
    assert.match(b.note!, /chưa commit — giữ lại/);
    assert.ok(fs.existsSync(path.join(wt3, 'a.js')), 'không gỡ worktree còn thay đổi');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('archiveRun: tháo junction/symlink trỏ ra ngoài worktree TRƯỚC khi gỡ — git worktree remove --force trên Windows xóa xuyên junction', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bench-junction-'));
  try {
    const { repo, g, base } = gitRepo(root);
    const shared = path.join(root, 'shared-node_modules');
    fs.mkdirSync(path.join(shared, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(shared, 'pkg', 'index.js'), 'giữ');
    const wt = path.join(root, 'wt-T1');
    g(repo, 'worktree', 'add', '-q', '-b', 'ccoding/t1', wt, base);
    fs.symlinkSync(shared, path.join(wt, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(wt, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(wt, 'app'), { recursive: true });
    fs.symlinkSync(path.join(wt, 'lib'), path.join(wt, 'app', 'trong'), 'junction'); // liên kết trong worktree: không cần tháo
    assert.deepEqual(outsideLinks(wt), [path.join(wt, 'node_modules')]);
    fs.writeFileSync(path.join(wt, 'a.js'), 'module.exports = 2;\n');
    g(wt, 'commit', '-qam', 'lời giải');
    const out = path.join(root, 'bench');
    fs.mkdirSync(out);
    const a = archiveRun(out, { key: 'A#1' }, { workspace: wt, branch: 'ccoding/t1', baseRef: base });
    if (a.note) t.diagnostic(`archiveRun: ${a.note}`);
    assert.deepEqual([a.bundle, a.patch], ['A_1.bundle', 'A_1.patch']);
    assert.doesNotMatch(a.note ?? '', /giữ lại|lỗi|chưa/, 'không có bước gỡ nào hỏng');
    assert.ok(!fs.existsSync(wt), `đã gỡ worktree (${a.note ?? ''})`);
    assert.equal(fs.readFileSync(path.join(shared, 'pkg', 'index.js'), 'utf8'), 'giữ', 'node_modules dùng chung còn nguyên');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── kết luận sơ bộ: dựng lại đúng bảng lượt của bench 20270101-0806-ab-nd57-3d (số đo rút gọn)
function m(o: { status?: TaskStatus; w: number; wall?: number; tools?: number; calls?: number; failed?: number; models?: string[]; attention?: string; accept?: boolean }): RunMetrics {
  const done = (o.status ?? 'done') === 'done';
  return {
    status: o.status ?? 'done',
    wallSec: o.wall ?? 300,
    calls: o.calls ?? 6,
    failedCalls: o.failed ?? 0,
    tokens: { input: 0, output: o.w / 20, cacheRead: 0, cacheWrite: 0, total: 0, weighted: o.w },
    costUsd: 1,
    byPhase: {},
    tools: { total: o.tools ?? 50, read: 20, write: 20, shell: 10, other: 0, failed: 0, resultChars: 0, resentChars: 0 },
    turns: 0,
    quality: { subtasks: 2, subtasksDone: done ? 2 : 0, approved: done ? true : undefined, reviewRounds: 0, attention: o.attention, checksOk: done ? 2 : undefined, checksTotal: done ? 2 : undefined, acceptOk: done ? 1 : undefined, acceptTotal: done ? 1 : undefined },
    models: o.models ?? ['claude-sonnet'],
  };
}
const limitRun = () => m({ status: 'failed', w: 21_697, wall: 57, tools: 0, calls: 4, failed: 4, models: ['<synthetic>'] });

function state0806(): BenchState {
  const spec = parseSpec({
    name: 'ab-nd57-3d',
    projectId: 'bench-nd57',
    brief: 'Gói 3d',
    ablation: true,
    options: { budgetTokens: 5_000_000 },
    accept: ['node run-accept.cjs'],
    variants: [
      { id: 'B', label: 'Văn phòng đầy đủ', options: {} },
      { id: 'A', label: 'Một agent', mode: 'agent', agentId: 'backend-dev' },
      { id: 'C', options: { discussionRounds: 0 } },
      { id: 'D', options: { reviewMode: 'machine' } },
      { id: 'E', options: { phaseModels: { review: 'opus' } } },
    ],
    repeats: 3,
  });
  const rows: Array<[string, RunMetrics]> = [
    ['B#1', m({ w: 623_672, attention: 'acceptance' })],
    ['A#1', m({ w: 262_696, calls: 2 })],
    ['C#1', m({ w: 570_519, attention: 'acceptance' })],
    ['D#1', m({ w: 470_271, attention: 'acceptance' })],
    ['E#1', m({ w: 615_961, attention: 'acceptance' })],
    ['A#2', m({ w: 291_644, calls: 2 })],
    ['C#2', m({ w: 540_880, attention: 'acceptance' })],
    ['D#2', m({ w: 504_511, attention: 'acceptance' })],
    ['E#2', m({ w: 604_744 })], // pha nghiệm thu chạm hạn mức → không có cờ
    ['B#2', limitRun()],
    ['C#3', limitRun()],
    ['D#3', limitRun()],
    ['E#3', limitRun()],
    ['B#3', limitRun()],
    ['A#3', m({ w: 286_183, calls: 2 })],
  ];
  const runs: BenchRun[] = rows.map(([key, metrics]) => ({ key, variant: key[0], repeat: Number(key[2]), status: metrics.status === 'done' ? 'done' : 'failed', overlap: [], metrics, taskId: `T-${key}` }));
  return { version: 1, id: '20270101-0806-ab-nd57-3d', spec, specHash: '', createdAt: '', updatedAt: '', status: 'done', runs };
}

test('removeLeftover: thư mục worktree còn sót (Git for Windows để lại điểm nối hỏng) — gỡ liên kết trước rồi xóa, không đụng thư mục đích ở ngoài', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bench-leftover-'));
  try {
    const wt = path.join(root, 'wt');
    const shared = path.join(root, 'shared');
    fs.mkdirSync(path.join(shared, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(shared, 'pkg', 'index.js'), 'giữ');
    fs.mkdirSync(path.join(wt, 'app'), { recursive: true });
    fs.mkdirSync(path.join(wt, 'lib'));
    fs.symlinkSync(path.join(wt, 'lib'), path.join(wt, 'app', 'trong'), 'junction');
    fs.rmdirSync(path.join(wt, 'lib')); // đích đã bị git xóa → điểm nối hỏng, đúng như CI 01/01/2027
    fs.symlinkSync(shared, path.join(wt, 'node_modules'), 'junction'); // còn liên kết ra ngoài: gỡ liên kết, giữ nội dung đích
    assert.equal(removeLeftover(path.join(root, 'khong-co')), undefined);
    assert.match(removeLeftover(wt) ?? '', /\(app, node_modules\) — đã xóa nốt/);
    assert.ok(!fs.existsSync(wt));
    assert.equal(fs.readFileSync(path.join(shared, 'pkg', 'index.js'), 'utf8'), 'giữ', 'thư mục đích ở ngoài còn nguyên');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bench kết luận: lượt hỏng vì hạn mức (0 công cụ, <synthetic>) không bị tính là chất lượng kém; cờ "cần xem" không so với biến thể một agent; gốc 1 lượt hợp lệ thì chưa đổi mặc định', () => {
  const st = state0806();
  assert.equal(infraFailure(st.runs[9]), 'hạn mức');
  assert.equal(infraFailure(st.runs[0]), undefined);
  assert.equal(infraFailure({ status: 'failed', metrics: m({ status: 'failed', w: 100, tools: 0, calls: 3, failed: 3 }) }), 'mọi lượt gọi lỗi, 0 công cụ');
  assert.equal(infraFailure({ status: 'failed', metrics: m({ status: 'failed', w: 100, tools: 12, calls: 3, failed: 1 }) }), undefined, 'hỏng thật vẫn tính');
  const s = Object.fromEntries(summarize(st).map((v) => [v.id, v]));
  assert.deepEqual([s.B.runs, s.B.infra, s.B.done], [1, 2, 1]);
  assert.deepEqual([s.C.runs, s.C.infra, s.C.done], [2, 1, 2]);
  assert.equal(s.A.ctoAccept, false);
  for (const id of ['C', 'D', 'E']) assert.doesNotMatch(s[id].verdict!, /Chất lượng kém hơn/, `${id}: ${s[id].verdict}`);
  assert.match(s.C.verdict!, /gốc chỉ có 1 lượt hợp lệ — chưa đủ để đổi mặc định/);
  assert.match(s.D.verdict!, /bỏ 3 lượt hỏng vì hạ tầng/);
  assert.match(s.A.verdict!, /Rẻ hơn \(token quy đổi -55\.\d%\).*gốc chỉ có 1 lượt hợp lệ/);
  assert.match(s.A.verdict!, /A không có pha CTO nghiệm thu — không so cờ cần xem/);
  // hỏng thật (không phải hạ tầng) thì vẫn là chất lượng kém
  const bad = state0806();
  bad.runs[6] = { ...bad.runs[6], status: 'failed', metrics: m({ status: 'failed', w: 500_000, tools: 40, calls: 6, failed: 1 }) };
  assert.match(Object.fromEntries(summarize(bad).map((v) => [v.id, v])).C.verdict!, /Chất lượng kém hơn gốc \(xong 1\/2 lượt, gốc 1\/1\)/);
  // cờ "cần xem" nhiều hơn gốc khi có lệnh nghiệm thu: chỉ ghi chú, không đổi kết luận
  const attn = state0806();
  attn.runs[0].metrics = m({ w: 623_672 });
  assert.match(Object.fromEntries(summarize(attn).map((v) => [v.id, v])).C.verdict!, /cờ cần xem 2\/2, gốc 0\/1 — chỉ tham khảo/);
  const md = reportMarkdown(st);
  assert.match(md, /\| B \| 1\/1 \| 2 \|/);
  assert.match(md, /\| A \| 3\/3 \| — \|.*\| không có CTO \|/);
  assert.match(md, /## Lượt hỏng vì hạ tầng/);
  assert.match(md, /\| B#2 \|.*hỏng vì hạ tầng \(hạn mức\)/);
});

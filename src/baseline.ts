import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import type { Store } from './store.js';
import type { Registry } from './registry.js';
import type { Task } from './types.js';
import { readJsonl } from './util/fsx.js';
import { checksOutcome, type CallRow } from './kpi.js';
import { weighted, loadState } from './bench.js';

/**
 * Số đo nền của harness (G0 trong lộ trình): đọc lịch sử nhiệm vụ đã chạy (task.json + calls.jsonl), KHÔNG gọi model.
 * Chỉ đếm và tính tỉ lệ — không chép đề bài, tiêu đề hay nội dung sản phẩm (dữ liệu nhiệm vụ có thể mang nhãn Bảo mật/Hạn chế).
 * Dùng làm mốc so cho các thay đổi sau (kiểm tra trên diff, thu gọn văn phòng, MCP) với luật quyết viết sẵn trong `gates`.
 */

/** Dưới ngưỡng này mọi tỉ lệ chỉ để xem, không dùng để quyết (ghi "chưa kết luận"). */
export const MIN_SAMPLE = 20;

export interface Rate {
  n: number;
  of: number;
  pct?: number;
}

export interface DeptBaseline {
  id: string;
  tasks: number;
  status: Record<string, number>;
  /** Xong và có ít nhất một kết quả máy/CTO: lệnh kiểm tra của dự án sau cùng đạt và/hoặc CTO đạt — không có cái nào "không đạt". */
  verifiedSuccess: Rate;
  /** Xong mà không có kết quả máy nào (không lệnh kiểm tra, không nghiệm thu đọc được) — chỉ có lời tự khai. */
  doneUnmeasured: Rate;
  checks: { tasks: number; pass: number; regressed: number; fixed: number; stillFailing: number };
  acceptance: { ran: number; accepted: number; notAccepted: number; unparsed: number; criteria: number; criteriaUnknown: number };
  review: {
    runs: number;
    finalApproved: number;
    /** Reviewer có quyền chạy lệnh mà không chạy lệnh nào (`verified=false`). */
    unverified: number;
    verifiable: number;
    /** Reviewer duyệt (kết luận gốc) nhưng lệnh kiểm tra của dự án sau cùng không đạt / CTO không đạt. */
    falseApprovals: number;
    revisedRuns: number;
    revisedThenApproved: number;
  };
  attention: Record<string, number>;
  tokens: { weighted: number; perDoneTask?: number; perVerifiedSuccess?: number };
}

export interface Baseline {
  generatedAt: string;
  filter: { days?: number; project?: string; includeBench: boolean };
  sample: { tasks: number; enough: boolean; min: number };
  overall: DeptBaseline;
  departments: DeptBaseline[];
  /** Tỉ trọng token quy đổi theo pha + tỉ trọng token đầu vào/đầu ra — "họp ăn 45% đầu vào ra 1,3% đầu ra" là số từ bảng này. */
  phases: Array<{ phase: string; calls: number; weightedPct: number; inputPct: number; outputPct: number }>;
  /** Lượt thực thi/sửa chạy trên runtime không có công cụ (làm "trên giấy") — phải về 0 sau G0. */
  noToolExec: { calls: number; tasks: string[]; lastAt?: string; runtimes: Record<string, number> };
  /** Lỗi lượt gọi theo vai × loại lỗi (hạ tầng: quota/rate/auth/transient/timeout; đầu ra: empty/context/model/fatal). */
  errorsByRole: Record<string, Record<string, number>>;
  bench: Array<{ id: string; runs: number; done: number; status: string }>;
  gates: Array<{ id: string; rule: string; ok: boolean | undefined; note: string }>;
}

const rate = (n: number, of: number): Rate => ({ n, of, pct: of ? Math.round((1000 * n) / of) / 10 : undefined });

/** Runtime có công cụ đọc/ghi/chạy lệnh theo cấu hình (không cần khởi tạo runtime). */
export function runtimeHasTools(config: Pick<Config, 'runtimes'>, id: string): boolean {
  const rc = config.runtimes?.[id];
  if (id === 'anthropic-api' || id === 'mock') return false;
  if (id === 'claude-cli' || id === 'codex-cli' || id === 'kimi-cli') return true;
  if (id === 'openai-api' || rc?.type === 'openai-api') return rc?.supportsTools !== false;
  if (rc?.type === 'process' || rc?.type === 'http') return false;
  return true; // không rõ → không tính là vi phạm
}

function emptyDept(id: string): DeptBaseline {
  return {
    id,
    tasks: 0,
    status: {},
    verifiedSuccess: rate(0, 0),
    doneUnmeasured: rate(0, 0),
    checks: { tasks: 0, pass: 0, regressed: 0, fixed: 0, stillFailing: 0 },
    acceptance: { ran: 0, accepted: 0, notAccepted: 0, unparsed: 0, criteria: 0, criteriaUnknown: 0 },
    review: { runs: 0, finalApproved: 0, unverified: 0, verifiable: 0, falseApprovals: 0, revisedRuns: 0, revisedThenApproved: 0 },
    attention: {},
    tokens: { weighted: 0 },
  };
}

/** Kết quả máy/CTO của một nhiệm vụ: true = đạt, false = không đạt, undefined = không đo. */
function machineVerdict(t: Task): boolean | undefined {
  const ch = checksOutcome(t);
  const acc = t.acceptance?.parsed ? t.acceptance.accepted : undefined;
  if (ch === undefined && acc === undefined) return undefined;
  return (ch ? ch.pass : true) && acc !== false;
}

function addTask(d: DeptBaseline, t: Task, tokens: number): void {
  d.tasks++;
  d.status[t.status] = (d.status[t.status] ?? 0) + 1;
  d.tokens.weighted += tokens;
  const ch = checksOutcome(t);
  if (ch) {
    d.checks.tasks++;
    if (ch.pass) d.checks.pass++;
    if (ch.regressed) d.checks.regressed++;
    if (ch.fixed) d.checks.fixed++;
    if (ch.stillFailing) d.checks.stillFailing++;
  }
  const acc = t.acceptance;
  if (acc) {
    d.acceptance.ran++;
    if (!acc.parsed) d.acceptance.unparsed++;
    else if (acc.accepted) d.acceptance.accepted++;
    else d.acceptance.notAccepted++;
    d.acceptance.criteria += acc.criteria.length;
    d.acceptance.criteriaUnknown += acc.criteria.filter((c) => c.result === 'unknown').length;
  }
  if (t.attention) d.attention[t.attention.reason] = (d.attention[t.attention.reason] ?? 0) + 1;
  const bad = ch ? !ch.pass : false;
  const accBad = acc?.parsed ? !acc.accepted : false;
  for (const r of t.runs) {
    if (!r.review) continue;
    d.review.runs++;
    if (r.review.approved) d.review.finalApproved++;
    if (r.review.verified !== undefined) {
      d.review.verifiable++;
      if (r.review.verified === false) d.review.unverified++;
    }
    if ((r.review.reviewerApproved ?? r.review.approved) && r.review.by !== 'director' && (bad || accBad)) d.review.falseApprovals++;
    if ((r.reviewRound ?? 0) > 0) {
      d.review.revisedRuns++;
      if (r.review.approved) d.review.revisedThenApproved++;
    }
  }
}

function finish(d: DeptBaseline, tasks: Task[], tokensOf: (t: Task) => number): void {
  const done = tasks.filter((t) => t.status === 'done');
  const success = done.filter((t) => machineVerdict(t) === true);
  const unmeasured = done.filter((t) => machineVerdict(t) === undefined);
  d.verifiedSuccess = rate(success.length, done.length);
  d.doneUnmeasured = rate(unmeasured.length, done.length);
  const sum = (xs: Task[]) => xs.reduce((n, t) => n + tokensOf(t), 0);
  if (done.length) d.tokens.perDoneTask = Math.round(sum(done) / done.length);
  if (success.length) d.tokens.perVerifiedSuccess = Math.round(sum(tasks) / success.length);
}

export interface BaselineDeps {
  store: Pick<Store, 'list' | 'callsFile'>;
  registry?: Pick<Registry, 'agents'>;
  config: Pick<Config, 'runtimes' | 'dataDir'>;
}

export function computeBaseline(deps: BaselineDeps, f: { days?: number; project?: string; includeBench?: boolean } = {}): Baseline {
  const since = f.days ? Date.now() - f.days * 86_400_000 : 0;
  const tasks = deps.store
    .list()
    .filter((t) => t.status !== 'queued')
    .filter((t) => f.includeBench || !t.options?.variant)
    .filter((t) => (!since || Date.parse(t.createdAt) >= since) && (!f.project || t.projectId === f.project));
  const callsBy = new Map<string, CallRow[]>();
  for (const t of tasks) callsBy.set(t.id, readJsonl<CallRow>(deps.store.callsFile(t.id)));
  const tokensOf = (t: Task) => (callsBy.get(t.id) ?? []).reduce((n, c) => n + weighted(c), 0);

  const overall = emptyDept('*');
  const depts = new Map<string, DeptBaseline>();
  const deptTasks = new Map<string, Task[]>();
  for (const t of tasks) {
    const tok = tokensOf(t);
    addTask(overall, t, tok);
    for (const id of new Set(t.runs.map((r) => r.department).concat(t.runs.length ? [] : [t.department ?? '?']))) {
      const d = depts.get(id) ?? depts.set(id, emptyDept(id)).get(id)!;
      // nhiệm vụ nhiều phòng: token cả nhiệm vụ tính cho mọi phòng tham gia (đủ để so, không cộng dồn thành tổng)
      addTask(d, { ...t, runs: t.runs.filter((r) => r.department === id) }, tok);
      (deptTasks.get(id) ?? deptTasks.set(id, []).get(id)!).push(t);
    }
  }
  finish(overall, tasks, tokensOf);
  for (const [id, d] of depts) finish(d, deptTasks.get(id)!, tokensOf);

  const ph = new Map<string, { calls: number; w: number; inp: number; out: number }>();
  const noTool: Baseline['noToolExec'] = { calls: 0, tasks: [], runtimes: {} };
  const errs: Baseline['errorsByRole'] = {};
  let W = 0;
  let IN = 0;
  let OUT = 0;
  for (const [taskId, calls] of callsBy) {
    for (const c of calls) {
      const w = weighted(c);
      const inp = c.input + c.cacheRead + (c.cacheWrite ?? 0);
      const p = ph.get(c.phase) ?? ph.set(c.phase, { calls: 0, w: 0, inp: 0, out: 0 }).get(c.phase)!;
      p.calls++;
      p.w += w;
      p.inp += inp;
      p.out += c.output;
      W += w;
      IN += inp;
      OUT += c.output;
      if ((c.phase === 'execute' || c.phase === 'revise') && !c.error && c.runtime && c.runtime !== 'n/a' && !runtimeHasTools(deps.config, c.runtime)) {
        noTool.calls++;
        noTool.runtimes[c.runtime] = (noTool.runtimes[c.runtime] ?? 0) + 1;
        if (!noTool.tasks.includes(taskId)) noTool.tasks.push(taskId);
        if (!noTool.lastAt || c.ts > noTool.lastAt) noTool.lastAt = c.ts;
      }
      const kinds = [...(c.attempts ?? []).map((a) => a.kind), ...(c.errorKind && !(c.attempts ?? []).length ? [c.errorKind] : [])];
      if (kinds.length) {
        const role = deps.registry?.agents.get(c.agentId)?.role ?? c.agentId;
        const row = (errs[role] ??= {});
        for (const k of kinds) row[k] = (row[k] ?? 0) + 1;
      }
    }
  }
  const pct = (a: number, b: number) => (b ? Math.round((1000 * a) / b) / 10 : 0);
  const phases = [...ph.entries()]
    .map(([phase, p]) => ({ phase, calls: p.calls, weightedPct: pct(p.w, W), inputPct: pct(p.inp, IN), outputPct: pct(p.out, OUT) }))
    .sort((a, b) => b.weightedPct - a.weightedPct);

  const bench: Baseline['bench'] = [];
  const benchRoot = path.join(deps.config.dataDir, 'bench');
  if (fs.existsSync(benchRoot))
    for (const id of fs.readdirSync(benchRoot)) {
      try {
        const st = loadState(path.join(benchRoot, id));
        bench.push({ id, runs: st.runs.length, done: st.runs.filter((r) => r.status === 'done').length, status: st.status });
      } catch {
        /* không phải thư mục bench */
      }
    }

  const enough = tasks.length >= MIN_SAMPLE;
  const gates: Baseline['gates'] = [
    {
      id: 'no-tool-exec',
      rule: 'Không lượt thực thi/sửa nào chạy trên runtime không có công cụ (kể từ bản vá G0)',
      ok: noTool.calls === 0 ? true : undefined,
      note: noTool.calls ? `${noTool.calls} lượt trong lịch sử, gần nhất ${noTool.lastAt ?? '?'} — bản vá G0 chặn từ nay; đo lại sau một tuần chạy thật` : 'đạt',
    },
    {
      id: 'bench-complete',
      rule: 'G2 (so văn phòng với agent đơn) chỉ bắt đầu khi có ít nhất một lượt bench hoàn chỉnh',
      ok: bench.some((b) => b.runs > 0 && b.done === b.runs),
      note: bench.length ? bench.map((b) => `${b.id}: ${b.done}/${b.runs}`).join('; ') : 'chưa có bench nào',
    },
    {
      id: 'sample',
      rule: `Tỉ lệ chỉ dùng để quyết khi có ≥ ${MIN_SAMPLE} nhiệm vụ trong mẫu`,
      ok: enough,
      note: enough ? `${tasks.length} nhiệm vụ` : `${tasks.length} nhiệm vụ — chưa kết luận`,
    },
    {
      id: 'unmeasured',
      rule: 'Nhiệm vụ "xong" mà không có kết quả máy/CTO phải dưới 30% (nếu không, chưa đủ cổng tất định để so biến thể)',
      ok: overall.doneUnmeasured.of ? (overall.doneUnmeasured.pct ?? 0) < 30 : undefined,
      note: `${overall.doneUnmeasured.n}/${overall.doneUnmeasured.of} nhiệm vụ xong chỉ có lời tự khai`,
    },
  ];

  return {
    generatedAt: new Date().toISOString(),
    filter: { days: f.days, project: f.project, includeBench: !!f.includeBench },
    sample: { tasks: tasks.length, enough, min: MIN_SAMPLE },
    overall,
    departments: [...depts.values()].sort((a, b) => b.tasks - a.tasks),
    phases,
    noToolExec: noTool,
    errorsByRole: errs,
    bench,
    gates,
  };
}

const p = (r: Rate) => (r.of ? `${r.n}/${r.of} (${r.pct}%)` : '—');
const k = (n?: number) => (n === undefined ? '—' : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

export function baselineMarkdown(b: Baseline): string {
  const L: string[] = [];
  L.push(`# Số đo nền harness CCoding`, '');
  L.push(`Tạo lúc ${b.generatedAt} · ${b.sample.tasks} nhiệm vụ${b.filter.days ? ` trong ${b.filter.days} ngày` : ''}${b.filter.project ? ` · dự án ${b.filter.project}` : ''}${b.filter.includeBench ? ' · gồm lượt bench' : ' · không gồm lượt bench'}.`);
  if (!b.sample.enough) L.push('', `> Mẫu dưới ${b.sample.min} nhiệm vụ: mọi tỉ lệ dưới đây **chưa kết luận**, chỉ để xem.`);
  L.push('', '## Luật quyết', '', '| Cổng | Luật | Trạng thái | Ghi chú |', '|---|---|---|---|');
  for (const g of b.gates) L.push(`| ${g.id} | ${g.rule} | ${g.ok === true ? 'đạt' : g.ok === false ? 'chưa đạt' : 'chưa đo được'} | ${g.note} |`);
  L.push('', '## Kết quả theo phòng', '', '| Phòng | Nhiệm vụ | Xong có kết quả máy đạt | Xong chỉ có lời tự khai | Kiểm tra: đạt / hồi quy | CTO: đạt / chưa / không đọc được | Tiêu chí CTO "chưa rõ" | Review không chạy lệnh | Duyệt sai | Token/việc xong | Token/việc đạt |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const d of [b.overall, ...b.departments])
    L.push(
      `| ${d.id === '*' ? '**Tất cả**' : d.id} | ${d.tasks} | ${p(d.verifiedSuccess)} | ${p(d.doneUnmeasured)} | ${d.checks.tasks ? `${d.checks.pass}/${d.checks.tasks} · ${d.checks.regressed}` : '—'} | ${d.acceptance.ran ? `${d.acceptance.accepted} / ${d.acceptance.notAccepted} / ${d.acceptance.unparsed}` : '—'} | ${p(rate(d.acceptance.criteriaUnknown, d.acceptance.criteria))} | ${p(rate(d.review.unverified, d.review.verifiable))} | ${d.review.falseApprovals} | ${k(d.tokens.perDoneTask)} | ${k(d.tokens.perVerifiedSuccess)} |`,
    );
  L.push('', 'Token quy đổi = đầu vào + 1,25 × ghi cache + 0,1 × đọc cache + 5 × đầu ra (như `ccoding bench`). "Token/việc đạt" = token mọi nhiệm vụ của phòng chia số việc có kết quả máy đạt.');
  L.push('', '## Token theo pha', '', '| Pha | Lượt gọi | Token quy đổi | Đầu vào | Đầu ra |', '|---|---|---|---|---|');
  for (const x of b.phases) L.push(`| ${x.phase} | ${x.calls} | ${x.weightedPct}% | ${x.inputPct}% | ${x.outputPct}% |`);
  L.push('', '## Thực thi trên runtime không có công cụ', '');
  L.push(b.noToolExec.calls ? `${b.noToolExec.calls} lượt ở ${b.noToolExec.tasks.length} nhiệm vụ (${Object.entries(b.noToolExec.runtimes).map(([r, n]) => `${r}: ${n}`).join(', ')}), gần nhất ${b.noToolExec.lastAt}.` : 'Không có.');
  const roles = Object.entries(b.errorsByRole);
  if (roles.length) {
    const kinds = [...new Set(roles.flatMap(([, r]) => Object.keys(r)))].sort();
    L.push('', '## Lỗi lượt gọi theo vai', '', `| Vai | ${kinds.join(' | ')} |`, `|---|${kinds.map(() => '---').join('|')}|`);
    for (const [role, r] of roles) L.push(`| ${role} | ${kinds.map((x) => r[x] ?? 0).join(' | ')} |`);
  }
  L.push('', '## Bench', '', b.bench.length ? b.bench.map((x) => `- ${x.id}: ${x.done}/${x.runs} lượt xong (${x.status})`).join('\n') : 'Chưa có.');
  return L.join('\n') + '\n';
}

/** Lưu bản đo vào data/analysis/ (JSON + markdown) để so với lần đo sau. */
export function saveBaseline(dataDir: string, b: Baseline): { json: string; md: string } {
  const dir = path.join(dataDir, 'analysis');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = b.generatedAt.slice(0, 10);
  const json = path.join(dir, `baseline-${stamp}.json`);
  const md = path.join(dir, `baseline-${stamp}.md`);
  fs.writeFileSync(json, JSON.stringify(b, null, 2));
  fs.writeFileSync(md, baselineMarkdown(b));
  return { json, md };
}

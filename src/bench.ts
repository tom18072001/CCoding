// Benchtest biến thể tối ưu token: chạy CÙNG một đề bài trên cùng dự án với từng biến thể tùy chọn nhiệm vụ (cắt đầu ra shell,
// bản đồ repo gọn, bỏ họp, model theo pha…), xen kẽ, lặp ≥ 2 lần, chỉ chạy khi máy không có nhiệm vụ thật — rồi so thời gian,
// token quy đổi, số thao tác công cụ và chất lượng (review, lệnh kiểm tra của dự án, lệnh nghiệm thu) với biến thể gốc.
// Chỉ đổi mặc định khi báo cáo cho thấy biến thể tốt hơn mà chất lượng không kém.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { git } from './git.js';
import type { CallRow } from './kpi.js';
import { SYNTHETIC_MODEL } from './runtimes/claude-cli.js';
import { classifyError, parseRetryAt } from './runtimes/errors.js';
import { shellReadsOnly, shellWrites } from './tools/shell-policy.js';
import type { NewTaskInput, Task, TaskMode, TaskOptions, TaskStatus } from './types.js';
import { readJsonFile, writeJsonAtomic, writeText } from './util/fsx.js';

export interface BenchVariant {
  id: string;
  label?: string;
  /** Tùy chọn nhiệm vụ riêng của biến thể (ghép đè lên `options` chung). */
  options: Partial<TaskOptions>;
  /** Chế độ riêng của biến thể (ablation A: `agent` + `agentId` = một agent với cùng công cụ và bộ đệm). Bỏ trống = theo spec. */
  mode?: TaskMode;
  agentId?: string;
  department?: string;
}

export interface BenchSpec {
  name: string;
  projectId: string;
  brief: string;
  title?: string;
  mode?: TaskMode;
  department?: string;
  /**
   * Ablation: mọi biến thể chạy CÙNG ngân sách token — bắt buộc `options.budgetTokens` chung, cấm biến thể đặt lại
   * `budgetTokens`/`subtaskBudgetTokens`/`budgetMode` (so kiến trúc, không so ngân sách).
   */
  ablation?: boolean;
  /** Tùy chọn chung cho mọi lượt (vd. maxParallel, budgetMode). */
  options?: Partial<TaskOptions>;
  /** Biến thể đầu tiên là gốc để so sánh. */
  variants: BenchVariant[];
  repeats?: number;
  /** Lệnh nghiệm thu chạy trong worktree của nhiệm vụ sau mỗi lượt (do người soạn spec viết — tin cậy). */
  accept?: string[];
  /** quietSec: số giây liên tục không có nhiệm vụ thật mới bắt đầu một lượt · pollSec · maxWaitMin: chờ quá lâu thì dừng (chạy tiếp bằng resume). */
  idle?: { quietSec?: number; pollSec?: number; maxWaitMin?: number };
  /** Lượt chạy quá thời gian này thì hủy và ghi là hỏng. */
  runTimeoutMin?: number;
  /** Nghỉ giữa hai lượt (giây) — vd. > 300 để cache prompt của lượt trước hết hạn. */
  gapSec?: number;
  /**
   * Cách ly lượt (mặc định bật): xong lượt thì lưu nhánh nhiệm vụ thành bundle + patch trong thư mục bench rồi gỡ worktree + nhánh khỏi
   * repo dự án — lượt sau không thấy lời giải của lượt trước qua `git log --all`/`git branch`.
   */
  isolate?: boolean;
  /**
   * Lượt chạm hạn mức gói (vd. claude-cli "You've hit your 5-hour limit · resets 5:10pm (Asia/Bangkok)"): nhiệm vụ chưa xong thì
   * đưa lượt về chờ, đợi tới giờ mở lại (đọc từ thông báo, cộng `marginMin`; không đọc được thì chờ `waitMin` phút) rồi chạy lại.
   * Quá `maxRetries` lần liên tiếp thì dừng (chạy tiếp bằng resume).
   */
  quota?: { waitMin?: number; marginMin?: number; maxRetries?: number };
}

export type BenchRunStatus = 'pending' | 'running' | 'done' | 'failed';

export interface RunMetrics {
  status: TaskStatus;
  wallSec: number;
  calls: number;
  failedCalls: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; weighted: number };
  costUsd: number;
  /** Theo pha: số lượt, giây gọi cộng dồn (lượt song song cộng cả), token quy đổi, token đầu ra. */
  byPhase: Record<string, { calls: number; sec: number; weighted: number; output: number }>;
  /** read: đọc/tìm (kể cả git chỉ đọc, lệnh shell chỉ đọc) · write: ghi/sửa tệp · shell: lệnh khác (test, build…). */
  tools: { total: number; read: number; write: number; shell: number; other: number; failed: number; resultChars: number; resentChars: number };
  turns: number;
  quality: {
    subtasks: number;
    subtasksDone: number;
    /** Mọi phòng được duyệt ở review cuối (undefined: không review). */
    approved?: boolean;
    reviewRounds: number;
    attention?: string;
    checksOk?: number;
    checksTotal?: number;
    acceptOk?: number;
    acceptTotal?: number;
  };
  models: string[];
  /** Lượt gọi chạm hạn mức của gói/nhà cung cấp và pha của chúng (lỗi hạ tầng, không phải chất lượng). */
  quota?: { calls: number; phases: string[] };
}

export interface BenchRun {
  key: string;
  variant: string;
  repeat: number;
  status: BenchRunStatus;
  taskId?: string;
  submittedAt?: string;
  finishedAt?: string;
  /** Nhiệm vụ thật chạy cùng lúc (số đo thời gian không còn sạch). */
  overlap: string[];
  /** Có lúc tạm dừng (vd. chờ hạn mức) — thời gian không so được. */
  paused?: boolean;
  note?: string;
  accept?: Array<{ command: string; code: number | null; ms: number; tail: string }>;
  metrics?: RunMetrics;
  /**
   * Kết quả lượt đã lưu ra thư mục bench (khi cách ly): tệp bundle/patch tương đối thư mục bench, `empty` khi nhánh không có commit
   * nào (không có gì để lưu), ghi chú nếu gỡ chưa hết.
   */
  archived?: { bundle?: string; patch?: string; empty?: boolean; note?: string };
  /** Các lần giao trước của lượt này bị bỏ vì lỗi hạ tầng (hạn mức) rồi chạy lại. */
  retries?: Array<{ taskId: string; reason: string; at: string; weighted?: number; archived?: BenchRun['archived'] }>;
}

export interface BenchState {
  version: 1;
  id: string;
  spec: BenchSpec;
  specHash: string;
  createdAt: string;
  updatedAt: string;
  status: 'pending' | 'running' | 'waiting' | 'stopped' | 'done';
  runs: BenchRun[];
  /** Chạm hạn mức: không giao lượt mới trước thời điểm này (giữ qua resume). */
  quotaUntil?: string;
}

export interface BenchClient {
  list(): Promise<Task[]>;
  get(id: string): Promise<Task | undefined>;
  submit(input: NewTaskInput): Promise<Task>;
  cancel(id: string): Promise<void>;
  calls(taskId: string): CallRow[];
  /** Log của nhiệm vụ (`data/runs/<id>/events.jsonl`) — để thấy lượt gọi lỗi hạn mức mà sổ token không ghi (không có usage). */
  events?(taskId: string): BenchEvent[];
  /** Chạy lệnh nghiệm thu (mặc định: shell cục bộ trong worktree). */
  runCommand?(cwd: string, command: string, timeoutMs: number): { code: number | null; ms: number; tail: string };
}

/** Một dòng log nhiệm vụ mà bench cần đọc (`runtime.error` kèm `data.kind`, `data.until`). */
export interface BenchEvent {
  ts: string;
  kind: string;
  msg?: string;
  phase?: string;
  data?: { kind?: string; until?: string };
}

export interface BenchDeps {
  sleep(ms: number): Promise<void>;
  now(): number;
  log(msg: string): void;
  signal?: AbortSignal;
}

const ID_RE = /^[\w.-]{1,24}$/;
const COMMON_KEYS = ['discussionRounds', 'review', 'maxParallel', 'maxRevisions', 'budgetTokens', 'budgetMode', 'runtime', 'subtaskBudgetTokens', 'bashMaxOutput', 'repoMapMode', 'phaseModels', 'phaseRuntimes', 'reviewMode', 'replanOnReject', 'acceptEvidence'] as const;
const MODES: TaskMode[] = ['project', 'department', 'auto', 'joint', 'agent'];
const BUDGET_KEYS = ['budgetTokens', 'subtaskBudgetTokens', 'budgetMode'] as const;
const ACTIVE: TaskStatus[] = ['running', 'queued'];
const FINISHED: TaskStatus[] = ['done', 'failed', 'cancelled'];

function pickOptions(o: unknown): Partial<TaskOptions> {
  if (!o || typeof o !== 'object') return {};
  const src = o as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of COMMON_KEYS) if (src[k] !== undefined) out[k] = src[k];
  return out as Partial<TaskOptions>;
}

/** Kiểm tra và chuẩn hóa spec (tệp JSON do người vận hành soạn). */
export function parseSpec(raw: unknown): BenchSpec {
  if (!raw || typeof raw !== 'object') throw new Error('Spec benchtest phải là đối tượng JSON');
  const r = raw as Record<string, unknown>;
  const name = String(r.name ?? '').trim();
  if (!ID_RE.test(name)) throw new Error('Spec: "name" bắt buộc, chỉ chữ/số/._- (≤ 24 ký tự)');
  if (typeof r.projectId !== 'string' || !r.projectId.trim()) throw new Error('Spec: thiếu "projectId" (benchtest chạy trên dự án có repo)');
  if (typeof r.brief !== 'string' || !r.brief.trim()) throw new Error('Spec: thiếu "brief" (đề bài)');
  if (!Array.isArray(r.variants) || r.variants.length < 2) throw new Error('Spec: cần ít nhất 2 biến thể (biến thể đầu là gốc)');
  const seen = new Set<string>();
  const variants = r.variants.map((v, i) => {
    const o = (v ?? {}) as Record<string, unknown>;
    const id = String(o.id ?? '').trim();
    if (!ID_RE.test(id)) throw new Error(`Spec: biến thể #${i + 1} thiếu "id" hợp lệ`);
    if (seen.has(id)) throw new Error(`Spec: trùng id biến thể "${id}"`);
    seen.add(id);
    const mode = o.mode === undefined ? undefined : MODES.includes(o.mode as TaskMode) ? (o.mode as TaskMode) : undefined;
    if (o.mode !== undefined && !mode) throw new Error(`Spec: biến thể "${id}" có "mode" không hợp lệ`);
    const agentId = typeof o.agentId === 'string' && o.agentId.trim() ? o.agentId.trim() : undefined;
    if (mode === 'agent' && !agentId) throw new Error(`Spec: biến thể "${id}" chạy một agent cần "agentId"`);
    const department = typeof o.department === 'string' && o.department.trim() ? o.department.trim() : undefined;
    const options = pickOptions(o.options);
    if (r.ablation === true) {
      const bad = BUDGET_KEYS.filter((k) => options[k] !== undefined);
      if (bad.length) throw new Error(`Spec ablation: biến thể "${id}" không được đặt lại ${bad.join(', ')} — mọi biến thể cùng ngân sách`);
    }
    return { id, label: typeof o.label === 'string' ? o.label.slice(0, 120) : undefined, options, mode, agentId, department };
  });
  const common = pickOptions(r.options);
  if (r.ablation === true && !(Number(common.budgetTokens) > 0)) throw new Error('Spec ablation: cần "options.budgetTokens" chung (mọi biến thể cùng ngân sách)');
  if (r.ablation === true) common.budgetMode = 'complete';
  const repeats = Math.min(10, Math.max(1, Math.floor(Number(r.repeats ?? 2)) || 2));
  const accept = Array.isArray(r.accept) ? r.accept.map(String).filter((c) => c.trim()).slice(0, 10) : undefined;
  const idle = (r.idle ?? {}) as Record<string, unknown>;
  const quota = (r.quota ?? {}) as Record<string, unknown>;
  const num = (v: unknown, d: number, lo: number, hi: number) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
  return {
    name,
    projectId: r.projectId.trim(),
    brief: r.brief.trim(),
    title: typeof r.title === 'string' ? r.title.trim().slice(0, 80) || undefined : undefined,
    mode: r.mode === 'project' || r.mode === 'department' || r.mode === 'auto' || r.mode === 'joint' ? r.mode : undefined,
    department: typeof r.department === 'string' && r.department.trim() ? r.department.trim() : undefined,
    ablation: r.ablation === true || undefined,
    options: common,
    variants,
    repeats,
    accept: accept?.length ? accept : undefined,
    idle: { quietSec: num(idle.quietSec, 120, 0, 3600), pollSec: num(idle.pollSec, 15, 1, 600), maxWaitMin: num(idle.maxWaitMin, 720, 1, 10_080) },
    runTimeoutMin: num(r.runTimeoutMin, 60, 1, 600),
    gapSec: num(r.gapSec, 0, 0, 3600),
    isolate: r.isolate !== false,
    quota: { ...QUOTA_DEFAULTS, waitMin: num(quota.waitMin, QUOTA_DEFAULTS.waitMin, 1, 1440), marginMin: num(quota.marginMin, QUOTA_DEFAULTS.marginMin, 0, 120), maxRetries: num(quota.maxRetries, QUOTA_DEFAULTS.maxRetries, 0, 20) },
  };
}

const QUOTA_DEFAULTS = { waitMin: 30, marginMin: 2, maxRetries: 3 };

/** Thứ tự xen kẽ: lần lặp r xoay danh sách biến thể r bước — mỗi biến thể lần lượt đứng ở mọi vị trí (bù trôi theo thời gian, cache ấm). */
export function schedule(spec: BenchSpec): BenchRun[] {
  const n = spec.variants.length;
  const out: BenchRun[] = [];
  for (let r = 0; r < (spec.repeats ?? 2); r++)
    for (let i = 0; i < n; i++) {
      const v = spec.variants[(i + r) % n];
      out.push({ key: `${v.id}#${r + 1}`, variant: v.id, repeat: r + 1, status: 'pending', overlap: [] });
    }
  return out;
}

export function newState(spec: BenchSpec, now = new Date()): BenchState {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
  const iso = now.toISOString();
  return { version: 1, id: `${stamp}-${spec.name}`, spec, specHash: hashSpec(spec), createdAt: iso, updatedAt: iso, status: 'pending', runs: schedule(spec) };
}

export function hashSpec(spec: BenchSpec): string {
  return crypto.createHash('sha256').update(JSON.stringify(spec)).digest('hex').slice(0, 12);
}

/** Tùy chọn gửi kèm một lượt: chung → biến thể → nhãn biến thể; ngân sách 'complete' để không tạm dừng giữa chừng. */
export function runInput(spec: BenchSpec, run: BenchRun): NewTaskInput {
  const v = spec.variants.find((x) => x.id === run.variant);
  if (!v) throw new Error(`Không có biến thể ${run.variant}`);
  const title = spec.title ?? spec.brief.split(/[.\n]/)[0].slice(0, 60);
  return {
    brief: spec.brief,
    title: `[bench ${spec.name} ${run.key}] ${title}`.slice(0, 120),
    mode: v.mode ?? spec.mode ?? 'project',
    department: v.department ?? spec.department,
    agentId: v.agentId,
    projectId: spec.projectId,
    options: { budgetMode: 'complete', ...spec.options, ...v.options, variant: `${spec.name}/${run.key}` },
  };
}

/** Token quy đổi theo giá API (đơn vị = token đầu vào): đầu vào 1 · ghi cache 1,25 · đọc cache 0,1 · đầu ra 5. */
export function weighted(u: { input: number; output: number; cacheRead: number; cacheWrite?: number }): number {
  return Math.round(u.input + 1.25 * (u.cacheWrite ?? 0) + 0.1 * u.cacheRead + 5 * u.output);
}

function toolClass(name: string, args: string): 'read' | 'write' | 'shell' | 'other' {
  if (/^(read_file|search|list_files|git_read|Read|Grep|Glob|LS)$/.test(name)) return 'read';
  if (/^(write_file|edit_file|Write|Edit|MultiEdit|NotebookEdit)$/.test(name)) return 'write';
  if (/^(run_command|Bash|PowerShell)$/.test(name)) return shellWrites(args) ? 'write' : shellReadsOnly(args) ? 'read' : 'shell';
  return 'other';
}

/** Số đo của một lượt từ task.json + calls.jsonl (đã ghi sẵn bởi CCoding). */
export function runMetrics(task: Task, calls: CallRow[], accept?: BenchRun['accept']): RunMetrics {
  const t0 = Date.parse(task.startedAt ?? task.createdAt);
  const t1 = Date.parse(task.finishedAt ?? task.updatedAt);
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, weighted: 0 };
  const byPhase: RunMetrics['byPhase'] = {};
  const tools = { total: 0, read: 0, write: 0, shell: 0, other: 0, failed: 0, resultChars: 0, resentChars: 0 };
  let cost = 0;
  let turns = 0;
  let failed = 0;
  const models = new Set<string>();
  for (const c of calls) {
    const u = { input: c.input ?? 0, output: c.output ?? 0, cacheRead: c.cacheRead ?? 0, cacheWrite: c.cacheWrite ?? 0 };
    tokens.input += u.input;
    tokens.output += u.output;
    tokens.cacheRead += u.cacheRead;
    tokens.cacheWrite += u.cacheWrite;
    const w = weighted(u);
    tokens.weighted += w;
    cost += Number((c as { costUsd?: number }).costUsd ?? 0) || 0;
    turns += c.turns ?? 0;
    if (c.error) failed++;
    if (c.model) models.add(c.model);
    const ph = (byPhase[c.phase] ??= { calls: 0, sec: 0, weighted: 0, output: 0 });
    ph.calls++;
    ph.sec += (c.durationMs ?? 0) / 1000;
    ph.weighted += w;
    ph.output += u.output;
    const list = c.tools ?? [];
    list.forEach((tc, i) => {
      tools.total++;
      tools[toolClass(tc.name, tc.args ?? '')]++;
      if (!tc.ok) tools.failed++;
      tools.resultChars += tc.outputChars ?? 0;
      // kết quả công cụ thứ i được gửi lại ở mọi lượt sau trong cùng lượt gọi (ước lượng: mỗi lượt một công cụ)
      tools.resentChars += (tc.outputChars ?? 0) * (list.length - 1 - i);
    });
  }
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  for (const p of Object.values(byPhase)) p.sec = Math.round(p.sec);
  const subtasks = task.runs.flatMap((r) => r.subtasks);
  const reviewed = task.runs.filter((r) => r.review);
  const latest = task.projectChecks?.latest;
  const limited = quotaCalls(calls);
  return {
    status: task.status,
    wallSec: Number.isFinite(t1 - t0) ? Math.max(0, Math.round((t1 - t0) / 1000)) : 0,
    calls: calls.length,
    failedCalls: failed,
    tokens,
    costUsd: Math.round(cost * 10_000) / 10_000,
    byPhase,
    tools,
    turns,
    quality: {
      subtasks: subtasks.length,
      subtasksDone: subtasks.filter((s) => s.status === 'done').length,
      approved: reviewed.length ? reviewed.every((r) => r.review!.approved) : undefined,
      reviewRounds: task.runs.reduce((a, r) => a + (r.reviewRound ?? 0), 0),
      attention: task.attention?.reason,
      checksOk: latest ? latest.filter((c) => c.ok).length : undefined,
      checksTotal: latest ? latest.length : undefined,
      acceptOk: accept ? accept.filter((a) => a.code === 0).length : undefined,
      acceptTotal: accept ? accept.length : undefined,
    },
    models: [...models],
    ...(limited.length ? { quota: { calls: limited.length, phases: [...new Set(limited.map((c) => c.phase))] } } : {}),
  };
}

/**
 * Lượt gọi chạm hạn mức gói/nhà cung cấp — vd. claude-cli trả `model: '<synthetic>'`, lỗi "You've hit your 5-hour limit · resets
 * 5:10pm (Asia/Bangkok)", 0 công cụ. Phân loại bằng cùng luật với bộ điều phối (`classifyError` → quota).
 */
export function quotaCalls(calls: CallRow[]): CallRow[] {
  return calls.filter((c) => !!c.error && (c.errorKind === 'quota' || classifyError(undefined, c.error) === 'quota'));
}

/** Một lần chạm hạn mức của lượt: lúc nào, ở pha nào, thông báo gì, mở lại lúc nào (nếu bộ điều phối đã đọc được). */
export interface QuotaHit {
  ts: string;
  phase?: string;
  msg: string;
  until?: number;
}

/**
 * Mọi dấu hiệu chạm hạn mức của một nhiệm vụ: lượt gọi trong sổ token (bản cũ: câu hạn mức bị ghi như đầu ra), log `runtime.error`
 * loại quota (claude-cli nay báo lỗi có phân loại → bộ điều phối chuyển tài nguyên, sổ token không ghi lượt hỏng không có usage),
 * và nhiệm vụ bị tạm dừng vì hết tài nguyên (`pause.reason === 'quota'`, mở lại lúc `resumeAt`).
 */
export function quotaHits(calls: CallRow[], events: BenchEvent[] = [], pause?: Task['pause']): QuotaHit[] {
  const hits: QuotaHit[] = quotaCalls(calls).map((c) => ({ ts: c.ts, phase: c.phase, msg: c.error ?? '' }));
  for (const e of events) {
    if (e.kind !== 'runtime.error' || e.data?.kind !== 'quota') continue;
    const until = e.data.until ? Date.parse(e.data.until) : NaN;
    hits.push({ ts: e.ts, phase: e.phase, msg: e.msg ?? '', ...(Number.isFinite(until) ? { until } : {}) });
  }
  if (pause?.reason === 'quota') {
    const until = pause.resumeAt ? Date.parse(pause.resumeAt) : NaN;
    hits.push({ ts: pause.at, msg: pause.detail, ...(Number.isFinite(until) ? { until } : {}) });
  }
  return hits.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));
}

/**
 * Lượt gọi chạy trên runtime khác runtime lượt bench yêu cầu (`options.runtime`) — bộ điều phối chuyển tài nguyên khi runtime chính
 * hết hạn mức/lỗi mạng. Số đo của lượt đó lẫn model khác nên không dùng để so biến thể.
 */
export function runtimeDrift(input: Pick<NewTaskInput, 'options'>, calls: CallRow[]): CallRow[] {
  const want = input.options?.runtime;
  if (!want) return [];
  return calls.filter((c) => !!c.runtime && c.runtime !== want && c.runtime !== 'n/a' && c.runtime !== 'mock');
}

/**
 * Giờ hạn mức mở lại, đọc từ thông báo lỗi bằng `parseRetryAt` (epoch, ISO, "in 5 minutes", "resets 5:10pm (Asia/Bangkok)",
 * "resets Jan 3, 5pm (Asia/Bangkok)"). Không đọc được, hoặc kết quả vô lý (đã qua, xa hơn 8 ngày) → undefined.
 */
export function quotaResetAt(text: string, now: number): number | undefined {
  const t = parseRetryAt(undefined, text, now);
  return t !== undefined && Number.isFinite(t) && t > now - 60_000 && t < now + 8 * 86_400_000 ? t : undefined;
}

function defaultRunCommand(cwd: string, command: string, timeoutMs: number): { code: number | null; ms: number; tail: string } {
  const t0 = Date.now();
  const r = spawnSync(command, { cwd, shell: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  const out = `${r.stdout ?? ''}${r.stderr ? `\n${r.stderr}` : ''}`.trim();
  return { code: r.error ? null : r.status, ms: Date.now() - t0, tail: out.slice(-600) };
}

const isInside = (p: string, root: string) => {
  const rel = path.relative(root, p);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * Liên kết (symlink, junction) trong worktree trỏ RA NGOÀI worktree (hoặc hỏng). Trên Windows, `git worktree remove --force` xóa xuyên
 * junction — vd. `node_modules` nối tới repo thật sẽ bị xóa theo. Trong `node_modules` thật chỉ xét mục trực tiếp và `@scope/*`
 * (chỗ `npm link` đặt liên kết), không đi sâu hơn.
 */
export function outsideLinks(root: string, maxDepth = 8): string[] {
  const out: string[] = [];
  let rootReal: string;
  try {
    rootReal = fs.realpathSync.native(root);
  } catch {
    return out;
  }
  const walk = (dir: string, depth: number, inModules: number) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (e.name === '.git') continue;
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        let target: string | undefined;
        try {
          target = fs.realpathSync.native(p);
        } catch {
          target = undefined;
        }
        if (!target || !isInside(target, rootReal)) out.push(p);
      } else if (e.isDirectory() && depth < maxDepth) {
        if (inModules === 1 && !e.name.startsWith('@')) continue; // node_modules/<gói>: không đi sâu
        if (inModules === 2) continue; // node_modules/@scope/<gói>
        walk(p, depth + 1, e.name === 'node_modules' ? 1 : inModules ? inModules + 1 : 0);
      }
    }
  };
  walk(root, 0, 0);
  return out;
}

/**
 * Dọn thư mục worktree còn sót sau khi `git worktree remove` báo xong (Git for Windows để sót điểm nối, kể cả điểm nối hỏng). Gỡ mọi
 * liên kết trước — gỡ liên kết không đụng tới thư mục đích — rồi mới xóa đệ quy, nên không bao giờ xóa xuyên junction ra ngoài.
 * Không còn gì → undefined; còn → ghi chú (đã xóa nốt / giữ lại vì sao).
 */
export function removeLeftover(dir: string): string | undefined {
  if (!fs.existsSync(dir)) return undefined;
  let left: string;
  try {
    left = fs.readdirSync(dir).join(', ').slice(0, 120) || 'rỗng';
  } catch {
    left = '?';
  }
  const stuck = unlinkAll(outsideLinks(dir));
  if (stuck.length) return `git báo đã gỡ worktree nhưng thư mục còn (${left}); chưa gỡ được liên kết ${stuck.map((l) => path.relative(dir, l)).join(', ').slice(0, 120)} — giữ lại`;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    return `git báo đã gỡ worktree nhưng thư mục còn (${left}), xóa nốt lỗi: ${(e as Error).message.slice(0, 120)}`;
  }
  return `git báo đã gỡ worktree nhưng thư mục còn (${left}) — đã xóa nốt`;
}

/** Gỡ các liên kết (chỉ gỡ liên kết, không đụng thư mục đích). Trả về liên kết gỡ không được. */
function unlinkAll(links: string[]): string[] {
  const failed: string[] = [];
  for (const l of links) {
    try {
      fs.unlinkSync(l);
    } catch {
      try {
        fs.rmdirSync(l); // junction cũ: rmdir gỡ điểm nối, không xóa nội dung đích
      } catch {
        failed.push(l);
      }
    }
  }
  return failed;
}

/**
 * Lưu nhánh của lượt (`base..nhánh` thành bundle + patch) vào thư mục bench rồi gỡ worktree và nhánh khỏi repo dự án.
 * Nhánh không có commit nào (vd. lượt hỏng ngay từ đầu): git từ chối bundle rỗng → không lưu gì, vẫn gỡ nếu worktree sạch
 * (`git status --porcelain` rỗng). Trước khi gỡ, tháo liên kết trỏ ra ngoài worktree (junction `node_modules`…).
 * Xem lại: `git bundle unbundle <tệp>` hoặc `git fetch <tệp> <nhánh>` trong repo dự án; patch đọc trực tiếp.
 */
export function archiveRun(benchDir: string, run: Pick<BenchRun, 'key'>, task: Pick<Task, 'workspace' | 'branch' | 'baseRef'>): NonNullable<BenchRun['archived']> {
  const wt = task.workspace;
  if (!wt || !task.branch || !fs.existsSync(wt)) return { note: 'không có worktree/nhánh để lưu' };
  const common = git(wt, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 30_000);
  if (!common.ok) return { note: `không đọc được repo: ${common.out.slice(0, 200)}` };
  const gitDir = common.out.trim().split('\n').pop()!.trim();
  const repo = path.basename(gitDir) === '.git' ? path.dirname(gitDir) : gitDir;
  const safe = run.key.replace(/[^\w.-]/g, '_');
  const out: NonNullable<BenchRun['archived']> = {};
  const notes: string[] = [];
  const range = task.baseRef ? `${task.baseRef}..${task.branch}` : task.branch;
  const count = git(repo, ['rev-list', '--count', range], 60_000);
  const empty = count.ok && Number(count.out.trim().split('\n').pop()) === 0;
  let removable = false;
  if (empty) {
    out.empty = true;
    const st = git(wt, ['status', '--porcelain'], 60_000);
    if (st.ok && !st.out.trim()) removable = true;
    else notes.push(st.ok ? `nhánh không có commit nhưng worktree còn thay đổi chưa commit — giữ lại để xem (${st.out.split('\n').length} tệp)` : `không đọc được trạng thái worktree: ${st.out.slice(0, 160)}`);
  } else {
    const bundle = path.join(benchDir, `${safe}.bundle`);
    const b = git(repo, ['bundle', 'create', bundle, range], 120_000);
    if (b.ok) out.bundle = path.basename(bundle);
    else notes.push(`bundle lỗi: ${b.out.slice(0, 160)}`);
    if (task.baseRef) {
      const patch = path.join(benchDir, `${safe}.patch`);
      const d = git(repo, ['diff', '--no-color', '--no-ext-diff', `--output=${patch}`, task.baseRef, task.branch], 120_000);
      if (d.ok) out.patch = path.basename(patch);
      else notes.push(`patch lỗi: ${d.out.slice(0, 160)}`);
    }
    // chỉ gỡ khi đã lưu được — không làm mất kết quả của lượt
    removable = !!out.bundle;
  }
  if (removable) {
    const stuck = unlinkAll(outsideLinks(wt));
    if (stuck.length) notes.push(`chưa gỡ được liên kết trỏ ra ngoài worktree (${stuck.map((l) => path.relative(wt, l)).join(', ').slice(0, 160)}) — không gỡ worktree để khỏi xóa xuyên junction`);
    else {
      const rm = git(repo, ['worktree', 'remove', '--force', wt], 120_000);
      if (!rm.ok) notes.push(`gỡ worktree chưa được: ${rm.out.slice(0, 160)}`);
      else {
        // Git for Windows (CI windows-latest) có lúc báo gỡ xong mà thư mục còn: để sót điểm nối bên trong (đích đã bị xóa) — dọn nốt
        const left = removeLeftover(wt);
        if (left) notes.push(left);
        const br = git(repo, ['branch', '-D', task.branch], 30_000);
        if (!br.ok) notes.push(`xóa nhánh chưa được: ${br.out.slice(0, 160)}`);
      }
      git(repo, ['worktree', 'prune'], 30_000);
    }
  }
  if (notes.length) out.note = notes.join('; ');
  return out;
}

export function stateFile(dir: string): string {
  return path.join(dir, 'state.json');
}

export function loadState(dir: string): BenchState {
  const st = readJsonFile<BenchState | undefined>(stateFile(dir), undefined);
  if (!st?.runs) throw new Error(`Không đọc được ${stateFile(dir)}`);
  return st;
}

function save(dir: string, st: BenchState): void {
  st.updatedAt = new Date().toISOString();
  writeJsonAtomic(stateFile(dir), st);
}

/** Đưa lượt về chờ giao lại: bỏ mọi thứ thuộc lần giao hỏng (nhiệm vụ, số đo, lưu trữ, ghi chú, nghiệm thu). */
function resetRun(run: BenchRun): void {
  run.status = 'pending';
  for (const k of ['taskId', 'submittedAt', 'finishedAt', 'metrics', 'archived', 'note', 'accept', 'paused'] as const) delete run[k];
  run.overlap = [];
}

/** Các nhiệm vụ thật (không phải của benchtest này) đang chạy/chờ chạy. */
export function busyTasks(tasks: Task[], own: Set<string>): Task[] {
  return tasks.filter((t) => ACTIVE.includes(t.status) && !own.has(t.id));
}

/**
 * Chạy (hoặc chạy tiếp) benchtest: trước mỗi lượt chờ máy rảnh liên tục `quietSec` giây; giao nhiệm vụ; theo dõi tới khi xong
 * (ghi nhiệm vụ thật chạy chồng); chạy lệnh nghiệm thu; ghi số đo vào state.json sau mỗi lượt — dừng giữa chừng thì `resume` làm tiếp.
 */
export async function runBench(dir: string, client: BenchClient, deps: BenchDeps): Promise<BenchState> {
  const st = loadState(dir);
  const spec = st.spec;
  const idle = { quietSec: 120, pollSec: 15, maxWaitMin: 720, ...spec.idle };
  const quota = { ...QUOTA_DEFAULTS, ...spec.quota };
  const poll = idle.pollSec * 1000;
  const own = new Set(st.runs.flatMap((r) => [r.taskId, ...(r.retries ?? []).map((x) => x.taskId)]).filter((x): x is string => !!x));
  const exec = client.runCommand ?? defaultRunCommand;
  const stamp = (ms: number) => new Date(ms).toLocaleString('vi-VN');
  let first = true;
  /** Số lần chạm hạn mức liên tiếp trong lần chạy này (resume đếm lại từ 0). */
  let quotaStreak = 0;
  for (let i = 0; i < st.runs.length; i++) {
    const run = st.runs[i];
    if (run.status === 'done' || run.status === 'failed') continue;
    if (deps.signal?.aborted) break;
    if (run.status === 'pending') {
      if (!first && spec.gapSec) await deps.sleep(spec.gapSec * 1000);
      // ── vừa chạm hạn mức: chờ tới giờ mở lại rồi mới giao (lượt giao lúc này chắc chắn hỏng trong ~1 phút)
      const until = st.quotaUntil ? Date.parse(st.quotaUntil) : NaN;
      if (Number.isFinite(until) && until > deps.now()) {
        if (until - deps.now() > idle.maxWaitMin * 60_000) {
          st.status = 'stopped';
          save(dir, st);
          deps.log(`⏹ Hạn mức mở lại lúc ${stamp(until)} — quá ${idle.maxWaitMin} phút chờ; dừng. Chạy tiếp bằng: ccoding bench resume ${dir}`);
          return st;
        }
        deps.log(`⏳ ${run.key}: chờ hạn mức mở lại lúc ${stamp(until)}`);
        st.status = 'waiting';
        save(dir, st);
        while (deps.now() < until && !deps.signal?.aborted) await deps.sleep(Math.max(1000, Math.min(60_000, until - deps.now())));
        if (deps.signal?.aborted) break;
      }
      if (st.quotaUntil) {
        delete st.quotaUntil;
        save(dir, st);
      }
      // ── chờ máy rảnh: không có nhiệm vụ thật nào đang chạy/chờ trong quietSec giây liên tục
      const waitStart = deps.now();
      let quietSince: number | undefined;
      let announced = '';
      for (;;) {
        if (deps.signal?.aborted) break;
        const busy = busyTasks(await client.list(), own);
        if (busy.length) {
          quietSince = undefined;
          const ids = busy.map((t) => t.id).join(', ');
          if (ids !== announced) deps.log(`⏳ ${run.key}: chờ nhiệm vụ đang chạy xong (${ids})`);
          announced = ids;
          if (st.status !== 'waiting') {
            st.status = 'waiting';
            save(dir, st);
          }
        } else {
          quietSince ??= deps.now();
          if (deps.now() - quietSince >= idle.quietSec * 1000) break;
        }
        if (deps.now() - waitStart > idle.maxWaitMin * 60_000) {
          st.status = 'stopped';
          save(dir, st);
          deps.log(`⏹ Chờ máy rảnh quá ${idle.maxWaitMin} phút — dừng; chạy tiếp bằng: ccoding bench resume ${dir}`);
          return st;
        }
        await deps.sleep(poll);
      }
      if (deps.signal?.aborted) break;
      const t = await client.submit(runInput(spec, run));
      run.taskId = t.id;
      run.status = 'running';
      run.submittedAt = new Date(deps.now()).toISOString();
      own.add(t.id);
      st.status = 'running';
      save(dir, st);
      deps.log(`▶ ${run.key}: giao ${t.id}`);
    }
    first = false;
    // ── theo dõi tới khi nhiệm vụ kết thúc
    const t0 = run.submittedAt ? Date.parse(run.submittedAt) : deps.now();
    let task: Task | undefined;
    let pausedQuota: Task['pause'];
    for (;;) {
      if (deps.signal?.aborted) break;
      task = run.taskId ? await client.get(run.taskId) : undefined;
      if (!task) {
        run.status = 'failed';
        run.note = 'Không còn nhiệm vụ trên server';
        break;
      }
      if (FINISHED.includes(task.status)) break;
      if (task.status === 'paused' && task.pause?.reason === 'quota') {
        // hết tài nguyên (hạn mức) — nhiệm vụ tự tiếp tục sau nhiều giờ; số đo lượt đó không so được → hủy, chạy lại sau giờ mở lại
        pausedQuota = task.pause;
        await client.cancel(task.id).catch(() => undefined);
        task = (await client.get(task.id)) ?? task;
        break;
      }
      if (task.status === 'paused') run.paused = true;
      const others = busyTasks(await client.list(), own).map((x) => x.id);
      for (const id of others) if (!run.overlap.includes(id)) run.overlap.push(id);
      if (deps.now() - t0 > (spec.runTimeoutMin ?? 60) * 60_000) {
        await client.cancel(task.id).catch(() => undefined);
        run.note = `Quá ${spec.runTimeoutMin} phút — đã hủy`;
        deps.log(`⛔ ${run.key}: ${run.note}`);
        task = (await client.get(task.id)) ?? task;
        break;
      }
      await deps.sleep(poll);
    }
    if (deps.signal?.aborted) {
      save(dir, st);
      break;
    }
    if (task) {
      const calls = client.calls(task.id);
      const limited = quotaHits(calls, client.events?.(task.id) ?? [], pausedQuota);
      const drift = runtimeDrift(runInput(spec, run), calls);
      if (limited.length || drift.length) {
        // ── chạm hạn mức: lượt sau chờ tới giờ mở lại; nhiệm vụ chưa xong, hoặc đã chuyển sang runtime khác = hỏng vì hạ tầng → chạy lại lượt này
        const last = limited[limited.length - 1];
        const msg = last?.msg ?? `chuyển runtime: ${[...new Set(drift.map((c) => `${c.runtime}/${c.model}`))].join(', ')}`;
        // giờ trong thông báo tính theo lúc lượt gọi bị chặn (không phải lúc bench đọc) — "resets 5:10pm" đã qua thì không chờ tới mai
        const hitAt = last ? Date.parse(last.ts) : NaN;
        const reset = last ? (last.until ?? quotaResetAt(msg, Number.isFinite(hitAt) ? hitAt : deps.now())) : undefined;
        const until = reset !== undefined ? reset + quota.marginMin * 60_000 : last ? deps.now() + quota.waitMin * 60_000 : deps.now();
        st.quotaUntil = new Date(Math.max(until, st.quotaUntil ? Date.parse(st.quotaUntil) || 0 : 0)).toISOString();
        if (task.status !== 'done' || drift.length) {
          quotaStreak++;
          const retry = { taskId: task.id, reason: last ? `hạn mức: ${msg.slice(0, 200)}` : msg.slice(0, 200), at: new Date(deps.now()).toISOString(), weighted: runMetrics(task, calls).tokens.weighted } as NonNullable<BenchRun['retries']>[number];
          if (spec.isolate !== false && task.branch) {
            retry.archived = archiveRun(dir, { key: `${run.key}-hanmuc${(run.retries?.length ?? 0) + 1}` }, task);
            if (retry.archived.note) deps.log(`⚠ ${run.key}: ${retry.archived.note}`);
          }
          (run.retries ??= []).push(retry);
          resetRun(run);
          if (quotaStreak > quota.maxRetries) {
            st.status = 'stopped';
            save(dir, st);
            deps.log(`⏹ ${run.key}: chạm hạn mức ${quotaStreak} lần liên tiếp (trần ${quota.maxRetries} lần thử lại) — dừng. Chạy tiếp bằng: ccoding bench resume ${dir}`);
            return st;
          }
          save(dir, st);
          const why = last
            ? `hỏng vì chạm hạn mức ("${msg.slice(0, 120)}") — ${reset !== undefined ? `mở lại lúc ${stamp(reset)}` : `không đọc được giờ mở lại, chờ ${quota.waitMin} phút`}`
            : `lẫn runtime khác runtime yêu cầu (${msg.slice(0, 120)})`;
          deps.log(`↻ ${run.key}: ${retry.taskId} ${why}; chạy lại lượt này (lần ${quotaStreak}/${quota.maxRetries})`);
          i--; // chạy lại đúng lượt này (chờ hạn mức ở đầu vòng)
          continue;
        }
        deps.log(`⚠ ${run.key}: ${limited.length} lượt gọi chạm hạn mức (pha ${[...new Set(limited.map((c) => c.phase))].join(', ')}) nhưng nhiệm vụ đã xong — giữ kết quả; lượt sau chờ tới ${stamp(Date.parse(st.quotaUntil))}`);
      } else quotaStreak = 0;
      if (task.status === 'done' && spec.accept?.length && task.workspace && fs.existsSync(task.workspace))
        run.accept = spec.accept.map((command) => ({ command, ...exec(task!.workspace!, command, 10 * 60_000) }));
      run.metrics = runMetrics(task, calls, run.accept);
      run.status = task.status === 'done' && !run.note ? 'done' : 'failed';
      if (spec.isolate !== false && task.branch) {
        run.archived = archiveRun(dir, run, task);
        if (run.archived.note) deps.log(`⚠ ${run.key}: ${run.archived.note}`);
      }
      run.finishedAt = new Date(deps.now()).toISOString();
      const m = run.metrics;
      deps.log(`${run.status === 'done' ? '✓' : '✗'} ${run.key}: ${task.status} · ${m.wallSec}s · ${m.tokens.weighted.toLocaleString('vi-VN')} token quy đổi · ${m.tools.total} công cụ${run.overlap.length ? ` · chạy chồng ${run.overlap.join(', ')}` : ''}`);
    }
    save(dir, st);
  }
  if (st.runs.every((r) => r.status === 'done' || r.status === 'failed')) st.status = 'done';
  else if (st.status !== 'stopped') st.status = 'stopped';
  save(dir, st);
  if (st.status === 'done') writeReport(dir, st);
  return st;
}

// ── báo cáo ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface VariantSummary {
  id: string;
  label?: string;
  options: Partial<TaskOptions>;
  /** Lượt hợp lệ để so chất lượng: có số đo, không hỏng vì hạ tầng. */
  runs: number;
  /** Lượt hỏng vì hạ tầng (hạn mức gói, mọi lượt gọi lỗi mà 0 công cụ) — không tính vào so chất lượng. */
  infra: number;
  /** Biến thể có pha CTO nghiệm thu (chế độ một agent thì không) — cờ "cần xem" chỉ so được giữa các biến thể cùng có. */
  ctoAccept: boolean;
  /** Lượt hợp lệ để so thời gian: xong, không chạy chồng nhiệm vụ thật, không tạm dừng. */
  clean: number;
  done: number;
  mean: { wallSec?: number; weighted: number; output: number; cacheWrite: number; cacheRead: number; costUsd: number; tools: number; reads: number; resentChars: number; calls: number };
  range: { wallSec?: [number, number]; weighted: [number, number] };
  quality: { approved: number; reviewed: number; checksOk: number; checksTotal: number; acceptOk: number; acceptTotal: number; attention: number };
  byPhase: Record<string, { weighted: number; sec: number }>;
  delta?: { wallSec?: number; weighted: number; output: number; costUsd: number; tools: number };
  /** Kết luận sơ bộ so với gốc. */
  verdict?: string;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const pct = (v: number, b: number) => (b ? Math.round(((v - b) / b) * 1000) / 10 : 0);

/**
 * Lượt hỏng vì hạ tầng, không phải vì chất lượng của biến thể: có lượt gọi chạm hạn mức, hoặc (state cũ chưa ghi `quota`) mọi
 * lượt gọi lỗi mà không có thao tác công cụ nào. Lượt đã xong thì không tính (kết quả vẫn dùng được).
 */
export function infraFailure(r: Pick<BenchRun, 'status' | 'metrics'>): string | undefined {
  const m = r.metrics;
  if (!m || r.status === 'done') return undefined;
  if (m.quota?.calls) return 'hạn mức';
  if (m.calls > 0 && m.failedCalls === m.calls && m.tools.total === 0) return m.models.length && m.models.every((x) => x === SYNTHETIC_MODEL) ? 'hạn mức' : 'mọi lượt gọi lỗi, 0 công cụ';
  return undefined;
}

export function summarize(st: BenchState): VariantSummary[] {
  const out = st.spec.variants.map((v): VariantSummary => {
    const measured = st.runs.filter((r) => r.variant === v.id && r.metrics);
    const runs = measured.filter((r) => !infraFailure(r));
    const ok = runs.filter((r) => r.status === 'done');
    const clean = ok.filter((r) => !r.overlap.length && !r.paused);
    const ms = ok.map((r) => r.metrics!);
    const w = ms.map((m) => m.tokens.weighted);
    const wall = clean.map((r) => r.metrics!.wallSec);
    const byPhase: VariantSummary['byPhase'] = {};
    for (const m of ms)
      for (const [p, x] of Object.entries(m.byPhase)) {
        const b = (byPhase[p] ??= { weighted: 0, sec: 0 });
        b.weighted += x.weighted / ms.length;
        b.sec += x.sec / ms.length;
      }
    for (const b of Object.values(byPhase)) {
      b.weighted = Math.round(b.weighted);
      b.sec = Math.round(b.sec);
    }
    const all = runs.map((r) => r.metrics!);
    return {
      id: v.id,
      label: v.label,
      options: v.options,
      runs: runs.length,
      infra: measured.length - runs.length,
      ctoAccept: (v.mode ?? st.spec.mode) !== 'agent',
      clean: clean.length,
      done: ok.length,
      mean: {
        wallSec: wall.length ? Math.round(mean(wall)) : undefined,
        weighted: Math.round(mean(w)),
        output: Math.round(mean(ms.map((m) => m.tokens.output))),
        cacheWrite: Math.round(mean(ms.map((m) => m.tokens.cacheWrite))),
        cacheRead: Math.round(mean(ms.map((m) => m.tokens.cacheRead))),
        costUsd: Math.round(mean(ms.map((m) => m.costUsd)) * 100) / 100,
        tools: Math.round(mean(ms.map((m) => m.tools.total))),
        reads: Math.round(mean(ms.map((m) => m.tools.read))),
        resentChars: Math.round(mean(ms.map((m) => m.tools.resentChars))),
        calls: Math.round(mean(ms.map((m) => m.calls))),
      },
      range: { wallSec: wall.length ? [Math.min(...wall), Math.max(...wall)] : undefined, weighted: w.length ? [Math.min(...w), Math.max(...w)] : [0, 0] },
      quality: {
        approved: all.filter((m) => m.quality.approved === true).length,
        reviewed: all.filter((m) => m.quality.approved !== undefined).length,
        checksOk: all.reduce((a, m) => a + (m.quality.checksOk ?? 0), 0),
        checksTotal: all.reduce((a, m) => a + (m.quality.checksTotal ?? 0), 0),
        acceptOk: all.reduce((a, m) => a + (m.quality.acceptOk ?? 0), 0),
        acceptTotal: all.reduce((a, m) => a + (m.quality.acceptTotal ?? 0), 0),
        attention: all.filter((m) => m.quality.attention).length,
      },
      byPhase,
    };
  });
  const base = out[0];
  const rate = (a: number, b: number) => (b ? a / b : 1);
  for (const s of out.slice(1)) {
    s.delta = {
      wallSec: s.mean.wallSec !== undefined && base.mean.wallSec ? pct(s.mean.wallSec, base.mean.wallSec) : undefined,
      weighted: pct(s.mean.weighted, base.mean.weighted),
      output: pct(s.mean.output, base.mean.output),
      costUsd: pct(s.mean.costUsd, base.mean.costUsd),
      tools: pct(s.mean.tools, base.mean.tools),
    };
    if (!s.done || !base.done) {
      s.verdict = `Chưa đủ lượt xong để so${s.infra || base.infra ? ` (lượt hỏng vì hạ tầng không tính: ${s.id} ${s.infra}, gốc ${base.infra})` : ''}`;
      continue;
    }
    // Chất lượng so trên lượt hợp lệ (đã bỏ lượt hỏng vì hạ tầng). Lệnh nghiệm thu (test ẩn) là thước đo chính; cờ "cần xem" của CTO
    // chỉ so khi có cả hai phía không có lệnh nghiệm thu VÀ cả hai đều có pha CTO nghiệm thu (chế độ một agent không có).
    const q = s.quality;
    const bq = base.quality;
    const frac = (a: number, b: number) => `${a}/${b}`;
    const reasons: string[] = [];
    if (rate(s.done, s.runs) < rate(base.done, base.runs)) reasons.push(`xong ${frac(s.done, s.runs)} lượt, gốc ${frac(base.done, base.runs)}`);
    if (rate(q.acceptOk, q.acceptTotal) < rate(bq.acceptOk, bq.acceptTotal)) reasons.push(`nghiệm thu ${frac(q.acceptOk, q.acceptTotal)}, gốc ${frac(bq.acceptOk, bq.acceptTotal)}`);
    if (rate(q.checksOk, q.checksTotal) < rate(bq.checksOk, bq.checksTotal)) reasons.push(`lệnh kiểm tra ${frac(q.checksOk, q.checksTotal)}, gốc ${frac(bq.checksOk, bq.checksTotal)}`);
    if (rate(q.approved, q.reviewed) < rate(bq.approved, bq.reviewed)) reasons.push(`review duyệt ${frac(q.approved, q.reviewed)}, gốc ${frac(bq.approved, bq.reviewed)}`);
    const byAccept = q.acceptTotal > 0 && bq.acceptTotal > 0;
    const attnComparable = s.ctoAccept && base.ctoAccept;
    const attnWorse = attnComparable && q.attention / Math.max(1, s.runs) > bq.attention / Math.max(1, base.runs);
    if (attnWorse && !byAccept) reasons.push(`cần xem ${frac(q.attention, s.runs)}, gốc ${frac(bq.attention, base.runs)}`);
    const notes: string[] = [];
    if (attnWorse && byAccept) notes.push(`cờ cần xem ${frac(q.attention, s.runs)}, gốc ${frac(bq.attention, base.runs)} — chỉ tham khảo, chất lượng so bằng lệnh nghiệm thu`);
    if (!attnComparable && (q.attention || bq.attention)) notes.push(`${s.ctoAccept ? 'gốc' : s.id} không có pha CTO nghiệm thu — không so cờ cần xem`);
    if (s.infra || base.infra) notes.push(`bỏ ${s.infra + base.infra} lượt hỏng vì hạ tầng khỏi so sánh`);
    const tail = notes.length ? ` (${notes.join('; ')})` : '';
    // "rõ" khi dải min–max của hai bên không chồng nhau (ít lượt lặp nên không dùng kiểm định thống kê) — cần ≥ 2 lượt xong mỗi bên
    const few = Math.min(s.done, base.done) < 2;
    const clearly = !few && s.range.weighted[1] < base.range.weighted[0];
    if (reasons.length) s.verdict = `Chất lượng kém hơn gốc (${reasons.join('; ')}) — không đổi mặc định${tail}`;
    else if (s.delta.weighted <= -10 && clearly) s.verdict = `Tốt hơn rõ (token quy đổi ${s.delta.weighted}%, dải không chồng gốc), chất lượng không kém — có thể đổi mặc định${tail}`;
    else if (s.delta.weighted <= -10 && few)
      s.verdict = `Rẻ hơn (token quy đổi ${s.delta.weighted}%), chất lượng không kém, nhưng ${base.done < 2 ? `gốc chỉ có ${base.done}` : `${s.id} chỉ có ${s.done}`} lượt hợp lệ — chưa đủ để đổi mặc định, cần thêm lượt lặp${tail}`;
    else if (s.delta.weighted < 0) s.verdict = `Có xu hướng tốt hơn (${s.delta.weighted}%) nhưng nằm trong biên dao động — cần thêm lượt lặp${tail}`;
    else s.verdict = `Không tốt hơn (token quy đổi ${s.delta.weighted > 0 ? '+' : ''}${s.delta.weighted}%)${tail}`;
  }
  return out;
}

const n0 = (x: number) => Math.round(x).toLocaleString('vi-VN');
const sgn = (x?: number) => (x === undefined ? '—' : `${x > 0 ? '+' : ''}${x}%`);
const optText = (o: Partial<TaskOptions>) =>
  Object.entries(o)
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(', ') || '(như cấu hình hiện tại)';

export function reportMarkdown(st: BenchState): string {
  const sum = summarize(st);
  const s = st.spec;
  const L: string[] = [];
  L.push(`# Benchtest ${s.name} — ${st.id}`, '');
  L.push(`- Dự án: \`${s.projectId}\` · lặp ${s.repeats} lần · xen kẽ (xoay thứ tự mỗi lần lặp) · trạng thái: **${st.status}**`);
  L.push(`- Đề bài: ${s.brief.replace(/\s+/g, ' ').slice(0, 300)}${s.brief.length > 300 ? '…' : ''}`);
  if (s.options && Object.keys(s.options).length) L.push(`- Tùy chọn chung: ${optText(s.options)}`);
  if (s.accept?.length) L.push(`- Lệnh nghiệm thu: ${s.accept.map((c) => `\`${c}\``).join(', ')}`);
  L.push(`- Token quy đổi = đầu vào + 1,25 × ghi cache + 0,1 × đọc cache + 5 × đầu ra (tỉ lệ giá API, đơn vị token đầu vào). Thời gian chỉ tính lượt "sạch" (không chạy chồng nhiệm vụ thật, không tạm dừng).`);
  L.push(`- Chất lượng chỉ so trên lượt hợp lệ: lượt hỏng vì hạ tầng (chạm hạn mức gói, mọi lượt gọi lỗi mà 0 công cụ) được đếm riêng. Thước đo chính là lệnh nghiệm thu; cờ "cần xem" của CTO chỉ để tham khảo và không so với biến thể không có pha CTO nghiệm thu (chế độ một agent).`, '');
  L.push('## Biến thể', '');
  for (const v of s.variants) L.push(`- **${v.id}**${v.id === s.variants[0].id ? ' (gốc)' : ''}${v.label ? ` — ${v.label}` : ''}: ${optText(v.options)}${v.mode ? ` · chế độ ${v.mode}${v.agentId ? ` (${v.agentId})` : ''}` : ''}`);
  L.push('', '## Tổng hợp (trung bình mỗi lượt)', '');
  L.push('| Biến thể | Xong/lượt hợp lệ | Hỏng hạ tầng | Thời gian (s) | Token quy đổi | Δ | Đầu ra | Ghi cache | Đọc cache | USD* | Công cụ | Đọc/tìm | Ký tự gửi lại | Duyệt | Kiểm tra | Nghiệm thu | Cần xem |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const v of sum) {
    const q = v.quality;
    L.push(
      `| ${v.id} | ${v.done}/${v.runs} | ${v.infra || '—'} | ${v.mean.wallSec ?? '—'}${v.range.wallSec ? ` (${v.range.wallSec[0]}–${v.range.wallSec[1]})` : ''}${v.delta?.wallSec !== undefined ? ` ${sgn(v.delta.wallSec)}` : ''} | ${n0(v.mean.weighted)} (${n0(v.range.weighted[0])}–${n0(v.range.weighted[1])}) | ${v.delta ? sgn(v.delta.weighted) : 'gốc'} | ${n0(v.mean.output)} | ${n0(v.mean.cacheWrite)} | ${n0(v.mean.cacheRead)} | ${v.mean.costUsd} | ${v.mean.tools} | ${v.mean.reads} | ${n0(v.mean.resentChars)} | ${q.reviewed ? `${q.approved}/${q.reviewed}` : '—'} | ${q.checksTotal ? `${q.checksOk}/${q.checksTotal}` : '—'} | ${q.acceptTotal ? `${q.acceptOk}/${q.acceptTotal}` : '—'} | ${v.ctoAccept ? `${q.attention}/${v.runs}` : 'không có CTO'} |`,
    );
  }
  L.push('', '\\* USD: chi phí quy đổi theo giá API do runtime báo (gói đăng ký không trả tiền theo token — chỉ để so tương đối giữa các model).', '');
  L.push('## Kết luận sơ bộ', '');
  for (const v of sum.slice(1)) L.push(`- **${v.id}**: ${v.verdict}`);
  L.push('', '> Ít lượt lặp → kết luận chỉ là sơ bộ. Chỉ đổi mặc định khi biến thể tốt hơn rõ và chất lượng không kém; nếu nằm trong biên dao động thì chạy thêm lượt.', '');
  const infra = st.runs.filter((r) => infraFailure(r));
  const retried = st.runs.filter((r) => r.retries?.length);
  if (infra.length || retried.length) {
    L.push('## Lượt hỏng vì hạ tầng (không tính vào so chất lượng)', '');
    for (const r of infra) L.push(`- ${r.key} (${r.taskId ?? '—'}): ${infraFailure(r)}${r.metrics?.quota ? ` — ${r.metrics.quota.calls} lượt gọi chạm hạn mức ở pha ${r.metrics.quota.phases.join(', ')}` : ''}; ${r.metrics?.wallSec ?? '—'} s, ${r.metrics?.tools.total ?? 0} công cụ`);
    for (const r of retried) for (const x of r.retries!) L.push(`- ${r.key}: lần giao ${x.taskId} bỏ vì ${x.reason.replace(/\|/g, '/')} — đã chạy lại${x.weighted ? ` (tốn ${n0(x.weighted)} token quy đổi)` : ''}`);
    L.push('');
  }
  const phases = [...new Set(sum.flatMap((v) => Object.keys(v.byPhase)))];
  if (phases.length) {
    L.push('## Theo pha (token quy đổi · giây gọi cộng dồn)', '');
    L.push(`| Pha | ${sum.map((v) => v.id).join(' | ')} |`, `|---|${sum.map(() => '---').join('|')}|`);
    for (const p of phases) L.push(`| ${p} | ${sum.map((v) => (v.byPhase[p] ? `${n0(v.byPhase[p].weighted)} · ${v.byPhase[p].sec}s` : '—')).join(' | ')} |`);
    L.push('');
  }
  L.push('## Từng lượt', '');
  L.push('| Lượt | Nhiệm vụ | Kết quả | Thời gian (s) | Token quy đổi | Lượt gọi | Công cụ (đọc/ghi/lệnh) | Lỗi công cụ | Model | Ghi chú |');
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of st.runs) {
    const m = r.metrics;
    const infraWhy = infraFailure(r);
    const note = [
      infraWhy ? `hỏng vì hạ tầng (${infraWhy})` : '',
      !infraWhy && m?.quota ? `chạm hạn mức ở pha ${m.quota.phases.join(', ')}` : '',
      r.retries?.length ? `chạy lại sau ${r.retries.length} lần hỏng hạ tầng (${r.retries.map((x) => x.taskId).join(', ')})` : '',
      r.note,
      r.archived?.empty ? 'nhánh không có commit' : '',
      r.archived?.note ? `lưu/gỡ: ${r.archived.note}` : '',
      r.overlap.length ? `chạy chồng ${r.overlap.join(', ')}` : '',
      r.paused ? 'có tạm dừng' : '',
      m?.quality.attention ? `cần xem (${m.quality.attention})` : '',
      r.accept?.some((a) => a.code !== 0) ? `nghiệm thu lỗi: ${r.accept.filter((a) => a.code !== 0).map((a) => `\`${a.command}\``).join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('; ');
    L.push(
      m
        ? `| ${r.key} | ${r.taskId ?? '—'} | ${m.status} | ${m.wallSec} | ${n0(m.tokens.weighted)} | ${m.calls} | ${m.tools.total} (${m.tools.read}/${m.tools.write}/${m.tools.shell}) | ${m.tools.failed} | ${m.models.join(', ').slice(0, 60)} | ${note.replace(/\|/g, '/')} |`
        : `| ${r.key} | ${r.taskId ?? '—'} | ${r.status} | — | — | — | — | — | — | ${note.replace(/\|/g, '/')} |`,
    );
  }
  return `${L.join('\n')}\n`;
}

export function writeReport(dir: string, st: BenchState): string {
  const file = path.join(dir, 'report.md');
  writeText(file, reportMarkdown(st));
  writeJsonAtomic(path.join(dir, 'report.json'), { id: st.id, status: st.status, specHash: st.specHash, variants: summarize(st), runs: st.runs });
  return file;
}

/** Tạo thư mục benchtest mới trong data/bench/ (spec + state). */
export function createBench(benchDir: string, spec: BenchSpec, now = new Date()): { dir: string; state: BenchState } {
  const state = newState(spec, now);
  const dir = path.join(benchDir, state.id);
  if (fs.existsSync(stateFile(dir))) throw new Error(`Đã có ${dir}`);
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(path.join(dir, 'spec.json'), spec);
  writeJsonAtomic(stateFile(dir), state);
  return { dir, state };
}

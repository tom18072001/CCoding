import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { App } from './app.js';
import type { BusEvent } from './events.js';
import { nowIso } from './util/ids.js';
import { readJsonl, scanJsonl, type JsonlCache } from './util/fsx.js';
import { MAX_UPLOAD_BYTES } from './uploads.js';
import { clearFixedFeedback, FINDING_LABELS, kpiReport } from './kpi.js';
import { isSafeRef } from './git.js';
import { DiffError, diffSummary, fileDiff, isSha, locate as locateDiff, ownersOf, repoDirFor } from './diff.js';
import { ShipError } from './ship.js';
import { buildTimeline } from './timeline.js';
import { AUDIT_CATS, auditOf, type AuditRow } from './audit.js';
import { listArtifacts } from './artifacts.js';
import { describeSchedule, RoutineError } from './routines.js';
import { verifyChainStream } from './logger.js';
import { deniedReason } from './tools/workspace.js';
import { applyProposal, loadQueue, rejectProposal, runScan, saveQueue } from './learn.js';
import { appendLesson, bufferBlock, BUFFER_MAX_CHARS, effectiveSeverity, isWaived, removeLocalBuffer, saveLocalBuffer, SECTIONS_BY_PHASE, type BufferDef } from './buffers.js';
import type { BudgetMode, Classification, LogEntry, Phase, ProjectDef, TaskMode, ToolAccess } from './types.js';
import type { UsageDim } from './usage.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

const CLASSES: Classification[] = ['public', 'internal', 'confidential', 'restricted'];
const MODES: TaskMode[] = ['auto', 'department', 'project', 'joint', 'agent'];
const DIMS: UsageDim[] = ['agent', 'department', 'task', 'project', 'model', 'runtime', 'day', 'phase'];
const ACCESS: ToolAccess[] = ['none', 'read', 'write', 'exec'];
const BUDGET_MODES: BudgetMode[] = ['pause', 'complete'];

function budgetOpts(b: any) {
  const o: { addBudget?: number; budgetTokens?: number; budgetMode?: BudgetMode; runtime?: string } = {};
  if (b.addBudget !== undefined) o.addBudget = Math.max(0, Number(b.addBudget) || 0);
  if (b.budgetTokens !== undefined) o.budgetTokens = Math.max(0, Number(b.budgetTokens) || 0);
  if (b.budgetMode !== undefined) {
    if (!BUDGET_MODES.includes(b.budgetMode)) throw new HttpError(400, 'Chế độ ngân sách không hợp lệ (pause | complete)');
    o.budgetMode = b.budgetMode;
  }
  if (b.runtime !== undefined) o.runtime = String(b.runtime);
  if (b.from === 'review' || b.from === 'synthesize' || b.from === 'accept') (o as { from?: 'review' | 'synthesize' | 'accept' }).from = b.from;
  if (b.rerun === 'all') (o as { rerun?: string[] | 'all' }).rerun = 'all';
  else if (Array.isArray(b.rerun)) (o as { rerun?: string[] | 'all' }).rerun = b.rerun.map(String).slice(0, 50);
  return o as typeof o & { rerun?: string[] | 'all'; from?: 'review' | 'synthesize' | 'accept' };
}

async function readRaw(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, `Tệp quá lớn (tối đa ${Math.round(limit / 1024 / 1024)} MB)`);
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

class HttpError extends Error {
  constructor(public status: number, msg: string) {
    super(msg);
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

async function readBody(req: http.IncomingMessage, limit = 1_000_000): Promise<any> {
  const ct = req.headers['content-type'] ?? '';
  if (!ct.includes('application/json')) throw new HttpError(415, 'Chỉ nhận Content-Type: application/json');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, 'Nội dung quá lớn');
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'JSON không hợp lệ');
  }
}

/** Ảnh chụp trạng thái cho giao diện. */
export function snapshot(app: App) {
  const { registry, orchestrator, usage, store, config } = app;
  const states = new Map(orchestrator.states().map((s) => [s.id, s]));
  const byAgent = new Map(usage.summary('agent').map((r) => [r.key, r]));
  return {
    now: nowIso(),
    runner: orchestrator.runner,
    taskPrefix: config.taskPrefix,
    herdr: { session: config.herdr.session, inside: app.herdr.insideHerdr() },
    defaults: config.defaults,
    defaultRuntime: config.runtime.default,
    defaultClassification: config.dataProtection.defaultClassification,
    classifications: CLASSES,
    departments: [...registry.departments.values()].map(({ body, file, ...d }) => ({ ...d, charter: body })),
    agents: [...registry.agents.values()].map(({ body, file, ...a }) => ({ ...a, state: states.get(a.id), usage: byAgent.get(a.id) ?? null })),
    tasks: store.list().slice(0, 100),
    projects: store.projects(),
    alerts: orchestrator.alerts.slice(-30),
    tools: { defaultAccess: config.tools.defaultAccess, projectAccess: config.tools.projectAccess },
    usage: {
      total: usage.total(),
      byDepartment: usage.summary('department'),
      byAgent: usage.summary('agent'),
      byTask: usage.summary('task').slice(0, 50),
      byModel: usage.summary('model'),
      byDay: usage.summary('day').sort((a, b) => a.key.localeCompare(b.key)).slice(-30),
    },
    registryErrors: registry.errors,
    buffers: [...registry.buffers.values()].map(bufferMeta),
  };
}

/** Thông tin tóm tắt của một bộ đệm cho giao diện (không gồm đường dẫn tệp trên máy). */
function bufferMeta(b: BufferDef) {
  return {
    id: b.id,
    name: b.name,
    applies: b.applies,
    updated: b.updated,
    source: b.source,
    hasDefault: b.source === 'repo' || !!b.repoFile,
    chars: b.body.length,
    checks: b.checks.map((c) => ({ id: c.id, label: c.label, severity: c.severity, effective: effectiveSeverity(c), runners: c.runners, unlessVerified: c.unlessVerified, when: c.when, on: c.on, paths: c.paths, rule: c.rule, majorFrom: c.majorFrom, waive: c.waive, waived: isWaived(c), fixtures: c.fixtures ? { fail: c.fixtures.fail.length, pass: c.fixtures.pass.length } : undefined, kind: c.require ? 'require' : c.forbid ? 'forbid' : 'each' })),
  };
}

/** Loại sự kiện nhật ký mà dòng thời gian cần. */
const TL_KINDS = new Set(['call.start', 'phase', 'checks.run', 'checks.setup', 'task.paused', 'task.resumed', 'task.start', 'task.done', 'task.failed', 'task.cancelled', 'workspace.merge']);

export function createServer(app: App): http.Server {
  // dòng thời gian: nhớ đệm phần đã đọc của calls.jsonl / events.jsonl theo nhiệm vụ (chỉ trường thời gian, tối đa 64 file)
  const tlCalls: JsonlCache<{ ts: string; callId?: string; subtaskId?: string; department?: string; agentId?: string; phase?: Phase; durationMs: number; error?: string }> = new Map();
  const tlEvents: JsonlCache<LogEntry> = new Map();
  // trang Kiểm toán: chỉ giữ các dòng nhật ký hệ thống thuộc kiểm toán, đọc thêm phần ghi mới
  const auditCache: JsonlCache<AuditRow> = new Map();
  const { config, orchestrator, registry, store, usage, logs, runtimes, bus } = app;
  const publicDir = path.join(config.root, 'public');
  const allowedHosts = new Set([`127.0.0.1:${config.server.port}`, `localhost:${config.server.port}`, `[::1]:${config.server.port}`]);
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(config.server.host);

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const p = url.pathname;

    // Chống DNS rebinding & CSRF khi chỉ lắng nghe trên loopback
    if (loopback && req.headers.host && !allowedHosts.has(req.headers.host)) throw new HttpError(403, 'Host không hợp lệ');
    const origin = req.headers.origin;
    if (origin && req.method !== 'GET' && !allowedHosts.has(origin.replace(/^https?:\/\//, ''))) throw new HttpError(403, 'Origin không hợp lệ');

    if (p.startsWith('/api/')) {
      if (config.server.token) {
        const auth = req.headers.authorization ?? '';
        const tok = auth.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('token');
        if (tok !== config.server.token) throw new HttpError(401, 'Thiếu hoặc sai token');
      }
      return api(req, res, url);
    }

    // File tĩnh
    const rel = p === '/' ? 'index.html' : decodeURIComponent(p.slice(1));
    const file = path.resolve(publicDir, rel);
    if (!file.startsWith(publicDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, 'Không tìm thấy');
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  };

  const api = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    let p = url.pathname;
    // mọi API của nhiệm vụ nhận cả mã ngắn (CC-94): quy về mã đầy đủ trước khi khớp route (giao diện, CLI, liên kết dán)
    const tm = /^\/api\/tasks\/([^/]+)(\/.*)?$/.exec(p);
    if (tm && !store.get(tm[1])) {
      const t = store.resolve(tm[1]);
      if (t) p = `/api/tasks/${t.id}${tm[2] ?? ''}`;
    }

    const q = (k: string) => url.searchParams.get(k) ?? undefined;
    const m = (re: RegExp) => re.exec(p);
    let mm: RegExpExecArray | null;

    if (p === '/api/health') return send(res, 200, { ok: true, runner: orchestrator.runner, pid: process.pid, uptime: process.uptime() });
    if (p === '/api/state') return send(res, 200, snapshot(app));

    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`event: hello\ndata: ${JSON.stringify({ now: nowIso() })}\n\n`);
      const off = bus.subscribe((ev: BusEvent) => res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
      const ping = setInterval(() => res.write(`: ping\n\n`), 20000);
      req.on('close', () => {
        off();
        clearInterval(ping);
      });
      return;
    }

    if (p === '/api/tasks' && req.method === 'GET') return send(res, 200, store.list());
    if (p === '/api/tasks' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.mode && !MODES.includes(b.mode)) throw new HttpError(400, 'Chế độ không hợp lệ');
      // String({...}) = "[object Object]" — 28/10 một nhiệm vụ mất trọn đề bài vì client gửi brief dạng đối tượng
      if (typeof b.brief !== 'string' || !b.brief.trim()) throw new HttpError(400, 'brief phải là chuỗi văn bản, không rỗng');
      if (b.title !== undefined && typeof b.title !== 'string') throw new HttpError(400, 'title phải là chuỗi');
      try {
        const t = orchestrator.submit({
          brief: String(b.brief ?? ''),
          title: b.title ? String(b.title) : undefined,
          mode: b.mode,
          department: b.department || undefined,
          projectId: b.projectId || undefined,
          agentId: b.agentId ? String(b.agentId) : undefined,
          followUp: b.followUp ? String(b.followUp) : undefined,
          continueBranch: typeof b.continueBranch === 'boolean' ? b.continueBranch : undefined,
          options: b.options ?? {},
          attachments: Array.isArray(b.attachments) ? b.attachments.map(String) : undefined,
          backlog: b.backlog === true,
        });
        return send(res, 201, t);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)$/)) && req.method === 'GET') {
      // nhận cả mã ngắn (CC-94) — dùng cho liên kết dán từ nơi khác
      const t = store.resolve(mm[1]);
      if (!t) throw new HttpError(404, 'Không có nhiệm vụ');
      return send(res, 200, { task: t, transcript: store.transcript(t.id), outputs: store.outputs(t.id), usage: usage.summary('agent', { task: t.id }) });
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/file$/))) {
      const text = store.readRunFile(mm[1], q('path') ?? 'FINAL.md');
      if (text === undefined) throw new HttpError(404, 'Không có file');
      return send(res, 200, text);
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/notes$/)) && req.method === 'POST') {
      const b = await readBody(req);
      try {
        return send(res, 200, orchestrator.addNote(mm[1], String(b.text ?? '')));
      } catch (e) {
        throw new HttpError(409, (e as Error).message);
      }
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/cancel$/)) && req.method === 'POST') {
      return send(res, orchestrator.cancel(mm[1]) ? 200 : 409, { ok: true });
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/pause$/)) && req.method === 'POST') {
      return send(res, orchestrator.pause(mm[1]) ? 200 : 409, { ok: true });
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/review$/)) && req.method === 'POST') {
      const b = await readBody(req);
      try {
        return send(
          res,
          200,
          orchestrator.reviewDecision(mm[1], {
            decision: b.decision === 'approve' ? 'approve' : b.decision === 'reject' ? 'reject' : (String(b.decision ?? '') as 'approve'),
            note: b.note ? String(b.note) : undefined,
            subtasks: Array.isArray(b.subtasks) ? b.subtasks.map(String) : undefined,
            department: b.department ? String(b.department) : undefined,
            issues: Array.isArray(b.issues)
              ? b.issues.slice(0, 100).map((i: any) => ({ subtask: String(i?.subtask ?? ''), comment: String(i?.comment ?? ''), department: i?.department ? String(i.department) : undefined }))
              : undefined,
          }),
        );
      } catch (e) {
        throw new HttpError(409, (e as Error).message);
      }
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/plan$/)) && req.method === 'POST') {
      const b = await readBody(req);
      if (b.subtasks !== undefined && !Array.isArray(b.subtasks)) throw new HttpError(400, 'subtasks phải là mảng');
      try {
        return send(
          res,
          200,
          orchestrator.updatePlan(mm[1], {
            department: b.department ? String(b.department) : undefined,
            subtasks: (b.subtasks ?? []).map((x: any) => ({
              id: String(x?.id ?? ''),
              assignee: x?.assignee !== undefined ? String(x.assignee) : undefined,
              dependsOn: Array.isArray(x?.dependsOn) ? x.dependsOn.map(String) : undefined,
              title: typeof x?.title === 'string' ? x.title : undefined,
              description: typeof x?.description === 'string' ? x.description : undefined,
              remove: x?.remove === true,
            })),
            approve: b.approve === true,
            note: typeof b.note === 'string' ? b.note : undefined,
          }),
        );
      } catch (e) {
        throw new HttpError(409, (e as Error).message);
      }
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/ship$/))) {
      try {
        if (req.method === 'POST') {
          const b = await readBody(req);
          // "check": hỏi remote (fetch nhánh xuất phát, ls-remote) — có tác dụng phụ nên chỉ qua POST (đã kiểm Origin)
          if (b.action === 'check') return send(res, 200, await orchestrator.shipStatus(mm[1], { fetch: true }));
          if (b.action !== 'push' && b.action !== 'ff') throw new HttpError(400, 'action phải là "check", "push" hoặc "ff"');
          return send(res, 200, await orchestrator.ship(mm[1], b.action, { override: b.override === true, allowSecrets: b.allowSecrets === true }));
        }
        return send(res, 200, await orchestrator.shipStatus(mm[1]));
      } catch (e) {
        if (e instanceof ShipError) throw new HttpError(e.status, e.message);
        throw e;
      }
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/resume$/)) && req.method === 'POST') {
      const b = await readBody(req);
      try {
        return send(res, 200, orchestrator.resume(mm[1], budgetOpts(b)));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(409, (e as Error).message);
      }
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/stage$/)) && req.method === 'POST') {
      const b = await readBody(req);
      if (b.stage !== 'backlog' && b.stage !== 'todo') throw new HttpError(400, 'Giai đoạn đặt tay chỉ là backlog hoặc todo');
      try {
        return send(res, 200, orchestrator.setStage(mm[1], b.stage));
      } catch (e) {
        throw new HttpError(/Không có nhiệm vụ/.test((e as Error).message) ? 404 : 409, (e as Error).message);
      }
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/props$/)) && req.method === 'POST') {
      const b = await readBody(req);
      if (b.title !== undefined && typeof b.title !== 'string') throw new HttpError(400, 'title phải là chuỗi');
      try {
        const opt = (v: unknown) => (v === undefined ? undefined : v === '' || v === null ? null : String(v));
        return send(res, 200, orchestrator.updateProps(mm[1], { title: b.title, priority: b.priority === '' ? null : b.priority, agentId: opt(b.agentId), projectId: opt(b.projectId) }));
      } catch (e) {
        throw new HttpError(/Không có nhiệm vụ/.test((e as Error).message) ? 404 : 400, (e as Error).message);
      }
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/budget$/)) && req.method === 'POST') {
      const b = await readBody(req);
      try {
        return send(res, 200, orchestrator.updateBudget(mm[1], budgetOpts(b)));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, (e as Error).message);
      }
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/package$/)) && req.method === 'POST') {
      const b = await readBody(req);
      if (b.toolAccess && !ACCESS.includes(b.toolAccess)) throw new HttpError(400, 'Quyền công cụ không hợp lệ');
      if (b.workspace && !fs.existsSync(String(b.workspace))) throw new HttpError(400, `Thư mục không tồn tại: ${b.workspace}`);
      try {
        const r = orchestrator.packageTask(mm[1], {
          ...budgetOpts(b),
          projectId: b.projectId ? String(b.projectId) : undefined,
          name: b.name ? String(b.name) : undefined,
          description: b.description ? String(b.description) : undefined,
          workspace: b.workspace ? String(b.workspace) : undefined,
          toolAccess: b.toolAccess,
          isolation: b.isolation === 'none' || b.isolation === 'worktree' ? b.isolation : undefined,
          resume: !!b.resume,
        });
        return send(res, 200, r);
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(409, (e as Error).message);
      }
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/split$/)) && req.method === 'POST') {
      const b = await readBody(req);
      try {
        const o = budgetOpts(b);
        const r = orchestrator.splitTask(mm[1], {
          subtasks: Array.isArray(b.subtasks) ? b.subtasks.map(String).slice(0, 50) : undefined,
          budgetTokens: o.budgetTokens || undefined,
          budgetMode: o.budgetMode,
        });
        return send(res, 200, r);
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(409, (e as Error).message);
      }
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/calls$/))) {
      if (!store.get(mm[1])) throw new HttpError(404, 'Không có nhiệm vụ');
      const limit = Math.min(500, Number(q('limit') ?? 200));
      const full = q('call');
      const rows = readJsonl<Record<string, unknown>>(store.callsFile(mm[1]), full ? 0 : limit).map((r) =>
        full && r.callId === full ? r : { ...r, text: typeof r.text === 'string' ? (r.text as string).slice(0, 1500) : r.text, textChars: typeof r.text === 'string' ? (r.text as string).length : 0 },
      );
      return send(res, 200, full ? rows.filter((r) => r.callId === full) : rows);
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/events$/))) {
      const limit = Math.min(2000, Number(q('limit') ?? 500));
      const kind = q('kind');
      const sub = q('subtask');
      if (!kind && !sub) return send(res, 200, logs.query({ task: mm[1], limit }));
      // lọc theo loại / hạng mục (vd. kind=tool.call&subtask=S2 cho luồng hoạt động của một hạng mục) — đọc rộng hơn rồi lọc
      const rows = logs.query({ task: mm[1], limit: 4000 }).filter((r) => (!kind || r.kind === kind) && (!sub || r.subtaskId === sub));
      return send(res, 200, rows.slice(-limit));
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/timeline$/))) {
      const t = store.get(mm[1]);
      if (!t) throw new HttpError(404, 'Không có nhiệm vụ');
      // calls.jsonl có phản hồi thô (tới 200k ký tự/lượt): đọc theo dòng, chỉ giữ các trường thời gian, nhớ đệm theo kích thước
      // file (lần sau chỉ đọc phần ghi thêm). Nhật ký nhiệm vụ đọc đủ (không giới hạn 4 MB) để không rơi mất pha/tạm dừng đầu.
      const calls = scanJsonl(store.callsFile(t.id), (c) => ({
        ts: String(c.ts ?? ''),
        callId: c.callId as string | undefined,
        subtaskId: c.subtaskId as string | undefined,
        department: c.department as string | undefined,
        agentId: c.agentId as string | undefined,
        phase: c.phase as Phase | undefined,
        durationMs: Number(c.durationMs) || 0,
        error: c.error ? 'lỗi' : undefined,
      }), tlCalls);
      const events = scanJsonl(logs.fileFor('task', t.id), (e) => (TL_KINDS.has(e.kind as string) ? (e as unknown as LogEntry) : undefined), tlEvents);
      return send(res, 200, buildTimeline(t, calls, events));
    }
    if ((mm = m(/^\/api\/tasks\/([^/]+)\/diff$/))) {
      const t = store.get(mm[1]);
      if (!t) throw new HttpError(404, 'Không có nhiệm vụ');
      const src = locateDiff(t, repoDirFor(t.projectId ? store.project(t.projectId) : undefined, config.root));
      if (!src) throw new HttpError(404, 'Nhiệm vụ này không làm trên nhánh git riêng (hoặc nhánh đã bị xóa) — không có diff');
      const commit = q('commit');
      if (commit && !isSha(commit)) throw new HttpError(400, 'Mã commit không hợp lệ');
      const file = q('file');
      try {
        if (q('owners') === '1') {
          const sum = diffSummary(src, commit);
          const tools = logs
            .query({ task: t.id, limit: 4000 })
            .filter((r) => r.kind === 'tool.call' && r.subtaskId)
            .map((r) => ({ subtaskId: r.subtaskId, department: t.runs.length > 1 ? r.department : undefined, name: String((r.data as { name?: string } | undefined)?.name ?? ''), args: String((r.data as { args?: string } | undefined)?.args ?? '') }));
          return send(res, 200, { owners: ownersOf(src, t.id, sum.files.map((f) => f.path), tools) });
        }
        return send(res, 200, file !== undefined ? fileDiff(src, file, commit) : diffSummary(src, commit));
      } catch (e) {
        if (e instanceof DiffError) throw new HttpError(e.status, e.message);
        throw e;
      }
    }

    if (p === '/api/uploads' && req.method === 'POST') {
      const name = decodeURIComponent(String(req.headers['x-filename'] ?? '')).trim();
      if (!name) throw new HttpError(400, 'Thiếu tên tệp (header X-Filename)');
      const buf = await readRaw(req, MAX_UPLOAD_BYTES);
      try {
        const meta = await app.uploads.save(name, buf, String(req.headers['content-type'] ?? '') || undefined);
        logs.write({ level: 'info', kind: 'upload', msg: `Tải lên ${meta.name} (${meta.kind}, ${meta.size} byte, ${meta.chars} ký tự)`, data: { id: meta.id, kind: meta.kind, size: meta.size, chars: meta.chars, sha256: meta.sha256 } });
        return send(res, 201, meta);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
    if ((mm = m(/^\/api\/uploads\/([^/]+)$/)) && req.method === 'DELETE') {
      try {
        return send(res, app.uploads.remove(mm[1]) ? 200 : 404, { ok: true });
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
    if (p === '/api/alerts') return send(res, 200, orchestrator.alerts.slice(-100));
    if (p === '/api/kpi/resolve' && req.method === 'POST') {
      const b = await readBody(req);
      const agentId = String(b.agentId ?? '');
      const key = String(b.key ?? '');
      if (!registry.agents.has(agentId)) throw new HttpError(400, 'Agent không hợp lệ');
      if (!FINDING_LABELS[key]) throw new HttpError(400, 'Mục "việc cần sửa" không hợp lệ');
      const on = b.undo !== true;
      store.setFindingResolved(agentId, key, on, b.note ? String(b.note).trim().slice(0, 300) : undefined);
      const removed = clearFixedFeedback(app, [agentId]);
      logs.write({ level: 'info', kind: 'kpi.finding', msg: `${on ? 'Đánh dấu đã sửa' : 'Bỏ đánh dấu đã sửa'}: ${agentId} · ${FINDING_LABELS[key]}${removed.length ? ` — xóa ${removed.length} góp ý liên quan` : ''}`, agentId, data: { key, on, removedFeedback: removed.length } });
      return send(res, 200, { ok: true, removedFeedback: removed });
    }
    if (p === '/api/kpi') {
      const tasks = q('task')?.split(',').map((s) => s.trim()).filter(Boolean);
      const days = Number(q('days') ?? 0) || undefined;
      return send(res, 200, kpiReport(app, { tasks, days, department: q('dept') || undefined, project: q('project') || undefined, resolve: q('raw') !== '1', by: q('by') === 'model' ? 'model' : 'agent' }));
    }

    if (p === '/api/agents') return send(res, 200, snapshot(app).agents);
    if ((mm = m(/^\/api\/agents\/([^/]+)$/))) {
      const a = registry.agents.get(mm[1]);
      if (!a) throw new HttpError(404, 'Không có agent');
      return send(res, 200, {
        agent: a,
        state: orchestrator.agentStates.get(a.id),
        usage: usage.total({ agent: a.id }),
        byTask: usage.summary('task', { agent: a.id }).slice(0, 30),
        byPhase: usage.summary('phase', { agent: a.id }),
        logs: logs.query({ agent: a.id, limit: Number(q('limit') ?? 80) }),
      });
    }

    // ── Góp ý cho agent (đưa vào hồ sơ của agent ở các lượt sau) ──
    if ((mm = m(/^\/api\/agents\/([^/]+)\/feedback$/))) {
      const a = registry.agents.get(mm[1]);
      if (!a) throw new HttpError(404, 'Không có agent');
      if (req.method === 'GET') return send(res, 200, store.feedback(a.id).slice().reverse());
      if (req.method === 'POST') {
        const b = await readBody(req);
        const text = String(b.text ?? '').trim().slice(0, 1000);
        const rating = b.rating === 'up' || b.rating === 'down' ? b.rating : undefined;
        if (!text && !rating) throw new HttpError(400, 'Cần nội dung góp ý hoặc đánh giá 👍/👎');
        if (b.taskId && !store.get(String(b.taskId))) throw new HttpError(400, 'Nhiệm vụ không tồn tại');
        const finding = b.finding && FINDING_LABELS[String(b.finding)] ? String(b.finding) : undefined;
        if (finding) store.feedback(a.id).filter((x) => x.finding === finding).forEach((x) => store.removeFeedback(a.id, x.id)); // một góp ý cho mỗi mục
        const f = store.addFeedback(a.id, { text: text || (rating === 'up' ? 'Làm tốt, giữ cách làm này.' : 'Chưa đạt kỳ vọng — cẩn thận hơn ở lần sau.'), rating, taskId: b.taskId ? String(b.taskId) : undefined, finding });
        logs.write({ level: 'info', kind: 'agent.feedback', msg: `Góp ý cho ${a.name}${rating ? ` (${rating === 'up' ? '👍' : '👎'})` : ''} — ${f.text.length} ký tự`, agentId: a.id, department: a.department, taskId: f.taskId, data: { id: f.id } });
        return send(res, 201, f);
      }
    }
    if ((mm = m(/^\/api\/agents\/([^/]+)\/feedback\/([^/]+)$/))) {
      if (req.method === 'DELETE') return send(res, store.removeFeedback(mm[1], mm[2]) ? 200 : 404, { ok: true });
      if (req.method === 'POST') {
        const b = await readBody(req);
        const f = store.updateFeedback(mm[1], mm[2], { active: b.active === undefined ? undefined : !!b.active });
        if (!f) throw new HttpError(404, 'Không có góp ý');
        return send(res, 200, f);
      }
    }

    // ── Thư viện prompt ──
    if (p === '/api/prompts' && req.method === 'GET') return send(res, 200, store.prompts());
    if (p === '/api/prompts' && req.method === 'POST') {
      const b = await readBody(req);
      const title = String(b.title ?? '').trim().slice(0, 120);
      const body = String(b.body ?? '').trim().slice(0, 20000);
      if (!title || !body) throw new HttpError(400, 'Prompt cần tiêu đề và nội dung');
      if (b.mode && !MODES.includes(b.mode)) throw new HttpError(400, 'Chế độ không hợp lệ');
      if (b.agentId && !registry.agents.has(String(b.agentId))) throw new HttpError(400, 'Agent không tồn tại');
      const id = b.id && /^[\w-]{1,40}$/.test(String(b.id)) ? String(b.id) : `P${Date.now().toString(36)}`;
      const old = store.prompts().find((x) => x.id === id);
      const now = nowIso();
      const saved = store.savePrompt({
        id,
        title,
        body,
        tags: Array.isArray(b.tags) ? b.tags.map((t: unknown) => String(t).trim().slice(0, 30)).filter(Boolean).slice(0, 10) : old?.tags,
        mode: b.mode || undefined,
        department: b.department ? String(b.department) : undefined,
        projectId: b.projectId ? String(b.projectId) : undefined,
        agentId: b.agentId ? String(b.agentId) : undefined,
        uses: old?.uses ?? 0,
        createdAt: old?.createdAt ?? now,
        updatedAt: now,
      });
      return send(res, old ? 200 : 201, saved);
    }
    if ((mm = m(/^\/api\/prompts\/([^/]+)$/)) && req.method === 'DELETE') return send(res, store.removePrompt(mm[1]) ? 200 : 404, { ok: true });
    if ((mm = m(/^\/api\/prompts\/([^/]+)\/use$/)) && req.method === 'POST') {
      const pr = store.usePrompt(mm[1]);
      if (!pr) throw new HttpError(404, 'Không có prompt');
      return send(res, 200, pr);
    }

    // ── Hạn mức & token còn lại theo runtime/model ──
    if (p === '/api/quota') {
      const day = new Date();
      day.setHours(0, 0, 0, 0);
      return send(res, 200, { at: nowIso(), order: config.runtime.order, runtimes: runtimes.quota(), today: usage.total({ since: day.toISOString() }) });
    }

    // ── UI-7: ngân sách theo dự án / agent (ngưỡng mềm cảnh báo, trần cứng tạm dừng) ──
    if (p === '/api/budgets' && req.method === 'GET') return send(res, 200, { at: nowIso(), policies: app.budgets.statuses() });
    if (p === '/api/budgets' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.scope === 'project' && !store.project(String(b.target ?? ''))) throw new HttpError(400, `Không có dự án "${b.target}"`);
      if (b.scope === 'agent' && !registry.agents.has(String(b.target ?? ''))) throw new HttpError(400, `Không có agent "${b.target}"`);
      let pol;
      try {
        pol = app.budgets.upsert({ id: b.id ? String(b.id) : undefined, scope: b.scope, target: b.target, period: b.period, tokens: b.tokens, softPct: b.softPct, hard: b.hard });
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      logs.write({ level: 'info', kind: 'budget.policy.saved', msg: `Ngân sách ${pol.scope} ${pol.target}: ${pol.tokens} token/${pol.period}, mềm ${pol.softPct}%, ${pol.hard ? 'trần cứng' : 'chỉ cảnh báo'}`, projectId: pol.scope === 'project' ? pol.target : undefined, agentId: pol.scope === 'agent' ? pol.target : undefined });
      return send(res, 200, app.budgets.status(pol));
    }
    if ((mm = m(/^\/api\/budgets\/([^/]+)$/)) && req.method === 'DELETE') {
      const gone = app.budgets.remove(mm[1]);
      if (!gone) throw new HttpError(404, 'Không có chính sách ngân sách này');
      logs.write({ level: 'info', kind: 'budget.policy.deleted', msg: `Xóa ngân sách ${gone.scope} ${gone.target} (${gone.period})`, projectId: gone.scope === 'project' ? gone.target : undefined, agentId: gone.scope === 'agent' ? gone.target : undefined });
      return send(res, 200, { ok: true });
    }

    if (p === '/api/usage') {
      const by = (q('by') ?? 'agent') as UsageDim;
      if (!DIMS.includes(by)) throw new HttpError(400, 'Chiều thống kê không hợp lệ');
      const filter = { agent: q('agent'), department: q('department'), task: q('task'), project: q('project'), since: q('since') };
      return send(res, 200, { by, total: usage.total(filter), rows: usage.summary(by, filter) });
    }

    if (p === '/api/logs') {
      return send(res, 200, logs.query({ agent: q('agent'), department: q('department'), task: q('task'), level: q('level'), limit: Number(q('limit') ?? 200) }));
    }

    if (p === '/api/projects' && req.method === 'GET') return send(res, 200, store.projects());
    if (p === '/api/projects' && req.method === 'POST') {
      const b = await readBody(req);
      const id = String(b.id ?? '').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(id)) throw new HttpError(400, 'id dự án: chữ thường, số, gạch ngang (2–41 ký tự)');
      const cls = (b.classification ?? config.dataProtection.defaultClassification) as Classification;
      if (!CLASSES.includes(cls)) throw new HttpError(400, 'Phân loại dữ liệu không hợp lệ');
      const dept = String(b.department ?? 'auto');
      if (!['auto', 'joint', ...registry.departments.keys()].includes(dept)) throw new HttpError(400, 'Phòng ban không hợp lệ');
      if (b.runtime && !runtimes.get(String(b.runtime))) throw new HttpError(400, 'Runtime không tồn tại');
      if (b.toolAccess && !ACCESS.includes(b.toolAccess)) throw new HttpError(400, 'Quyền công cụ không hợp lệ');
      if (b.budgetMode && !BUDGET_MODES.includes(b.budgetMode)) throw new HttpError(400, 'Chế độ ngân sách không hợp lệ');
      if (b.baseRef && !isSafeRef(String(b.baseRef))) throw new HttpError(400, 'Nhánh xuất phát không hợp lệ');
      const cmdList = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 20) : undefined);
      const setupCommands = cmdList(b.setupCommands);
      const checkCommands = cmdList(b.checkCommands);
      const fastChecks = cmdList(b.fastChecks)?.slice(0, 5);
      for (const cmd of [...(setupCommands ?? []), ...(checkCommands ?? []), ...(fastChecks ?? [])]) {
        const why = deniedReason(cmd, [...config.tools.denyCommands, ...(Array.isArray(b.denyCommands) ? b.denyCommands.map(String) : (store.project(id)?.denyCommands ?? []))], false);
        if (why) throw new HttpError(400, `Lệnh "${cmd.slice(0, 80)}" bị chặn theo chính sách an toàn: ${why}`);
      }
      if (Array.isArray(b.denyCommands))
        for (const re of b.denyCommands) {
          try {
            new RegExp(String(re), 'i');
          } catch {
            throw new HttpError(400, `Mẫu lệnh cấm không hợp lệ: ${String(re).slice(0, 80)}`);
          }
        }
      if (b.workspace && path.isAbsolute(String(b.workspace)) && !fs.existsSync(String(b.workspace))) throw new HttpError(400, `Thư mục không tồn tại: ${b.workspace}`);
      const existing = store.project(id);
      const proj: ProjectDef = {
        id,
        name: String(b.name ?? id).slice(0, 120),
        description: b.description ? String(b.description).slice(0, 2000) : undefined,
        department: dept,
        workspace: b.workspace ? String(b.workspace) : undefined,
        classification: cls,
        runtime: b.runtime ? String(b.runtime) : undefined,
        agents: Array.isArray(b.agents) ? b.agents.map(String).filter((x: string) => registry.agents.has(x)) : undefined,
        budgetTokens: b.budgetTokens ? Number(b.budgetTokens) : undefined,
        budgetMode: b.budgetMode || undefined,
        toolAccess: b.toolAccess || undefined,
        isolation: b.isolation === 'none' || b.isolation === 'worktree' ? b.isolation : undefined,
        baseRef: b.baseRef !== undefined ? String(b.baseRef).trim() || undefined : existing?.baseRef,
        worktreeCopy: Array.isArray(b.worktreeCopy) ? b.worktreeCopy.map(String).filter((x: string) => /^[\w.-]+$/.test(x)) : existing?.worktreeCopy,
        denyCommands: Array.isArray(b.denyCommands) ? b.denyCommands.map(String).slice(0, 50) : existing?.denyCommands,
        setupCommands: setupCommands ?? existing?.setupCommands,
        checkCommands: checkCommands ?? existing?.checkCommands,
        fastChecks: Array.isArray(b.fastChecks) ? (fastChecks?.length ? fastChecks : undefined) : existing?.fastChecks,
        parallelWorktrees: typeof b.parallelWorktrees === 'boolean' ? b.parallelWorktrees : existing?.parallelWorktrees,
        planApproval: typeof b.planApproval === 'boolean' ? b.planApproval || undefined : existing?.planApproval,
        createdAt: existing?.createdAt ?? nowIso(),
      };
      store.saveProject(proj);
      logs.write({ level: 'info', kind: 'project.saved', msg: `Lưu dự án ${proj.id} (${proj.classification})`, projectId: proj.id });
      return send(res, 201, proj);
    }
    if ((mm = m(/^\/api\/projects\/([^/]+)$/)) && req.method === 'DELETE') {
      const gone = store.project(mm[1]);
      if (!gone || !store.removeProject(mm[1])) throw new HttpError(404, 'Không có dự án này');
      logs.write({ level: 'info', kind: 'project.deleted', msg: `Xóa dự án ${gone.id} (${gone.classification})`, projectId: gone.id });
      return send(res, 200, { ok: true });
    }

    if (p === '/api/runtimes') {
      const list = await runtimes.status(q('refresh') === '1');
      return send(res, 200, list.map((r) => ({ ...r, inOrder: config.runtime.order.includes(r.id), allowed: Object.fromEntries(CLASSES.map((c) => [c, runtimes.allowed(r.id, c)])) })));
    }

    // ── UX-4d: Kiểm toán, Sản phẩm, Kỹ năng & Kết nối, Việc định kỳ ──────────────────────────────
    if (p === '/api/audit/verify') {
      // kiểm chuỗi băm của nhật ký hệ thống (đọc luồng toàn tệp — chỉ chạy khi bấm, không chặn server)
      const file = logs.fileFor('system');
      return send(res, 200, { file: path.join('data', path.relative(config.dataDir, file)).replace(/\\/g, '/'), ...(await verifyChainStream(file)) });
    }
    if (p === '/api/audit') {
      const rows = scanJsonl(logs.fileFor('system'), (e) => auditOf(e) ?? undefined, auditCache);
      const cat = q('cat');
      const needle = (q('q') ?? '').trim().toLowerCase();
      const task = q('task');
      // trang tiếp theo theo số thứ tự dòng nhật ký (seq duy nhất, tăng dần) — nhiều sự kiện cùng mốc thời gian không bị rơi
      const beforeSeq = q('beforeSeq') ? Number(q('beforeSeq')) : undefined;
      const limit = Math.max(1, Math.min(2000, Number(q('limit')) || 300));
      const out: AuditRow[] = [];
      for (let i = rows.length - 1; i >= 0 && out.length < limit; i--) {
        const r = rows[i];
        if (cat && r.cat !== cat) continue;
        if (task && r.taskId !== task) continue;
        if (beforeSeq !== undefined && !(typeof r.seq === 'number' && r.seq < beforeSeq)) continue;
        if (needle && !`${r.label} ${r.msg} ${r.actor} ${r.taskId ?? ''} ${r.projectId ?? ''}`.toLowerCase().includes(needle)) continue;
        out.push(r);
      }
      const counts: Record<string, number> = {};
      for (const r of rows) counts[r.cat] = (counts[r.cat] ?? 0) + 1;
      return send(res, 200, { cats: AUDIT_CATS, counts, total: rows.length, rows: out });
    }
    if (p === '/api/artifacts') {
      return send(res, 200, listArtifacts(store, { kind: q('kind'), project: q('project'), agent: q('agent'), q: q('q'), limit: Number(q('limit')) || 300 }));
    }
    if (p === '/api/skills') {
      const agents = [...registry.agents.values()];
      const skills = new Map<string, string[]>();
      for (const a of agents) for (const k of a.skills) (skills.get(k) ?? skills.set(k, []).get(k)!).push(a.id);
      const tools = new Map<string, string[]>();
      for (const a of agents) for (const t of a.tools) (tools.get(t) ?? tools.set(t, []).get(t)!).push(a.id);
      const rts = await runtimes.status(false);
      return send(res, 200, {
        skills: [...skills].map(([name, ids]) => ({ name, agents: ids })).sort((a, b) => b.agents.length - a.agents.length || a.name.localeCompare(b.name)),
        tools: [...tools].map(([name, ids]) => ({ name, agents: ids })).sort((a, b) => b.agents.length - a.agents.length),
        access: { default: config.tools.defaultAccess, project: config.tools.projectAccess, web: config.tools.web !== false, deny: (config.tools.denyCommands ?? []).length },
        runtimes: rts.map((r) => ({ id: r.id, ok: r.ok, detail: r.detail, inOrder: config.runtime.order.includes(r.id), allowed: Object.fromEntries(CLASSES.map((c) => [c, runtimes.allowed(r.id, c)])) })),
        projects: store.projects().map((x) => ({ id: x.id, name: x.name, workspace: !!x.workspace, baseRef: x.baseRef ?? null, checks: (x.checkCommands ?? []).length, access: x.toolAccess ?? null })),
        herdr: { session: config.herdr.session, inside: app.herdr.insideHerdr() },
      });
    }
    if (p === '/api/routines' && req.method === 'GET') {
      return send(res, 200, app.routines.all().map((r) => ({ ...r, scheduleText: describeSchedule(r.schedule), lastTask: r.lastTaskId ? (({ id, seq, status, title }) => ({ id, seq, status, title }))(store.get(r.lastTaskId) ?? { id: r.lastTaskId, seq: undefined, status: 'unknown', title: '' }) : null })));
    }
    if (p === '/api/routines' && req.method === 'POST') {
      const b = await readBody(req);
      try {
        return send(res, 201, app.routines.upsert(b));
      } catch (e) {
        if (e instanceof RoutineError) throw new HttpError(400, e.message);
        throw e;
      }
    }
    if ((mm = m(/^\/api\/routines\/([^/]+)\/run$/)) && req.method === 'POST') {
      if (!app.routines.get(mm[1])) throw new HttpError(404, 'Không có việc định kỳ này');
      try {
        return send(res, 201, app.routines.run(mm[1], { manual: true }));
      } catch (e) {
        if (e instanceof RoutineError) throw new HttpError(409, e.message);
        throw new HttpError(400, (e as Error).message);
      }
    }
    if ((mm = m(/^\/api\/routines\/([^/]+)$/))) {
      if (req.method === 'DELETE') {
        if (!app.routines.remove(mm[1])) throw new HttpError(404, 'Không có việc định kỳ này');
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        try {
          return send(res, 200, app.routines.upsert(b, mm[1]));
        } catch (e) {
          if (e instanceof RoutineError) throw new HttpError(e.message.startsWith('Không có') ? 404 : 400, e.message);
          throw e;
        }
      }
    }

    // ── 🧠 Bộ đệm: chỉ dẫn thường trực theo phòng (bản mặc định trong repo, bản sửa trên máy trong data/buffers) ──
    const localBuffers = registry.localBuffersDir ?? path.join(config.dataDir, 'buffers');
    const bufferSaved = (id: string, kind: string, msg: string) => {
      registry.reload();
      const b = registry.buffers.get(id);
      logs.write({ level: 'info', kind, msg, data: { id, chars: b?.body.length ?? 0, checks: b?.checks.length ?? 0 } });
      return b;
    };
    // vòng học: đề xuất từ lỗi lặp lại — giám đốc duyệt rồi mã mới áp vào bộ đệm trên máy
    if (p === '/api/learning' && req.method === 'GET') return send(res, 200, loadQueue(config.dataDir));
    if (p === '/api/learning/scan' && req.method === 'POST') {
      const r = runScan({ dataDir: config.dataDir, tasks: store.list(), buffers: [...registry.buffers.values()], logs }, { days: config.learning?.days, minTasks: config.learning?.minTasks, by: 'giao diện' });
      return send(res, 200, { ...r.queue, opened: r.opened.map((x) => x.id) });
    }
    if ((mm = m(/^\/api\/learning\/(L-[0-9a-f]{8})\/(apply|reject)$/)) && req.method === 'POST') {
      const q = loadQueue(config.dataDir);
      const prop = q.proposals.find((x) => x.id === mm![1]);
      if (!prop) throw new HttpError(404, 'Không có đề xuất');
      if (prop.status !== 'open') throw new HttpError(409, `Đề xuất đang ở trạng thái ${prop.status}`);
      if (mm[2] === 'apply') {
        const buf = registry.buffers.get(prop.buffer);
        if (!buf) throw new HttpError(404, `Không có bộ đệm ${prop.buffer}`);
        try {
          applyProposal(prop, buf, localBuffers, registry.departments.keys(), 'giám đốc (giao diện)');
        } catch (e) {
          throw new HttpError(400, (e as Error).message);
        }
        saveQueue(config.dataDir, q);
        bufferSaved(buf.id, 'learn.apply', `Áp đề xuất ${prop.id} (${prop.type}) vào bộ đệm ${buf.id}`);
      } else {
        const b = await readBody(req);
        rejectProposal(prop, 'giám đốc (giao diện)', b.reason ? String(b.reason) : undefined);
        saveQueue(config.dataDir, q);
        logs.write({ level: 'info', kind: 'learn.reject', msg: `Từ chối đề xuất ${prop.id}`, data: { id: prop.id, kind: prop.kind } });
      }
      return send(res, 200, prop);
    }
    if (p === '/api/buffers' && req.method === 'GET') {
      return send(res, 200, {
        buffers: [...registry.buffers.values()].map((b) => ({ ...bufferMeta(b), text: fs.readFileSync(b.file, 'utf8') })),
        phases: SECTIONS_BY_PHASE,
        limits: BUFFER_MAX_CHARS,
        warnings: registry.warnings,
        errors: registry.errors.filter((e) => /bộ đệm|buffers/i.test(e)),
      });
    }
    if (p === '/api/buffers/preview' && req.method === 'GET') {
      const phase = (q('phase') ?? 'plan') as Phase;
      if (!SECTIONS_BY_PHASE[phase]) throw new HttpError(400, 'Pha không hợp lệ');
      const dept = q('dept') || undefined;
      if (dept && !registry.departments.has(dept)) throw new HttpError(400, 'Phòng ban không tồn tại');
      const block = bufferBlock(registry.buffersFor(dept), phase);
      return send(res, 200, { phase, dept, chars: block.length, limit: BUFFER_MAX_CHARS[phase], text: block });
    }
    if ((mm = m(/^\/api\/buffers\/([a-z0-9-]{1,41})$/)) && (req.method === 'POST' || req.method === 'PUT')) {
      const id = mm[1];
      const b = await readBody(req);
      try {
        saveLocalBuffer(localBuffers, id, String(b.text ?? ''), registry.departments.keys());
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      const saved = bufferSaved(id, 'buffer.update', `Lưu bộ đệm ${id}`);
      return send(res, 200, saved ? bufferMeta(saved) : { id });
    }
    if ((mm = m(/^\/api\/buffers\/([a-z0-9-]{1,41})\/lessons$/)) && req.method === 'POST') {
      const cur = registry.buffers.get(mm[1]);
      if (!cur) throw new HttpError(404, 'Không có bộ đệm');
      const b = await readBody(req);
      const lesson = String(b.text ?? '').replace(/\s+/g, ' ').trim();
      if (!lesson) throw new HttpError(400, 'Cần nội dung bài học');
      if (lesson.length > 500) throw new HttpError(400, 'Bài học tối đa 500 ký tự — viết gọn, một ý một dòng');
      try {
        saveLocalBuffer(localBuffers, cur.id, appendLesson(fs.readFileSync(cur.file, 'utf8'), lesson), registry.departments.keys());
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      const saved = bufferSaved(cur.id, 'buffer.lesson', `Thêm bài học vào bộ đệm ${cur.id} (${lesson.length} ký tự)`);
      return send(res, 201, saved ? bufferMeta(saved) : { id: cur.id });
    }
    if ((mm = m(/^\/api\/buffers\/([a-z0-9-]{1,41})\/local$/)) && req.method === 'DELETE') {
      const cur = registry.buffers.get(mm[1]);
      if (!cur || cur.source !== 'local') throw new HttpError(404, 'Bộ đệm không có bản sửa trên máy');
      if (!cur.repoFile) throw new HttpError(400, 'Bộ đệm này chỉ có trên máy (không có bản mặc định) — xóa tệp trong data/buffers nếu muốn bỏ');
      removeLocalBuffer(localBuffers, cur.id);
      bufferSaved(cur.id, 'buffer.reset', `Khôi phục bộ đệm ${cur.id} về bản mặc định`);
      return send(res, 200, { ok: true });
    }

    if (p === '/api/reload' && req.method === 'POST') {
      registry.reload();
      return send(res, 200, { agents: registry.agents.size, departments: registry.departments.size, errors: registry.errors });
    }

    throw new HttpError(404, 'API không tồn tại');
  };

  return http.createServer((req, res) => {
    handler(req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) logs.write({ level: 'error', kind: 'http', msg: `${req.method} ${req.url}: ${(e as Error).message}` });
      if (!res.headersSent) send(res, status, { error: (e as Error).message });
      else res.end();
    });
  });
}

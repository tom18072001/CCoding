#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createApp } from './app.js';
import { loadConfig, type Config } from './config.js';
import { Herdr, type LogGroup } from './herdr.js';
import { LogStore, verifyChain } from './logger.js';
import { Registry } from './registry.js';
import { appendLesson, bufferBlock, enforcementTable, lintDiff, lintOutput, routeSignals, saveLocalBuffer, SECTIONS_BY_PHASE } from './buffers.js';
import { probeTools, serverLaunch, serverProblem, serverToolNames } from './mcp/grant.js';
import { serveStdio, toolsHash } from './mcp/stdio.js';
import { ccodingTools } from './mcp/ccoding.js';
import { applyProposal, loadQueue, rejectProposal, runScan, saveQueue, startGardener, type Proposal } from './learn.js';
import { addedLines } from './git.js';
import { RuntimeManager } from './runtimes/index.js';
import { toRuntimeError } from './runtimes/errors.js';
import { createServer } from './server.js';
import { Store } from './store.js';
import { UsageLedger, type UsageDim, type UsageRow } from './usage.js';
import { kpiReport, type CallRow } from './kpi.js';
import { baselineMarkdown, computeBaseline, saveBaseline } from './baseline.js';
import { createBench, loadState, parseSpec, reportMarkdown, runBench, runInput, schedule, summarize, writeReport, type BenchClient, type BenchEvent } from './bench.js';
import { levelFilter, logFiles, pickLatestTask, recentTasks } from './logview.js';
import { c, fmtDuration, fmtNum, fmtUsd, hexColor, table } from './util/format.js';
import { readJsonFile, readJsonl, writeJsonAtomic } from './util/fsx.js';
import { totalTokens, type ChatMessage, type LogEntry, type Phase, type RunRequest, type RunResult, type Task, type TaskMode } from './types.js';

const HELP = `
${c.bold('CCoding Office')} — văn phòng AI đa tác tử (điều phối sub-agent, log theo vị trí, đếm token, chạy nền bằng herdr)

${c.bold('Sử dụng:')} ccoding <lệnh> [tùy chọn]

${c.bold('Server & giao diện')}
  serve [--port 7420] [--runtime <id>]     Chạy bộ điều phối + giao diện web (http://127.0.0.1:7420)
  herdr up                                  Dựng workspace "CCoding Office" trong herdr và chạy server nền
  herdr logs [--rebuild|--close]            Các space log trên cột space của herdr (hệ thống, nhiệm vụ, phòng ban, agent)
  herdr status | herdr down                 Xem / gỡ bố cục herdr

${c.bold('Giao việc')}
  task "<yêu cầu>" [tùy chọn]               Giao nhiệm vụ (qua server nếu đang chạy, nếu không thì chạy trực tiếp)
      --mode auto|department|project|joint  Chế độ (mặc định: auto — tự định tuyến)
      --dept dev|research                    Phòng ban (khi --mode department)
      --project <id>                         Gắn vào dự án (chế độ project)
      --title "<tiêu đề>"   --rounds 0-3   --parallel 1-8   --no-review
      --runtime <id>        --budget <token>   --budget-mode pause|complete   --wait
  cancel <mã>                                Hủy nhiệm vụ đang chạy (mã CC-12 hoặc id đầy đủ T-…)
  pause <mã>                                 Tạm dừng (giữ tiến độ)
  resume <mã> [--add <token>] [--budget-mode pause|complete] [--from review|synthesize|accept] [--rerun S1,S2|all]
                                             Tiếp tục từ checkpoint / làm lại từ review / nghiệm thu lại / chạy lại hạng mục
  split <mã> [--only S1,S2] [--budget <token>] [--budget-mode pause|complete]
                                             Tách hạng mục chưa xong thành nhiệm vụ riêng (mỗi nhiệm vụ một gói việc)
  status [--watch]                           Danh sách nhiệm vụ & trạng thái agent
  show <mã>                                  Chi tiết một nhiệm vụ (hạng mục, review, CTO nghiệm thu)

${c.bold('Log & token')}
  logs [-f] [--agent id] [--dept id] [--task id|latest] [--level warn+] [-n 50]   Xem / theo dõi log
  logs ls                                   Danh sách tệp log (hệ thống, phòng ban, agent, nhiệm vụ gần nhất)
  logs verify                               Kiểm tra chuỗi băm (log có bị sửa không)
  usage [--by agent|department|task|project|model|runtime|day|phase] [--task id] [--dept id] [--watch] [--json]
  kpi [--task id,id] [--days 7] [--dept id] [--project id] [--by agent|model] [--json]   KPI v2 từng sub-agent (chất lượng, kết quả thật, trung thực, hiệu quả, tin cậy, tuân thủ) + việc cần sửa; --by model tách theo agent × model
  baseline [--days 30] [--project id] [--bench] [--save] [--json]   Số đo nền của harness từ lịch sử (không gọi model): việc xong có kết quả máy đạt, tự khai, hồi quy, CTO, review không chạy lệnh, token theo pha, thực thi trên runtime không công cụ, cổng quyết định; --save ghi data/analysis/
  mcp [list | pin <id> | serve]      MCP theo vai: máy chủ được phép, ai được cấp, trạng thái; pin = in mã băm công cụ để ghim; serve = CCoding làm máy chủ MCP chỉ đọc cho Claude Code (docs/MCP.md)
  learn [scan | ls | apply <mã> | reject <mã>]   Lỗi lặp lại → đề xuất bài học/kiểm tra máy cho bộ đệm; Tom duyệt rồi mới áp (docs/BUFFERS.md)

${c.bold('Benchtest (đo trước khi đổi mặc định)')}
  bench run <spec.json> [--dry-run]         Chạy cùng đề bài với từng biến thể tùy chọn, xen kẽ, lặp; chỉ chạy khi máy rảnh
  bench resume <thư mục|id>                 Chạy tiếp benchtest đã dừng
  bench report <thư mục|id> [--json]        Báo cáo so sánh (thời gian, token quy đổi, công cụ, chất lượng)
  bench ls                                  Danh sách benchtest (data/bench)

${c.bold('Bộ đệm (chỉ dẫn thường trực theo phòng — docs/BUFFERS.md)')}
  buffer [ls]                                Danh sách bộ đệm, phòng áp dụng, số kiểm tra máy, bản mặc định hay bản sửa trên máy
  buffer show <phòng> [--phase plan]         Phần bộ đệm agent của phòng nhận ở một pha (route|plan|discuss|finalize|execute|revise|review|synthesize|accept)
  buffer check                               Kiểm tra cú pháp mọi bộ đệm và mẫu fixture của từng kiểm tra (mã thoát 1 khi lỗi)
  buffer table                               Bảng luật ↔ cơ chế: chỉ dẫn bắt buộc nào có kiểm tra máy (báo cáo/diff), mức, fixture, ngoại lệ
  buffer lesson <id> "<bài học>"             Thêm một dòng bài học (có ngày) — lưu vào data/buffers/<id>.md
  buffer lint <tệp> --dept <phòng> [--title "<hạng mục>"] [--runner] [--diff <worktree> --base <ref>]   Chạy thử kiểm tra máy của bộ đệm trên một tệp báo cáo và/hoặc diff của worktree

${c.bold('Nhân sự & dự án')}
  agents [--dept id]                         Danh sách agent theo phòng ban
  projects                                   Danh sách dự án
  project add <id> --name "<tên>" [--dept auto|dev|research|joint] [--class internal] [--path <dir>] [--runtime <id>]
  project rm <id>
  doctor                                     Kiểm tra môi trường (node, runtime, herdr…)
`;

const config = loadConfig();
const base = `http://127.0.0.1:${config.server.port}`;

async function api<T = any>(p: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(init.headers as Record<string, string>) };
  if (config.server.token) headers.authorization = `Bearer ${config.server.token}`;
  const res = await fetch(base + p, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(15000) });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* text */
  }
  if (!res.ok) throw new Error(body?.error ?? `${res.status} ${text.slice(0, 200)}`);
  return body as T;
}

async function serverUp(): Promise<boolean> {
  try {
    await api('/api/health', { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

function localTime(iso: string, withDate = false): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  const t = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  return withDate ? `${p(d.getDate())}/${p(d.getMonth() + 1)} ${t}` : t;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function statusColor(s: string): string {
  const map: Record<string, (x: string) => string> = { done: c.green, running: c.cyan, queued: c.yellow, paused: c.magenta, failed: c.red, cancelled: c.gray, working: c.cyan, thinking: c.blue, discussing: c.magenta, reviewing: c.yellow, error: c.red, idle: c.gray };
  return (map[s] ?? ((x: string) => x))(s);
}

function printMessage(m: ChatMessage, names: Map<string, string>): void {
  const who = m.from === 'system' ? 'hệ thống' : m.from === 'director' ? 'Giám đốc' : `${names.get(m.from) ?? m.from} (@${m.from})`;
  const tag = ({ plan: '📋', discussion: '💬', decision: '✅', handoff: '📦', review: '🔍', final: '🏁', system: 'ℹ️ ', note: '🗒' } as Record<string, string>)[m.kind] ?? '•';
  console.log(`${c.gray(localTime(m.ts))} ${tag} ${c.bold(who)} ${c.gray(`[${m.department}]`)}\n   ${m.text.split('\n').join('\n   ')}`);
}

/** Mã ngắn "CC-12" (UX-4a); nhiệm vụ chưa có số thì dùng id đầy đủ. */
function taskCode(t: Pick<Task, 'id' | 'seq'>): string {
  return t.seq ? `${config.taskPrefix}-${t.seq}` : t.id;
}

function taskRow(t: Task): string[] {
  return [taskCode(t), statusColor(t.status), t.phase ?? '', t.mode, t.departments.join('→') || t.department || '', fmtNum(totalTokens(t.usage)), t.title.slice(0, 50)];
}

// ── Lệnh ────────────────────────────────────────────────────────────────────

async function cmdServe(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { port: { type: 'string' }, host: { type: 'string' }, runtime: { type: 'string' } }, allowPositionals: true });
  const overrides: Partial<Config> = {};
  if (values.port) overrides.server = { ...config.server, port: Number(values.port) };
  if (values.host) overrides.server = { ...(overrides.server ?? config.server), host: values.host };
  if (values.runtime) overrides.runtime = { ...config.runtime, default: values.runtime };
  const app = createApp(overrides);
  const srv = createServer(app);
  const { host, port } = app.config.server;
  srv.listen(port, host, () => {
    console.log(`\n${c.bold('🏢 CCoding Office')} đang chạy tại ${c.cyan(`http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`)}`);
    console.log(`   runner: ${app.orchestrator.runner}${app.herdr.insideHerdr() ? ' (trong herdr)' : ''} · agent: ${app.registry.agents.size} · phòng ban: ${app.registry.departments.size} · dữ liệu: ${app.config.dataDir}`);
    for (const e of app.registry.errors) console.log(c.yellow(`   ⚠ ${e}`));
    app.logs.write({ level: 'info', kind: 'server.start', msg: `Server khởi động tại ${host}:${port} (runner ${app.orchestrator.runner})` });
    // việc định kỳ: chỉ tiến trình server lập lịch (CLI đọc dữ liệu không giao việc)
    app.routines.start();
    // vòng học: quét lỗi lặp lại định kỳ → đề xuất chờ duyệt (không gọi model, không tự áp)
    startGardener({ dataDir: app.config.dataDir, tasks: () => app.store.list(), buffers: () => [...app.registry.buffers.values()], logs: app.logs }, app.config.learning ?? {});
    if (app.routines.all().length) console.log(`   việc định kỳ: ${app.routines.all().filter((r) => r.enabled).length}/${app.routines.all().length} đang bật`);
    void app.runtimes.status().then((list) => {
      for (const r of list) console.log(`   ${r.ok ? c.green('●') : c.gray('○')} ${r.id.padEnd(14)} ${c.gray(r.detail)}`);
      console.log(`   runtime mặc định: ${app.config.runtime.default}\n`);
    });
  });
  srv.on('error', (e: NodeJS.ErrnoException) => {
    console.error(c.red(e.code === 'EADDRINUSE' ? `Cổng ${port} đang bận — có thể server đã chạy rồi (ccoding status).` : e.message));
    process.exit(1);
  });
  const stop = () => {
    app.routines.stop();
    app.store.flush();
    app.logs.write({ level: 'info', kind: 'server.stop', msg: 'Server dừng' });
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function cmdTask(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      mode: { type: 'string' },
      dept: { type: 'string' },
      project: { type: 'string' },
      title: { type: 'string' },
      rounds: { type: 'string' },
      parallel: { type: 'string' },
      'no-review': { type: 'boolean' },
      runtime: { type: 'string' },
      budget: { type: 'string' },
      'budget-mode': { type: 'string' },
      wait: { type: 'boolean', short: 'w' },
      local: { type: 'boolean' },
    },
  });
  const brief = positionals.join(' ').trim();
  if (!brief) throw new Error('Thiếu nội dung nhiệm vụ. Ví dụ: ccoding task "Thiết kế pipeline Logstash cho log IIS" --dept dev');
  const input = {
    brief,
    title: values.title,
    mode: (values.mode as TaskMode | undefined) ?? (values.project ? 'project' : values.dept ? 'department' : 'auto'),
    department: values.dept,
    projectId: values.project,
    options: {
      ...(values.rounds !== undefined ? { discussionRounds: Number(values.rounds) } : {}),
      ...(values.parallel !== undefined ? { maxParallel: Number(values.parallel) } : {}),
      ...(values['no-review'] ? { review: false } : {}),
      ...(values.runtime ? { runtime: values.runtime } : {}),
      ...(values.budget ? { budgetTokens: Number(values.budget) } : {}),
      ...(values['budget-mode'] ? { budgetMode: values['budget-mode'] as 'pause' | 'complete' } : {}),
    },
  };

  if (!values.local && (await serverUp())) {
    const t = await api<Task>('/api/tasks', { method: 'POST', body: JSON.stringify(input) });
    console.log(`${c.green('✓')} Đã giao ${c.bold(taskCode(t))} — theo dõi tại ${c.cyan(`${base}/#/task/${taskCode(t)}`)}`);
    if (!values.wait) return;
    const state = await api('/api/state');
    const names = new Map<string, string>(state.agents.map((a: { id: string; name: string }) => [a.id, a.name]));
    let seen = 0;
    for (;;) {
      const d = await api<{ task: Task; transcript: ChatMessage[] }>(`/api/tasks/${t.id}`);
      for (const m of d.transcript.slice(seen)) printMessage(m, names);
      seen = d.transcript.length;
      if (['done', 'failed', 'cancelled', 'paused'].includes(d.task.status)) return finishTask(d.task, path.join(config.dataDir, 'runs', t.id));
      await sleep(1500);
    }
  }

  // Chế độ độc lập: chạy ngay trong tiến trình này
  const app = createApp();
  const names = new Map([...app.registry.agents.values()].map((a) => [a.id, a.name]));
  app.bus.subscribe((ev) => {
    if (ev.type === 'message') printMessage(ev.message, names);
    if (ev.type === 'log' && ev.entry.kind === 'phase') console.log(c.gray(`── ${ev.entry.msg}`));
    if (ev.type === 'log' && ev.entry.kind === 'runtime.fallback') console.log(c.yellow(`⚠ ${ev.entry.msg}`));
  });
  console.log(c.gray('(server chưa chạy — thực thi trực tiếp trong terminal này)'));
  const t = app.orchestrator.submit(input);
  console.log(`${c.green('✓')} ${c.bold(taskCode(t))}: ${t.title}`);
  const done = await app.orchestrator.waitFor(t.id);
  app.store.flush();
  finishTask(done, app.store.runDir(t.id));
}

function finishTask(t: Task, runDir: string): void {
  console.log(`\n${c.bold('Kết thúc')} ${taskCode(t)}: ${statusColor(t.status)}${t.error ? c.red(` — ${t.error}`) : ''}${t.pause ? c.yellow(` — ${t.pause.detail} (tiếp tục: ccoding resume ${taskCode(t)})`) : ''}`);
  console.log(`Token: in ${fmtNum(t.usage.input)} · out ${fmtNum(t.usage.output)} · cache ${fmtNum(t.usage.cacheRead)} · ${t.usage.calls} lượt${t.usage.costUsd ? ` · ${fmtUsd(t.usage.costUsd)}` : ''}`);
  if (t.finalPath) console.log(`Báo cáo: ${c.cyan(path.join(runDir, t.finalPath))}`);
  if (t.status !== 'done') process.exitCode = 1;
}

async function cmdStatus(args: string[] = []): Promise<void> {
  if (args.includes('--watch') || args.includes('-w')) {
    for (;;) {
      const lines: string[] = [];
      const orig = console.log;
      console.log = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
      try {
        await cmdStatus([]);
      } catch (e) {
        lines.push(c.red(`✗ ${(e as Error).message}`));
      } finally {
        console.log = orig;
      }
      process.stdout.write('\x1b[2J\x1b[H');
      console.log(`${c.gray(new Date().toLocaleString('vi-VN'))}\n${lines.join('\n')}`);
      await sleep(3000);
    }
  }
  if (await serverUp()) {
    const s = await api('/api/state');
    console.log(c.bold(`Nhiệm vụ (runner: ${s.runner})`));
    console.log(table(['Mã', 'Trạng thái', 'Pha', 'Chế độ', 'Phòng', 'Token', 'Tiêu đề'], s.tasks.slice(0, 15).map(taskRow), ['l', 'l', 'l', 'l', 'l', 'r']));
    console.log(`\n${c.bold('Nhân sự')}`);
    const rows = s.agents.map((a: any) => [
      hexColor(a.look.shirt, '■') + ' ' + a.name,
      a.id,
      a.department,
      statusColor(a.state?.status ?? 'idle'),
      (a.state?.activity ?? '').slice(0, 40),
      fmtNum(a.usage ? a.usage.input : 0),
      fmtNum(a.usage ? a.usage.output : 0),
    ]);
    console.log(table(['Vị trí', 'ID', 'Phòng', 'Trạng thái', 'Đang làm', 'In', 'Out'], rows, ['l', 'l', 'l', 'l', 'l', 'r', 'r']));
    return;
  }
  const logs = new LogStore(config.dataDir, { redactSecrets: true, redactPii: true, hashChain: true });
  const store = new Store(config.dataDir, logs);
  console.log(c.gray('(server không chạy — đọc từ đĩa)'));
  console.log(table(['Mã', 'Trạng thái', 'Pha', 'Chế độ', 'Phòng', 'Token', 'Tiêu đề'], store.list().slice(0, 15).map(taskRow), ['l', 'l', 'l', 'l', 'l', 'r']));
}

/** Đọc nhiệm vụ từ đĩa theo id đầy đủ hoặc mã ngắn (CC-12). */
function findTaskOnDisk(ref: string): Task | null {
  const runs = path.join(config.dataDir, 'runs');
  if (/^[\w.-]+$/.test(ref)) {
    const t = readJsonFile<Task | null>(path.join(runs, ref, 'task.json'), null);
    if (t) return t;
  }
  const m = /^[A-Za-z][A-Za-z0-9]{0,7}-(\d{1,9})$/.exec(ref.trim());
  if (!m || !fs.existsSync(runs)) return null;
  const n = Number(m[1]);
  for (const d of fs.readdirSync(runs, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const t = readJsonFile<Task | null>(path.join(runs, d.name, 'task.json'), null);
    if (t?.seq === n) return t;
  }
  return null;
}

async function cmdShow(args: string[]): Promise<void> {
  const ref = args[0];
  if (!ref) throw new Error('Cần mã nhiệm vụ (CC-12) hoặc taskId');
  const t = findTaskOnDisk(ref);
  if (!t) throw new Error(`Không có nhiệm vụ ${ref}`);
  const runDir = path.join(config.dataDir, 'runs', t.id);
  console.log(`${c.bold(taskCode(t))}${t.seq ? c.gray(` (${t.id})`) : ''} — ${t.title}\n${statusColor(t.status)} · ${t.mode} · ${t.departments.join(' → ')} · dữ liệu: ${t.classification}`);
  if (t.routing) console.log(c.gray(`Định tuyến: ${t.routing.reason} (bởi ${t.routing.by})`));
  for (const r of t.runs) {
    console.log(`\n${c.bold(r.department)} — ${statusColor(r.status)} · ${fmtNum(totalTokens(r.usage))} token`);
    console.log(
      table(
        ['Mã', 'Hạng mục', 'Phụ trách', 'Trạng thái', 'In', 'Out', 'File'],
        r.subtasks.map((s) => [s.id, s.title.slice(0, 40), s.assignee, statusColor(s.status), fmtNum(s.usage.input), fmtNum(s.usage.output), s.output ?? '']),
        ['l', 'l', 'l', 'l', 'r', 'r'],
      ),
    );
    if (r.review) console.log(`Review: ${r.review.approved ? c.green('duyệt') : c.yellow('cần sửa')} — ${r.review.summary}`);
  }
  if (t.acceptance) console.log(`\nCTO nghiệm thu: ${t.acceptance.accepted ? c.green('đạt') : c.yellow(t.acceptance.error ? `chưa nghiệm thu được — ${t.acceptance.error}` : 'chưa đạt')}${t.acceptance.criteria?.length ? ` · ${t.acceptance.criteria.filter((x) => x.result === 'pass').length}/${t.acceptance.criteria.length} tiêu chí` : ''}`);
  if (t.finalPath) console.log(`\nBáo cáo: ${c.cyan(path.join(runDir, t.finalPath))}`);
}

/** `scope`: 'full' = phòng/agent; 'agent' = chỉ agent (log một phòng); 'none' = bỏ cột (log một agent — pane hẹp). */
function fmtLog(e: LogEntry, scope: 'full' | 'agent' | 'none' = 'full'): string {
  const lv = { info: c.blue('INF'), warn: c.yellow('WRN'), error: c.red('ERR'), debug: c.gray('DBG') }[e.level] ?? e.level;
  const who = scope === 'full' ? [e.department, e.agentId].filter(Boolean).join('/').padEnd(24).slice(0, 24) : scope === 'agent' ? (e.agentId ?? '').padEnd(16).slice(0, 16) : '';
  return `${c.gray(localTime(e.ts, true))} ${lv} ${who ? `${c.cyan(who)} ` : ''}${e.msg}${e.taskId ? c.gray(` ${e.taskId}`) : ''}`;
}

function fmtBytes(n: number): string {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
}

/** `ccoding logs ls` — các "thư mục" log: hệ thống, phòng ban, agent, nhiệm vụ gần nhất. */
function cmdLogLs(): void {
  const scopeName = { system: 'Hệ thống', department: 'Phòng ban', agent: 'Agent', task: 'Nhiệm vụ' } as const;
  const opt = { system: '', department: '--dept ', agent: '--agent ', task: '--task ' } as const;
  const titles = new Map(recentTasks(config.dataDir, 15).map((t) => [t.id, `${t.title.slice(0, 36)} · ${t.status}`]));
  console.log(`${c.bold('🗂  Log của văn phòng')} ${c.gray(`(${path.join(config.dataDir, 'logs')} · ${path.join(config.dataDir, 'runs')})`)}`);
  let last = '';
  for (const f of logFiles(config.dataDir)) {
    if (f.scope !== last) console.log(`\n${c.bold(scopeName[f.scope])}`);
    last = f.scope;
    const cmd = `ccoding logs -f ${f.scope === 'system' ? '' : opt[f.scope] + f.id}`.trim();
    const extra = f.scope === 'task' ? c.gray(` ${titles.get(f.id) ?? ''}`) : '';
    console.log(`  ${c.cyan(f.id.padEnd(28))} ${fmtBytes(f.bytes).padStart(8)}  ${c.gray(localTime(new Date(f.modifiedAt).toISOString(), true))}  ${c.dim(cmd)}${extra}`);
  }
  console.log(c.gray('\nLọc mức: --level warn+ (warn và error) · nhiệm vụ đang chạy: --task latest'));
}

async function cmdLogs(args: string[]): Promise<void> {
  if (args[0] === 'verify') return cmdVerify();
  if (args[0] === 'ls' || args[0] === 'list') return cmdLogLs();
  const { values } = parseArgs({
    args,
    options: { follow: { type: 'boolean', short: 'f' }, agent: { type: 'string' }, dept: { type: 'string' }, task: { type: 'string' }, n: { type: 'string', short: 'n' }, level: { type: 'string' } },
  });
  const logs = new LogStore(config.dataDir, { redactSecrets: true, redactPii: true, hashChain: true });
  const keep = levelFilter(values.level);
  const scope = values.agent ? 'none' : values.dept ? 'agent' : 'full';
  const show = (e: LogEntry) => console.log(fmtLog(e, scope));
  const n = Number(values.n ?? 40);
  const latest = values.task === 'latest';
  let cur = latest ? pickLatestTask(config.dataDir) : undefined;
  const fileOf = () =>
    values.task
      ? logs.fileFor('task', latest ? (cur?.id ?? '_chua-co') : values.task)
      : values.agent
        ? logs.fileFor('agent', values.agent)
        : values.dept
          ? logs.fileFor('department', values.dept)
          : logs.fileFor('system');
  let file = fileOf();
  const header = () => {
    if (latest) {
      if (!cur) console.log(c.bold('📜 Nhiệm vụ mới nhất') + c.gray(' — chưa có nhiệm vụ, đang chờ…'));
      else console.log(`${c.bold(`📜 ${cur.id}`)} ${cur.title} ${c.gray(`(${cur.status}) — ${file}`)}`);
      return;
    }
    const label = values.task ?? values.agent ?? values.dept ?? 'toàn hệ thống';
    console.log(c.bold(`📜 Log ${label}`) + c.gray(` — ${file}${values.level ? ` · mức ${values.level}` : ''}`));
  };
  const backlog = () => {
    // có lọc mức → đọc rộng hơn rồi lấy n dòng cuối khớp
    const rows = readJsonl<LogEntry>(file, values.level ? n * 20 : n).filter(keep);
    for (const e of rows.slice(-n)) show(e);
  };
  header();
  backlog();
  if (!values.follow) return;
  let size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  let rest = '';
  for (let tick = 1; ; tick++) {
    await sleep(700);
    if (latest && tick % 4 === 0) {
      const next = pickLatestTask(config.dataDir, cur?.id);
      if (next && next.id !== cur?.id) {
        cur = next;
        file = fileOf();
        console.log(c.gray(`\n${'─'.repeat(20)} chuyển sang nhiệm vụ mới ${'─'.repeat(20)}`));
        header();
        backlog();
        size = fs.existsSync(file) ? fs.statSync(file).size : 0;
        rest = '';
        continue;
      }
    }
    if (!fs.existsSync(file)) continue;
    const st = fs.statSync(file);
    if (st.size < size) size = 0;
    if (st.size === size) continue;
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(st.size - size);
    fs.readSync(fd, buf, 0, buf.length, size);
    fs.closeSync(fd);
    size = st.size;
    const text = rest + buf.toString('utf8');
    const lines = text.split('\n');
    rest = lines.pop() ?? '';
    for (const l of lines) {
      try {
        const e = JSON.parse(l) as LogEntry;
        if (keep(e)) show(e);
      } catch {
        /* bỏ qua */
      }
    }
  }
}

function cmdVerify(): void {
  const files: string[] = [];
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl')) files.push(p);
    }
  };
  walk(config.dataDir);
  let bad = 0;
  for (const f of files) {
    const r = verifyChain(f);
    if (!r.ok) bad++;
    console.log(`${r.ok ? c.green('✓') : c.red('✗')} ${path.relative(config.dataDir, f)} — ${r.lines} dòng${r.ok ? '' : c.red(` · lỗi ở dòng ${r.brokenAt}: ${r.reason}`)}`);
  }
  console.log(bad ? c.red(`\n${bad} file có dấu hiệu bị sửa/hỏng`) : c.green(`\nToàn vẹn: ${files.length} file hợp lệ`));
  if (bad) process.exitCode = 2;
}

function usageTable(rows: UsageRow[], label: string, names?: Map<string, string>): string {
  return table(
    [label, 'Input', 'Output', 'Cache đọc', 'Cache ghi', 'Tổng', 'Lượt', 'Chi phí'],
    rows.map((r) => [
      names?.get(r.key) ? `${names.get(r.key)} (${r.key})` : r.key,
      fmtNum(r.input),
      fmtNum(r.output),
      fmtNum(r.cacheRead),
      fmtNum(r.cacheWrite),
      c.bold(fmtNum(r.total)),
      `${r.calls}${r.estimatedCalls ? c.gray(` (≈${r.estimatedCalls})`) : ''}`,
      fmtUsd(r.costUsd),
    ]),
    ['l', 'r', 'r', 'r', 'r', 'r', 'r', 'r'],
  );
}

async function cmdUsage(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { by: { type: 'string' }, task: { type: 'string' }, dept: { type: 'string' }, agent: { type: 'string' }, project: { type: 'string' }, watch: { type: 'boolean' }, json: { type: 'boolean' } },
  });
  const registry = new Registry(config.agentsDir, config.departmentsDir, config.buffersDir, path.join(config.dataDir, 'buffers'));
  const names = new Map([...registry.agents.values()].map((a) => [a.id, a.name]));
  let latestTask: string | undefined;
  const render = () => {
    const ledger = new UsageLedger(config.dataDir);
    if (values.task === 'latest') latestTask = pickLatestTask(config.dataDir, latestTask)?.id ?? '_chua-co';
    const filter = { task: values.task === 'latest' ? latestTask : values.task, department: values.dept, agent: values.agent, project: values.project };
    if (values.json) {
      console.log(JSON.stringify({ total: ledger.total(filter), rows: ledger.summary((values.by ?? 'agent') as UsageDim, filter) }, null, 2));
      return;
    }
    const t = ledger.total(filter);
    const out: string[] = [];
    out.push(`${c.bold('🔢 Bộ đếm token')} ${c.gray(new Date().toLocaleString('vi-VN'))}${filter.task ? ` · task ${filter.task}${values.task === 'latest' ? c.gray(' (mới nhất)') : ''}` : ''}${values.dept ? ` · phòng ${values.dept}` : ''}`);
    out.push(`Tổng: in ${c.bold(fmtNum(t.input))} · out ${c.bold(fmtNum(t.output))} · cache đọc ${fmtNum(t.cacheRead)} · ghi ${fmtNum(t.cacheWrite)} · ${t.calls} lượt${t.estimatedCalls ? c.gray(` (${t.estimatedCalls} ước lượng)`) : ''}${t.costUsd ? ` · ${fmtUsd(t.costUsd)}` : ''}\n`);
    if (values.by) {
      out.push(usageTable(ledger.summary(values.by as UsageDim, filter), values.by, values.by === 'agent' ? names : undefined));
    } else {
      out.push(c.bold('Theo phòng ban'), usageTable(ledger.summary('department', filter), 'Phòng'), '');
      out.push(c.bold('Theo agent'), usageTable(ledger.summary('agent', filter).slice(0, 20), 'Agent', names), '');
      if (!filter.task) out.push(c.bold('Theo nhiệm vụ (10 gần nhất theo khối lượng)'), usageTable(ledger.summary('task', filter).slice(0, 10), 'Task'));
    }
    if (values.watch) process.stdout.write('\x1b[2J\x1b[H');
    console.log(out.join('\n'));
  };
  render();
  if (!values.watch) return;
  for (;;) {
    await sleep(2500);
    render();
  }
}

function cmdKpi(args: string[]): void {
  const { values } = parseArgs({ args, options: { task: { type: 'string' }, days: { type: 'string' }, dept: { type: 'string' }, project: { type: 'string' }, json: { type: 'boolean' }, by: { type: 'string' } } });
  if (values.by && !['agent', 'model'].includes(values.by)) throw new Error('--by chỉ nhận agent hoặc model');
  const logs = new LogStore(config.dataDir, { redactSecrets: true, redactPii: true, hashChain: true });
  const store = new Store(config.dataDir, logs);
  const registry = new Registry(config.agentsDir, config.departmentsDir, config.buffersDir, path.join(config.dataDir, 'buffers'));
  const rep = kpiReport({ store, registry, config }, { tasks: values.task?.split(','), days: values.days ? Number(values.days) : undefined, department: values.dept, project: values.project, resolve: true, by: values.by as 'agent' | 'model' | undefined });
  if (values.json) {
    console.log(JSON.stringify(rep, null, 2));
    return;
  }
  console.log(`${c.bold('📊 KPI sub-agent')} · ${rep.tasks.length} nhiệm vụ · ${c.gray(new Date().toLocaleString('vi-VN'))}\n`);
  for (const d of rep.departments) console.log(`${c.bold(d.id)}: điểm ${d.score} (theo token) · ${d.agents} agent · ${fmtNum(d.tokens)} token · ${d.calls} lượt`);
  console.log('');
  const grade = (g: string) => (g === 'A' ? c.green(g) : g === 'B' ? c.cyan(g) : g === 'C' ? c.yellow(g) : c.red(g));
  console.log(
    table(
      ['Agent', 'Phòng', 'Điểm', 'Tin', 'CL', 'KQ', 'TTh', 'HQ', 'TC', 'TT', 'Hạng mục', 'Lần chạy', 'Token', 'Công cụ lỗi', 'Ngữ cảnh'],
      rep.agents
        .filter((k) => k.calls || k.subtasks)
        .map((k) => [k.key ?? k.agentId, k.department, `${k.score} ${grade(k.grade)}`, k.confidence === 'low' ? c.yellow('thấp') : k.confidence === 'medium' ? 'vừa' : 'cao', String(k.scores.quality ?? '—'), String(k.scores.outcome ?? '—'), String(k.scores.honesty ?? '—'), String(k.scores.efficiency ?? '—'), String(k.scores.reliability ?? '—'), String(k.scores.compliance ?? '—'), String(k.subtasks), String(k.attemptsAvg || '—'), fmtNum(k.tokens.total), k.tools.calls ? `${k.tools.failed}/${k.tools.calls}` : '—', k.context?.known ? `${k.context.maxFillPct}%` : '—']),
    ),
  );
  console.log(c.gray('Tin = độ tin của điểm (lượng bằng chứng) · CL = chất lượng (review) · KQ = kết quả thật (lệnh kiểm tra, CTO) · TTh = trung thực (khẳng định có lệnh kiểm chứng) · HQ = hiệu quả · TC = tin cậy · TT = tuân thủ · Ngữ cảnh = prompt đầy nhất so với cửa sổ runtime\n'));
  for (const k of rep.agents.filter((x) => x.findings.length)) {
    console.log(`${c.bold(k.key ?? k.agentId)} (${k.score} ${grade(k.grade)})`);
    k.findings.forEach((f, i) => console.log(`  - ${c.gray(`[${k.findingKeys[i]}]`)} ${f}`));
  }
  const done = rep.agents.reduce((n, k) => n + (k.resolved?.length ?? 0), 0);
  if (done) console.log(c.gray(`\n✓ ${done} mục đã sửa được ẩn (đánh dấu trên tab KPI hoặc tự hết khi ${2} nhiệm vụ gần nhất của agent không còn lỗi).`));
}

function cmdBaseline(args: string[]): void {
  const { values } = parseArgs({ args, options: { days: { type: 'string' }, project: { type: 'string' }, bench: { type: 'boolean' }, json: { type: 'boolean' }, save: { type: 'boolean' } } });
  const logs = new LogStore(config.dataDir, { redactSecrets: true, redactPii: true, hashChain: true });
  const store = new Store(config.dataDir, logs);
  const registry = new Registry(config.agentsDir, config.departmentsDir, config.buffersDir, path.join(config.dataDir, 'buffers'));
  const b = computeBaseline({ store, registry, config }, { days: values.days ? Number(values.days) : undefined, project: values.project, includeBench: values.bench });
  if (values.save) {
    const out = saveBaseline(config.dataDir, b);
    console.error(c.gray(`Đã lưu ${out.md} và ${out.json}`));
  }
  console.log(values.json ? JSON.stringify(b, null, 2) : baselineMarkdown(b));
}

function cmdAgents(args: string[]): void {
  const { values } = parseArgs({ args, options: { dept: { type: 'string' } } });
  const registry = new Registry(config.agentsDir, config.departmentsDir, config.buffersDir, path.join(config.dataDir, 'buffers'));
  for (const e of registry.errors) console.log(c.yellow(`⚠ ${e}`));
  const groups = [...registry.departments.values()].map((d) => ({ id: d.id, name: d.name, color: d.color, members: registry.members(d.id) }));
  const office = [registry.router(), registry.cto()].filter((a): a is NonNullable<typeof a> => !!a);
  if (office.length && !values.dept) groups.unshift({ id: 'office', name: 'Văn phòng điều phối', color: '#991b1b', members: office });
  for (const g of groups.filter((x) => !values.dept || x.id === values.dept)) {
    console.log(`\n${hexColor(g.color, '██')} ${c.bold(g.name)} ${c.gray(`(${g.id})`)}`);
    console.log(
      table(
        ['ID', 'Vị trí', 'Vai trò', 'Model', 'Kỹ năng'],
        g.members.map((a) => [hexColor(a.look.shirt, a.id), a.title.slice(0, 48), a.role, a.model, a.skills.slice(0, 5).join(', ')]),
      ),
    );
  }
}

async function cmdProjects(args: string[]): Promise<void> {
  const logs = new LogStore(config.dataDir, { redactSecrets: true, redactPii: true, hashChain: true });
  const store = new Store(config.dataDir, logs);
  const sub = args[0];
  if (sub === 'add') {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      allowPositionals: true,
      options: { name: { type: 'string' }, dept: { type: 'string' }, class: { type: 'string' }, path: { type: 'string' }, runtime: { type: 'string' }, desc: { type: 'string' }, budget: { type: 'string' } },
    });
    const id = positionals[0];
    if (!id) throw new Error('Cần id dự án');
    const body = { id, name: values.name ?? id, department: values.dept ?? 'auto', classification: values.class ?? config.dataProtection.defaultClassification, workspace: values.path, runtime: values.runtime, description: values.desc, budgetTokens: values.budget ? Number(values.budget) : undefined };
    if (await serverUp()) await api('/api/projects', { method: 'POST', body: JSON.stringify(body) });
    else store.saveProject({ ...body, classification: body.classification as any, createdAt: new Date().toISOString() });
    console.log(`${c.green('✓')} Đã lưu dự án ${id}`);
    return;
  }
  if (sub === 'rm') {
    if (!args[1]) throw new Error('Cần id dự án');
    console.log(store.removeProject(args[1]) ? `${c.green('✓')} Đã xóa ${args[1]}` : c.yellow('Không có dự án đó'));
    return;
  }
  console.log(
    table(
      ['ID', 'Tên', 'Phòng', 'Phân loại', 'Runtime', 'Workspace'],
      store.projects().map((p) => [p.id, p.name, p.department ?? 'auto', p.classification, p.runtime ?? '(mặc định)', p.workspace ?? `workspaces/${p.id}`]),
    ),
  );
}

async function cmdDoctor(): Promise<void> {
  const ok = (b: boolean) => (b ? c.green('✓') : c.red('✗'));
  const major = Number(process.versions.node.split('.')[0]);
  console.log(`${ok(major >= 22)} Node.js ${process.versions.node} ${major >= 22 ? '' : c.red('(cần ≥ 22)')}`);
  console.log(`${ok(fs.existsSync(path.join(config.root, 'ccoding.config.json')))} Cấu hình: ${path.join(config.root, 'ccoding.config.json')}${fs.existsSync(path.join(config.root, 'ccoding.local.json')) ? ' + ccoding.local.json' : ''}`);
  const registry = new Registry(config.agentsDir, config.departmentsDir, config.buffersDir, path.join(config.dataDir, 'buffers'));
  console.log(`${ok(registry.errors.length === 0)} ${registry.agents.size} agent · ${registry.departments.size} phòng ban${registry.errors.length ? c.yellow(` · ${registry.errors.length} cảnh báo`) : ''}`);
  for (const e of registry.errors) console.log(c.yellow(`   ⚠ ${e}`));
  const rm = new RuntimeManager(config);
  console.log(c.bold('\nRuntime (thứ tự auto: ') + config.runtime.order.join(' → ') + c.bold(')'));
  for (const r of await rm.status(true)) {
    const allow = (['public', 'internal', 'confidential', 'restricted'] as const).filter((cl) => rm.allowed(r.id, cl)).join(',');
    console.log(`  ${r.ok ? c.green('●') : c.gray('○')} ${r.id.padEnd(14)} ${r.label.padEnd(24)} ${c.gray(r.detail)} ${c.gray(`[${r.local ? 'cục bộ' : 'gửi ra ngoài'} · cho phép: ${allow}]`)}`);
  }
  const h = new Herdr(config);
  const v = await h.version();
  console.log(c.bold('\nherdr'));
  console.log(`  ${ok(!!v)} ${v ?? 'chưa cài — xem docs/HERDR.md'}`);
  if (v) console.log(`  ${ok(await h.serverRunning())} server phiên "${config.herdr.session}"`);
  console.log(c.bold('\nServer'));
  console.log(`  ${ok(await serverUp())} ${base}`);
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.accessSync(config.dataDir, fs.constants.W_OK);
    console.log(`  ${ok(true)} Thư mục dữ liệu ghi được: ${config.dataDir}`);
  } catch {
    console.log(`  ${ok(false)} Không ghi được ${config.dataDir}`);
  }
}

/** Nhóm agent cho space "Log · Agent": văn phòng điều phối (router) + từng phòng ban. */
function logGroups(registry: Registry): LogGroup[] {
  const groups: LogGroup[] = [];
  const router = registry.router();
  const office = [router, registry.cto()].filter((a): a is NonNullable<typeof a> => !!a);
  if (office.length) groups.push({ id: router?.department || 'office', short: 'Điều phối', agents: office });
  for (const d of registry.departments.values()) groups.push({ id: d.id, short: d.short, agents: registry.members(d.id) });
  return groups;
}

async function cmdHerdr(args: string[]): Promise<void> {
  const h = new Herdr(config);
  const sub = args[0] ?? 'status';
  if (!(await h.version())) throw new Error('Chưa cài herdr. Windows: powershell -ExecutionPolicy Bypass -c "irm https://herdr.dev/install.ps1 | iex"');
  if (sub === 'up') {
    if (!fs.existsSync(path.join(config.root, 'dist', 'cli.js'))) throw new Error('Chưa build — chạy `npm install` (hoặc `npm run build`) trước');
    const registry = new Registry(config.agentsDir, config.departmentsDir, config.buffersDir, path.join(config.dataDir, 'buffers'));
    const running = await serverUp();
    const notes = await h.up([...registry.departments.values()], { startServer: !running, agents: [...registry.agents.values()] });
    for (const n of notes) console.log(`${c.green('✓')} ${n}`);
    for (const n of await h.upLogSpaces(logGroups(registry)).catch((e: Error) => [c.yellow(`Không dựng được space log: ${e.message}`)])) console.log(`${c.green('✓')} ${n}`);
    if (running) console.log(c.gray('Server CCoding đang chạy — giữ nguyên.'));
    else if (h.state.serverPaneId && !notes.some((n) => n.startsWith('Tạo workspace'))) {
      await h.exec(['pane', 'run', h.state.serverPaneId, `node "${path.join(config.root, 'dist', 'cli.js')}" serve`]).catch(() => undefined);
      console.log(`${c.green('✓')} Khởi động lại server trong pane ${h.state.serverPaneId}`);
    }
    for (let i = 0; i < 20 && !(await serverUp()); i++) await sleep(500);
    console.log(`\n${c.bold('Xong.')} Giao diện: ${c.cyan(base)}`);
    console.log(`Vào văn phòng trong terminal: ${c.bold(`herdr --session ${config.herdr.session}`)}  ·  thoát nhưng vẫn chạy nền: ${c.bold('ctrl+b q')}`);
    return;
  }
  if (sub === 'logs') {
    const flags = new Set(args.slice(1));
    if (flags.has('--close')) {
      console.log(`${c.green('✓')} Đã đóng ${await h.downLogSpaces()} space log`);
      return;
    }
    if (!fs.existsSync(path.join(config.root, 'dist', 'cli.js'))) throw new Error('Chưa build — chạy `npm run build` trước');
    const registry = new Registry(config.agentsDir, config.departmentsDir, config.buffersDir, path.join(config.dataDir, 'buffers'));
    for (const n of await h.upLogSpaces(logGroups(registry), { rebuild: flags.has('--rebuild') })) console.log(`${c.green('✓')} ${n}`);
    console.log(c.gray(`Xem trên cột space của herdr: ${c.bold(`herdr --session ${config.herdr.session}`)} · dựng lại khi thêm agent: ccoding herdr logs --rebuild`));
    return;
  }
  if (sub === 'down') {
    await h.down();
    console.log(`${c.green('✓')} Đã đóng workspace CCoding và các space log trong herdr`);
    return;
  }
  console.log(`herdr ${await h.version()} · phiên ${config.herdr.session} · server ${(await h.serverRunning()) ? c.green('đang chạy') : c.gray('tắt')}`);
  console.log(JSON.stringify(h.state, null, 2));
  if (await h.serverRunning()) {
    const a = await h.listAgents().catch(() => undefined);
    if (a) console.log(JSON.stringify(a.result?.agents?.map((x: any) => ({ agent: x.agent, status: x.agent_status, pane: x.pane_id, tokens: x.tokens })) ?? a, null, 2));
  }
}

/** Chạy một lượt làm việc của agent bên trong pane herdr (do bộ điều phối gọi). */
async function cmdAgentExec(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { job: { type: 'string' } } });
  if (!values.job) throw new Error('--job bắt buộc');
  const job = readJsonFile<{ runtime: string; request: RunRequest; resultFile: string; paneId?: string } | null>(values.job, null);
  if (!job) throw new Error(`Không đọc được job ${values.job}`);
  const rm = new RuntimeManager(config);
  const rt = rm.get(job.runtime);
  const req = job.request;
  const a = req.agent;
  const h = new Herdr(config);
  const pane = process.env.HERDR_PANE_ID ?? job.paneId;
  console.log(`\n${hexColor(a.look.shirt, '██')} ${c.bold(a.title)}`);
  console.log(c.gray(`${req.meta.taskId}${req.meta.subtaskId ? ` · ${req.meta.subtaskId}` : ''} · pha ${req.phase} · ${job.runtime}/${req.model} · ${req.cwd}`));
  console.log(c.gray('─'.repeat(60)));
  if (pane) await h.reportAgent(pane, a, 'working', `${req.phase}${req.meta.subtaskId ? ` ${req.meta.subtaskId}` : ''}`);
  let result: RunResult;
  try {
    if (!rt) throw new Error(`Runtime ${job.runtime} không tồn tại`);
    result = await rt.run(req, {
      onText: (t) => process.stdout.write(t),
      onActivity: (t) => process.stdout.write(`\n${c.gray(`  ⚙ ${t}`)}\n`),
    });
    result = rm.applyPricing(result);
  } catch (e) {
    const re = toRuntimeError(e);
    const pu = re.partial;
    result = {
      text: '',
      usage: { input: pu?.input ?? 0, output: pu?.output ?? 0, cacheRead: pu?.cacheRead ?? 0, cacheWrite: 0, costUsd: 0 },
      estimated: false,
      model: pu?.model ?? req.model,
      runtime: job.runtime,
      durationMs: 0,
      error: re.message,
      errorKind: re.kind,
      retryAt: re.retryAt,
      turns: pu?.turns,
      toolCalls: pu?.toolCalls,
    };
  }
  writeJsonAtomic(job.resultFile, result);
  console.log(c.gray('─'.repeat(60)));
  console.log(`${result.error ? c.red(`✗ ${result.error}`) : c.green('✓ xong')} · in ${fmtNum(result.usage.input)} · out ${fmtNum(result.usage.output)} · ${fmtDuration(result.durationMs)}`);
  if (pane) await h.reportAgent(pane, a, 'idle');
}

async function cmdPause(args: string[]): Promise<void> {
  if (!args[0]) throw new Error('Cần taskId');
  if (!(await serverUp())) throw new Error('Server không chạy');
  await api(`/api/tasks/${args[0]}/pause`, { method: 'POST', body: '{}' });
  console.log(`${c.green('✓')} Đã yêu cầu tạm dừng ${args[0]} (các lượt đang chạy sẽ làm nốt)`);
}

async function cmdResume(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { add: { type: 'string' }, budget: { type: 'string' }, 'budget-mode': { type: 'string' }, from: { type: 'string' }, rerun: { type: 'string' } } });
  if (!positionals[0]) throw new Error('Cần taskId');
  if (!(await serverUp())) throw new Error('Server không chạy');
  const body = {
    addBudget: values.add ? Number(values.add) : undefined,
    budgetTokens: values.budget ? Number(values.budget) : undefined,
    budgetMode: values['budget-mode'],
    from: values.from,
    rerun: values.rerun ? (values.rerun === 'all' ? 'all' : values.rerun.split(',')) : undefined,
  };
  const t = await api<Task>(`/api/tasks/${positionals[0]}/resume`, { method: 'POST', body: JSON.stringify(body) });
  console.log(`${c.green('✓')} Tiếp tục ${taskCode(t)} — ngân sách ${fmtNum(t.options.budgetTokens)} · ${t.options.budgetMode === 'complete' ? 'chạy tới khi hoàn thành' : 'dừng khi chạm trần'}`);
}

async function cmdSplit(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { only: { type: 'string' }, budget: { type: 'string' }, 'budget-mode': { type: 'string' } } });
  if (!positionals[0]) throw new Error('Cần taskId');
  if (!(await serverUp())) throw new Error('Server không chạy');
  const body = { subtasks: values.only ? values.only.split(',') : undefined, budgetTokens: values.budget ? Number(values.budget) : undefined, budgetMode: values['budget-mode'] };
  const r = await api<{ task: Task; created: Task[] }>(`/api/tasks/${positionals[0]}/split`, { method: 'POST', body: JSON.stringify(body) });
  console.log(`${c.green('✓')} Đã tách ${r.created.length} nhiệm vụ từ ${taskCode(r.task)}:`);
  for (const t of r.created) console.log(`  ${taskCode(t)}  ${t.title}  · ngân sách ${fmtNum(t.options.budgetTokens)}${t.after?.length ? c.dim(` · chờ ${t.after.join(', ')}`) : ''}`);
}

async function cmdCancel(args: string[]): Promise<void> {
  if (!args[0]) throw new Error('Cần taskId');
  if (!(await serverUp())) throw new Error('Server không chạy');
  await api(`/api/tasks/${args[0]}/cancel`, { method: 'POST', body: '{}' });
  console.log(`${c.green('✓')} Đã gửi lệnh hủy ${args[0]}`);
}

function benchDir(): string {
  return path.join(config.dataDir, 'bench');
}

function resolveBench(ref?: string): string {
  if (!ref) throw new Error('Cần thư mục hoặc id benchtest (xem: ccoding bench ls)');
  const dir = fs.existsSync(path.join(ref, 'state.json')) ? ref : path.join(benchDir(), ref);
  if (!fs.existsSync(path.join(dir, 'state.json'))) throw new Error(`Không có benchtest ${ref}`);
  return dir;
}

function benchClient(): BenchClient {
  return {
    list: () => api<Task[]>('/api/tasks'),
    get: async (id) => {
      try {
        return (await api<{ task: Task }>(`/api/tasks/${id}`)).task;
      } catch {
        return undefined;
      }
    },
    submit: (input) => api<Task>('/api/tasks', { method: 'POST', body: JSON.stringify(input) }),
    cancel: async (id) => {
      await api(`/api/tasks/${id}/cancel`, { method: 'POST', body: '{}' });
    },
    calls: (id) => readJsonl<CallRow>(path.join(config.dataDir, 'runs', id, 'calls.jsonl')),
    events: (id) => readJsonl<BenchEvent>(path.join(config.dataDir, 'runs', id, 'events.jsonl')).filter((e) => e.kind === 'runtime.error'),
  };
}

async function benchLoop(dir: string): Promise<void> {
  if (!(await serverUp())) throw new Error('Server không chạy — benchtest giao việc qua server (ccoding serve)');
  const ac = new AbortController();
  process.once('SIGINT', () => {
    console.log(c.yellow('\n⏸ Dừng sau bước hiện tại (nhiệm vụ đang chạy vẫn chạy tiếp; resume sẽ theo dõi tiếp)…'));
    ac.abort();
  });
  const st = await runBench(dir, benchClient(), { sleep: async (ms) => void (await sleep(ms)), now: Date.now, log: (m) => console.log(`${localTime(new Date().toISOString())} ${m}`), signal: ac.signal });
  if (st.status === 'done') console.log(`${c.green('✓')} Xong benchtest ${st.id} — báo cáo: ${path.join(dir, 'report.md')}`);
  else console.log(`${c.yellow('⏸')} Benchtest ${st.id} ${st.status} — chạy tiếp: ccoding bench resume ${st.id}`);
}

async function cmdBench(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { 'dry-run': { type: 'boolean' }, json: { type: 'boolean' } } });
  const [sub, ref] = positionals;
  if (sub === 'run') {
    if (!ref) throw new Error('Cần tệp spec JSON. Mẫu: docs/BENCH.md');
    const spec = parseSpec(JSON.parse(fs.readFileSync(ref, 'utf8')));
    if (values['dry-run']) {
      const st = { spec, runs: schedule(spec) };
      console.log(`${c.bold(`Benchtest ${spec.name}`)} · dự án ${spec.projectId} · ${st.runs.length} lượt (thứ tự xen kẽ):`);
      for (const r of st.runs) console.log(`  ${r.key.padEnd(10)} ${JSON.stringify(runInput(spec, r).options)}`);
      return;
    }
    if (!(await serverUp())) throw new Error('Server không chạy — benchtest giao việc qua server (ccoding serve)');
    const projects = await api<Array<{ id: string }>>('/api/projects');
    if (!projects.some((p) => p.id === spec.projectId)) throw new Error(`Server không có dự án "${spec.projectId}"`);
    const { dir, state } = createBench(benchDir(), spec);
    console.log(`${c.bold('🧪 Benchtest')} ${state.id} · ${state.runs.length} lượt · thư mục ${dir}`);
    return benchLoop(dir);
  }
  if (sub === 'resume') return benchLoop(resolveBench(ref));
  if (sub === 'report') {
    const dir = resolveBench(ref);
    const st = loadState(dir);
    if (values.json) {
      console.log(JSON.stringify({ id: st.id, status: st.status, variants: summarize(st), runs: st.runs }, null, 2));
      return;
    }
    writeReport(dir, st);
    console.log(reportMarkdown(st));
    return;
  }
  if (sub === 'ls' || !sub) {
    const root = benchDir();
    const ids = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, 'state.json'))).sort() : [];
    if (!ids.length) return console.log(c.gray('Chưa có benchtest nào (ccoding bench run <spec.json>)'));
    for (const id of ids) {
      const st = loadState(path.join(root, id));
      const done = st.runs.filter((r) => r.status === 'done' || r.status === 'failed').length;
      console.log(`${id}  ${statusColor(st.status === 'stopped' ? 'paused' : st.status)}  ${done}/${st.runs.length} lượt · ${st.spec.variants.map((v) => v.id).join(', ')}`);
    }
    return;
  }
  throw new Error(`Lệnh bench không rõ: ${sub} (run | resume | report | ls)`);
}

async function cmdMcp(args: string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const mcp = config.mcp ?? { servers: {}, grants: {} };
  if (sub === 'list' || sub === 'ls') {
    const who = (id: string) => Object.entries(mcp.grants).filter(([, ids]) => ids.includes(id)).map(([k]) => k);
    console.log(
      table(
        ['ID', 'Loại', 'Công cụ', 'Ghim', 'Nhãn', 'Cấp cho', 'Trạng thái'],
        Object.entries(mcp.servers).map(([id, s]) => {
          const bad = serverProblem(id, s);
          return [
            id,
            s.builtin ? `dựng sẵn (${s.builtin})` : 'ngoài, qua proxy',
            serverToolNames(id, s).map((t) => t.replace(`mcp__${id}__`, '')).join(', '),
            s.builtin ? '—' : (s.pin ?? c.red('chưa ghim')),
            (s.classifications ?? ['public', 'internal']).join(', '),
            who(id).join(', ') || c.dim('không ai'),
            bad ? c.red(bad) : (s.network ?? !!s.builtin) && config.tools.web === false ? c.yellow('tools.web tắt → không cấp') : c.green('dùng được'),
          ];
        }),
      ),
    );
    if (!Object.keys(mcp.grants).length) console.log(c.dim('Chưa cấp máy chủ MCP cho agent nào (mcp.grants rỗng) — xem docs/MCP.md.'));
    return;
  }
  if (sub === 'pin') {
    const id = args[1];
    const s = id ? mcp.servers[id] : undefined;
    if (!id || !s) throw new Error(`Cú pháp: ccoding mcp pin <id> — id trong mcp.servers (${Object.keys(mcp.servers).join(', ') || 'trống'})`);
    const tools = await probeTools(serverLaunch(s, { proxied: false }));
    const kept = s.tools?.length ? tools.filter((t) => s.tools!.includes(t.name)) : tools;
    console.log(`Máy chủ ${c.bold(id)}: ${tools.length} công cụ (${tools.map((t) => t.name).join(', ')})`);
    if (s.tools?.length) {
      const missing = s.tools.filter((t) => !tools.some((x) => x.name === t));
      if (missing.length) console.log(c.red(`✗ Công cụ khai trong "tools" không có trên máy chủ: ${missing.join(', ')}`));
    }
    console.log(`Mã băm (các công cụ được phép${s.tools?.length ? '' : ' — chưa khai "tools": tính trên tất cả'}): ${c.bold(toolsHash(kept))}`);
    console.log(c.dim(`Đọc mô tả từng công cụ trước khi ghim (mô tả đi vào ngữ cảnh agent). Rồi đặt mcp.servers.${id}.pin trong ccoding.local.json.`));
    return;
  }
  if (sub === 'serve') {
    // stdout là kênh MCP: không in gì khác ra stdout
    await serveStdio({ name: 'ccoding', version: '1.0.0' }, ccodingTools(config), { maxResultChars: 30_000 });
    return;
  }
  throw new Error('Cú pháp: ccoding mcp [list | pin <id> | serve]');
}

async function cmdLearn(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { days: { type: 'string' }, min: { type: 'string' }, reason: { type: 'string' }, all: { type: 'boolean' } } });
  const sub = positionals[0] ?? 'ls';
  const logs = new LogStore(config.dataDir, { redactSecrets: true, redactPii: true, hashChain: true });
  const localDir = path.join(config.dataDir, 'buffers');
  const registry = new Registry(config.agentsDir, config.departmentsDir, config.buffersDir, localDir);
  const q = loadQueue(config.dataDir);
  const show = (p: Proposal) =>
    console.log(`${c.bold(p.id)} ${p.status === 'open' ? c.yellow('mở') : p.status === 'applied' ? c.green('đã áp') : c.gray('từ chối')} · ${p.dept} → bộ đệm ${p.buffer} · ${p.type === 'check' ? `kiểm tra máy ${c.cyan(String(p.check?.id))} (chạy thử 7 ngày)` : 'bài học'} · ${p.count} nhiệm vụ (${p.tasks.slice(-5).join(', ')})\n  ${p.title}\n  ${c.dim(p.text)}`);
  if (sub === 'scan') {
    const store = new Store(config.dataDir, logs);
    const { opened } = runScan({ dataDir: config.dataDir, tasks: store.list(), buffers: [...registry.buffers.values()], logs }, { days: values.days ? Number(values.days) : config.learning?.days, minTasks: values.min ? Number(values.min) : config.learning?.minTasks, by: 'cli' });
    console.log(opened.length ? `${opened.length} đề xuất mới/mở lại:` : 'Không có đề xuất mới.');
    for (const p of opened) show(p);
    return;
  }
  if (sub === 'ls' || sub === 'list') {
    const ps = q.proposals.filter((p) => values.all || p.status === 'open');
    if (!ps.length) console.log(`Không có đề xuất${values.all ? '' : ' đang mở'}.${q.scannedAt ? ` Quét lần cuối ${q.scannedAt}.` : ' Chạy: ccoding learn scan'}`);
    for (const p of ps) show(p);
    return;
  }
  const p = q.proposals.find((x) => x.id === positionals[1]);
  if ((sub === 'apply' || sub === 'reject') && !p) throw new Error(`Không có đề xuất ${positionals[1] ?? '(thiếu mã)'} — xem: ccoding learn ls`);
  if (sub === 'apply') {
    const buf = registry.buffers.get(p!.buffer);
    if (!buf) throw new Error(`Không có bộ đệm ${p!.buffer}`);
    const file = applyProposal(p!, buf, localDir, registry.departments.keys(), 'cli');
    saveQueue(config.dataDir, q);
    logs.write({ level: 'info', kind: 'learn.apply', msg: `Áp đề xuất ${p!.id} (${p!.type}) vào bộ đệm ${buf.id}`, data: { id: p!.id, kind: p!.kind, type: p!.type, buffer: buf.id } });
    console.log(c.green(`✓ Đã áp ${p!.id} vào ${file}`));
    return;
  }
  if (sub === 'reject') {
    rejectProposal(p!, 'cli', values.reason);
    saveQueue(config.dataDir, q);
    logs.write({ level: 'info', kind: 'learn.reject', msg: `Từ chối đề xuất ${p!.id}`, data: { id: p!.id, kind: p!.kind } });
    console.log(`Đã từ chối ${p!.id} — chỉ mở lại khi số nhiệm vụ gặp lỗi tăng gấp đôi (${p!.count} → ${2 * p!.count}).`);
    return;
  }
  throw new Error('Cú pháp: ccoding learn [scan | ls [--all] | apply <mã> | reject <mã> [--reason …]]');
}

async function cmdBuffer(args: string[]): Promise<void> {
  const localDir = path.join(config.dataDir, 'buffers');
  const registry = new Registry(config.agentsDir, config.departmentsDir, config.buffersDir, localDir);
  const bufErrors = registry.errors.filter((e) => /bộ đệm|buffers/i.test(e));
  const sub = args[0] ?? 'ls';
  const deptName = (id: string) => (id === '*' ? 'mọi phòng' : (registry.departments.get(id)?.name ?? id));
  if (sub === 'ls' || sub === 'list') {
    for (const e of bufErrors) console.log(c.red(`✗ ${e}`));
    for (const w of registry.warnings) console.log(c.yellow(`⚠ ${w}`));
    console.log(
      table(
        ['ID', 'Tên', 'Áp cho', 'Văn xuôi', 'Kiểm tra máy', 'Nguồn'],
        [...registry.buffers.values()].map((b) => [
          b.id,
          b.name,
          b.applies.map(deptName).join(', '),
          `${fmtNum(b.body.length)} ký tự`,
          `${b.checks.length} (${b.checks.filter((x) => x.severity === 'major').length} major)`,
          b.source === 'local' ? c.cyan('sửa trên máy') : 'mặc định',
        ]),
      ),
    );
    return;
  }
  if (sub === 'show') {
    const { values, positionals } = parseArgs({ args: args.slice(1), allowPositionals: true, options: { phase: { type: 'string', default: 'plan' } } });
    const dept = positionals[0];
    if (!dept || !registry.departments.has(dept)) throw new Error(`Cần id phòng ban: ${[...registry.departments.keys()].join(' | ')}`);
    const phase = values.phase as Phase;
    if (!SECTIONS_BY_PHASE[phase]) throw new Error(`Pha không hợp lệ: ${Object.keys(SECTIONS_BY_PHASE).join(' | ')}`);
    const block = phase === 'route' ? routeSignals(registry.buffers.values(), dept) : bufferBlock(registry.buffersFor(dept), phase);
    console.log(block || c.gray('(không có phần bộ đệm nào cho pha này)'));
    console.log(c.gray(`\n— ${fmtNum(block.length)} ký tự · mục gửi ở pha ${phase}: ${SECTIONS_BY_PHASE[phase].join(', ')}`));
    return;
  }
  if (sub === 'check') {
    for (const w of registry.warnings) console.log(c.yellow(`⚠ ${w}`));
    if (bufErrors.length) {
      for (const e of bufErrors) console.log(c.red(`✗ ${e}`));
      process.exitCode = 1;
      return;
    }
    console.log(c.green(`✓ ${registry.buffers.size} bộ đệm hợp lệ, ${[...registry.buffers.values()].reduce((n, b) => n + b.checks.length, 0)} kiểm tra máy`));
    return;
  }
  if (sub === 'lesson') {
    const id = args[1];
    const text = args.slice(2).join(' ').trim();
    const cur = id ? registry.buffers.get(id) : undefined;
    if (!cur) throw new Error(`Không có bộ đệm "${id ?? ''}" — xem: ccoding buffer ls`);
    if (!text) throw new Error('Cần nội dung bài học: ccoding buffer lesson <id> "<bài học>"');
    const file = saveLocalBuffer(localDir, cur.id, appendLesson(fs.readFileSync(cur.file, 'utf8'), text), registry.departments.keys());
    const logs = new LogStore(config.dataDir, { redactSecrets: true, redactPii: true, hashChain: config.dataProtection.hashChain });
    logs.write({ level: 'info', kind: 'buffer.lesson', msg: `Thêm bài học vào bộ đệm ${cur.id} (${text.length} ký tự) — từ CLI`, data: { id: cur.id } });
    console.log(c.green(`✓ Đã thêm vào ${path.relative(config.root, file)}`));
    if (await serverUp()) {
      await api('/api/reload', { method: 'POST', body: '{}' }).catch(() => undefined);
      console.log(c.gray('Server đang chạy: đã nạp lại bộ đệm.'));
    }
    return;
  }
  if (sub === 'lint') {
    const { values, positionals } = parseArgs({ args: args.slice(1), allowPositionals: true, options: { dept: { type: 'string' }, title: { type: 'string', default: '' }, runner: { type: 'boolean', default: false }, diff: { type: 'string' }, base: { type: 'string' } } });
    const file = positionals[0];
    if (!values.diff && (!file || !fs.existsSync(file))) throw new Error('Cần đường dẫn tệp sản phẩm: ccoding buffer lint <tệp> --dept <phòng> (hoặc --diff <worktree> --base <ref>)');
    if (!values.dept || !registry.departments.has(values.dept)) throw new Error(`Cần --dept: ${[...registry.departments.keys()].join(' | ')}`);
    const checks = registry.buffersFor(values.dept).flatMap((b) => b.checks);
    const target = { title: values.title ?? '', canRun: values.runner };
    const found = [
      ...(file ? lintOutput(fs.readFileSync(file, 'utf8'), checks, target) : []),
      ...(values.diff ? lintDiff(addedLines(path.resolve(values.diff), values.base ?? 'HEAD'), checks, target) : []),
    ];
    const n = checks.filter((x) => (file && x.on === 'report') || (values.diff && x.on === 'diff')).length;
    if (!found.length) console.log(c.green(`✓ Đạt ${n} kiểm tra máy`));
    for (const f of found) console.log(`${f.severity === 'major' ? c.red('✗ major') : c.yellow('△ minor')} ${c.bold(f.check)} — ${f.message}${f.sample ? c.gray(`\n    trích: ${f.sample}`) : ''}`);
    if (found.some((f) => f.severity === 'major')) process.exitCode = 1;
    return;
  }
  if (sub === 'table') {
    for (const e of bufErrors) console.log(c.red(`✗ ${e}`));
    console.log(enforcementTable([...registry.buffers.values()]));
    return;
  }
  throw new Error(`Lệnh buffer không rõ: ${sub} (ls | show | check | lesson | lint | table)`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'serve':
    case 'start':
      return cmdServe(rest);
    case 'task':
      return cmdTask(rest);
    case 'status':
    case 'tasks':
      return cmdStatus(rest);
    case 'show':
      return cmdShow(rest);
    case 'logs':
    case 'log':
      return cmdLogs(rest);
    case 'usage':
    case 'tokens':
      return cmdUsage(rest);
    case 'kpi':
      return cmdKpi(rest);
    case 'baseline':
      return cmdBaseline(rest);
    case 'agents':
      return cmdAgents(rest);
    case 'projects':
      return cmdProjects([]);
    case 'project':
      return cmdProjects(rest);
    case 'doctor':
      return cmdDoctor();
    case 'herdr':
      return cmdHerdr(rest);
    case 'agent-exec':
      return cmdAgentExec(rest);
    case 'cancel':
      return cmdCancel(rest);
    case 'pause':
      return cmdPause(rest);
    case 'resume':
      return cmdResume(rest);
    case 'split':
      return cmdSplit(rest);
    case 'bench':
      return cmdBench(rest);
    case 'buffer':
    case 'buffers':
      return cmdBuffer(rest);
    case 'mcp':
      return cmdMcp(rest);
    case 'learn':
      return cmdLearn(rest);
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return;
    default:
      console.error(c.red(`Lệnh không rõ: ${cmd}`));
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((e: Error) => {
  console.error(c.red(`✗ ${e.message}`));
  process.exitCode = 1;
});


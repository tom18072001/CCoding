import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { quickRun, runProcess } from './spawn.js';
import { scrubEnv } from '../tools/workspace.js';
import { isGitReadCommand } from '../tools/shell-policy.js';
import { estimateTokens } from '../util/tokens.js';
import { combinedPrompt } from './common.js';
import { classifyError, parseRetryAt } from './errors.js';
import type { RuntimeConfig } from '../config.js';
import type { ErrorKind, RunHooks, RunRequest, RunResult, Runtime, RuntimeAvailability, ToolCallRecord } from '../types.js';

/** Tên công cụ Claude Code → tên công cụ CCoding (KPI nhận "đã chạy test" qua run_command, đọc/ghi qua read_file/edit_file…). */
const CLAUDE_TOOL_NAMES: Record<string, string> = {
  Bash: 'run_command',
  PowerShell: 'run_command',
  Read: 'read_file',
  Write: 'write_file',
  Edit: 'edit_file',
  MultiEdit: 'edit_file',
  NotebookEdit: 'edit_file',
  Grep: 'search',
  Glob: 'list_files',
  LS: 'list_files',
  WebFetch: 'fetch_url',
  WebSearch: 'web_search',
};

/**
 * Công cụ MCP cùng chức năng với công cụ web của CCoding (vd. `mcp__papers__search_papers`) ghi theo tên CCoding để KPI
 * (tra nguồn, review đã kiểm chứng) và chỉ mục bằng chứng nghiệm thu nhận ra; `via` giữ máy chủ gốc. Chỉ nhóm tra cứu —
 * công cụ MCP tên `run_command`… KHÔNG được coi là lệnh kiểm tra đã chạy. Công cụ MCP khác giữ nguyên tên.
 */
const MCP_AS_CCODING = new Set(['search_papers', 'web_search', 'fetch_url']);

export function recordedTool(name: string): { name: string; via?: string } {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (m) return { name: MCP_AS_CCODING.has(m[2]) ? m[2] : name, via: `mcp:${m[1]}` };
  return { name: CLAUDE_TOOL_NAMES[name] ?? name };
}

/**
 * Tham số dòng lệnh + biến môi trường cho một lượt `claude -p` — tách riêng để test giữ được các cờ cô lập
 * (`--strict-mcp-config`, `--setting-sources`) mà không cần chạy Claude Code thật.
 */
export function claudeArgs(cfg: RuntimeConfig, req: RunRequest, model: string): { args: string[]; env: NodeJS.ProcessEnv } {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--no-session-persistence'];
  const env: NodeJS.ProcessEnv = {};
  if (req.allowTools && req.tools.length) {
    args.push('--tools', req.tools.join(','), '--permission-mode', cfg.permissionMode ?? 'acceptEdits');
    // Hook PreToolUse áp cùng chính sách với vòng công cụ của CCoding (lệnh cấm mặc định + denyCommands
    // của dự án + chặn tạo/chuyển nhánh) và giữ mọi thao tác tệp trong thư mục làm việc của nhiệm vụ.
    const policy = req.toolPolicy;
    const guard = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'claude-guard.js').replace(/\\/g, '/');
    const fast = policy?.fastChecks?.length ? policy.fastChecks : undefined;
    const fastTimeout = policy?.fastCheckTimeoutSec ?? 60;
    const settings = {
      hooks: {
        PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `node "${guard}"`, timeout: 15 }] }],
        // kiểm tra nhanh của dự án sau mỗi lần ghi tệp mã: đạt thì im lặng, lỗi thì thoát 2 và Claude đọc lỗi ngay trong lượt
        ...(fast ? { PostToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: `node "${guard}" --post`, timeout: fast.length * fastTimeout + 15 }] }] } : {}),
      },
    };
    args.push('--settings', JSON.stringify(settings));
    env.CCODING_GUARD = JSON.stringify({
      root: policy?.root ?? req.cwd,
      deny: policy?.denyCommands ?? [],
      allowGitCommit: policy?.allowGitCommit ?? false,
      // vai trò không có quyền chạy lệnh: Bash chỉ để xem lịch sử git (tương ứng git_read của vòng công cụ CCoding)
      shell: policy?.gitReadOnly ? 'git-read' : 'full',
      // giới hạn khảo sát như vòng công cụ của CCoding: chỉ ở pha phải tạo sản phẩm bằng tệp (thực thi/sửa)
      readsBeforeWrite: policy?.expectWrites && policy.guardState ? policy.readsBeforeWrite ?? 0 : 0,
      state: policy?.guardState,
      fastChecks: fast,
      fastCheckTimeoutSec: fast ? fastTimeout : undefined,
    });
    // cắt đầu ra lệnh shell (kết quả công cụ bị gửi lại ở mọi lượt sau) — chỉ khi nhiệm vụ/cấu hình đặt (benchtest trước khi đổi mặc định)
    if (policy?.bashMaxOutput && policy.bashMaxOutput > 0) env.BASH_MAX_OUTPUT_LENGTH = String(Math.floor(policy.bashMaxOutput));
    // công cụ đã được CCoding cấp theo quyền dự án/pha → chạy không hỏi (chế độ -p không hỏi được); hook vẫn chặn trước
    // MCP theo vai: chỉ máy chủ CCoding cấp (tệp tạm), chỉ công cụ đã khai — --strict-mcp-config ở dưới chặn mọi nguồn MCP khác
    if (req.mcp?.tools.length && !cfg.userSettings) args.push('--mcp-config', req.mcp.config);
    args.push('--allowedTools', [...req.tools, ...(req.mcp?.tools.length && !cfg.userSettings ? req.mcp.tools : [])].join(','));
  } else {
    args.push('--tools', '');
  }
  // Không nạp MCP/plugin/hook cấu hình cấp người dùng: mỗi lượt gọi bớt ~85k token ngữ cảnh (đo 28/10: 93k → 7,6k)
  // và agent không chạm công cụ ngoài chính sách của CCoding. --strict-mcp-config còn chặn `.mcp.json` nằm trong repo
  // đang làm (chế độ -p nạp nó không hỏi) — test/runtime-isolation.test.ts giữ cờ này. Đặt userSettings: true để nạp lại.
  if (!cfg.userSettings) args.push('--strict-mcp-config', '--setting-sources', 'project,local');
  args.push(...(cfg.extraArgs ?? []));
  return { args, env };
}

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** Bóc tách luồng stream-json của `claude -p --output-format stream-json --verbose`. */
export class ClaudeStreamParser {
  text = '';
  resultText?: string;
  usage: ClaudeUsage = {};
  turnUsage: ClaudeUsage = {};
  costUsd = 0;
  model = '';
  isError = false;
  errorText = '';
  sawResult = false;
  /** Lượt gọi công cụ của Claude Code, quy về tên công cụ của CCoding — để log tool.call và KPI (kiểm chứng, đọc/ghi) tính được. */
  toolCalls: ToolCallRecord[] = [];
  private pending = new Map<string, { rec: ToolCallRecord; t0: number }>();

  constructor(private hooks: RunHooks = {}) {}

  feed(line: string): void {
    let ev: Record<string, any>;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    switch (ev.type) {
      case 'system':
        if (ev.model) this.model = ev.model;
        break;
      case 'assistant': {
        const msg = ev.message ?? {};
        if (msg.model) this.model = msg.model;
        for (const block of msg.content ?? []) {
          if (block.type === 'text' && block.text) {
            this.text += (this.text ? '\n' : '') + block.text;
            this.hooks.onText?.(block.text);
          } else if (block.type === 'tool_use') {
            const inp = block.input ?? {};
            const detail = inp.command ?? inp.file_path ?? inp.pattern ?? inp.url ?? inp.query ?? '';
            this.hooks.onActivity?.(`${block.name}${detail ? `: ${String(detail).slice(0, 60)}` : ''}`);
            // lệnh shell chỉ xem lịch sử git (log/show/diff…) ghi là git_read — không tính là "chạy lệnh"/"đọc code qua shell" trong KPI
            const gitRead = (block.name === 'Bash' || block.name === 'PowerShell') && isGitReadCommand(String(inp.command ?? ''));
            const tool = recordedTool(String(block.name));
            const rec: ToolCallRecord = { name: gitRead ? 'git_read' : tool.name, args: String(detail).slice(0, 400), ok: true, ms: 0, outputChars: 0, ...(tool.via ? { via: tool.via } : {}) };
            this.toolCalls.push(rec);
            if (block.id) this.pending.set(String(block.id), { rec, t0: Date.now() });
          }
        }
        const u = msg.usage as ClaudeUsage | undefined;
        if (u) {
          // cộng dồn theo từng lượt — dự phòng khi không có sự kiện result
          for (const k of Object.keys(u) as Array<keyof ClaudeUsage>) {
            if (typeof u[k] === 'number') this.turnUsage[k] = (this.turnUsage[k] ?? 0) + (u[k] as number);
          }
        }
        break;
      }
      case 'user': {
        // kết quả công cụ (tool_result) — thời gian, độ dài đầu ra, lỗi (kể cả bị hook CCoding chặn)
        for (const block of ev.message?.content ?? []) {
          if (block?.type !== 'tool_result') continue;
          const p = this.pending.get(String(block.tool_use_id));
          if (!p) continue;
          this.pending.delete(String(block.tool_use_id));
          const out = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
          p.rec.ms = Date.now() - p.t0;
          p.rec.outputChars = out.length;
          if (block.is_error) {
            p.rec.ok = false;
            p.rec.error = out.slice(0, 200);
          }
        }
        break;
      }
      case 'result':
        this.sawResult = true;
        if (typeof ev.result === 'string') this.resultText = ev.result;
        if (ev.usage) this.usage = ev.usage;
        if (typeof ev.total_cost_usd === 'number') this.costUsd = ev.total_cost_usd;
        if (ev.modelUsage && typeof ev.modelUsage === 'object') {
          const names = Object.keys(ev.modelUsage);
          if (names.length) this.model = names.join('+');
        }
        if (ev.is_error || (ev.subtype && ev.subtype !== 'success')) {
          this.isError = true;
          this.errorText = String(ev.result ?? ev.subtype ?? 'lỗi không rõ');
        }
        break;
    }
  }

  finalUsage(): ClaudeUsage {
    return this.sawResult && Object.keys(this.usage).length ? this.usage : this.turnUsage;
  }
}

/** Model claude-cli ghi cho câu trả lời do chính CLI sinh (thông báo hạn mức, chưa đăng nhập) — không phải model thật chạy. */
export const SYNTHETIC_MODEL = '<synthetic>';

/**
 * claude -p chạm hạn mức gói ("You've hit your 5-hour limit · resets 5:10pm (Asia/Bangkok)"), bị giới hạn tốc độ hay chưa đăng nhập
 * thì không thoát lỗi mà trả một câu "trả lời" do CLI tự sinh (model `<synthetic>`, result `is_error`). Nhận ra câu đó để trả lỗi có
 * phân loại và giờ mở lại — bộ điều phối mới chuyển tài nguyên hoặc tạm dừng tới giờ mở lại — thay vì coi nó là đầu ra của agent
 * (01/01/2027: cả nhiệm vụ thật lẫn 5 lượt bench hỏng dồn dập vì câu này bị nhận như một câu trả lời).
 */
export function cliLimitError(
  p: Pick<ClaudeStreamParser, 'isError' | 'errorText' | 'model' | 'text' | 'resultText'>,
  now = Date.now(),
): { message: string; kind: ErrorKind; retryAt?: number } | undefined {
  const synthetic = !!p.model && p.model.split('+').every((m) => m === SYNTHETIC_MODEL);
  const msg = (p.isError ? p.errorText : synthetic ? (p.resultText ?? p.text) : '').trim();
  if (!msg || msg.length >= 400 || /##\s/.test(msg)) return undefined;
  const kind = classifyError(undefined, msg);
  if (kind !== 'quota' && kind !== 'rate' && kind !== 'auth') return undefined;
  return { message: msg, kind, retryAt: parseRetryAt(undefined, msg, now) };
}

export class ClaudeCliRuntime implements Runtime {
  id = 'claude-cli';
  label = 'Claude Code CLI';
  local = false;
  supportsTools = true;
  /** --strict-mcp-config (mặc định) → chỉ MCP CCoding cấp qua --mcp-config. Nạp cấu hình người dùng (userSettings) thì không nhận cấp MCP. */
  get mcp(): boolean {
    return !this.cfg.userSettings;
  }

  constructor(private cfg: RuntimeConfig, private models: Record<string, string>) {}

  async available(): Promise<RuntimeAvailability> {
    const r = await quickRun(this.cfg.command ?? 'claude', ['--version']);
    return { ok: r.ok, detail: r.ok ? r.out.split('\n')[0] : `không tìm thấy (${r.out.slice(0, 80)})` };
  }

  async run(req: RunRequest, hooks: RunHooks): Promise<RunResult> {
    const started = Date.now();
    const model = this.models[req.model] ?? req.model;
    const { args, env } = claudeArgs(this.cfg, req, model);

    const prompt = combinedPrompt(req);
    const parser = new ClaudeStreamParser(hooks);
    const proc = await runProcess({
      cmd: this.cfg.command ?? 'claude',
      args,
      cwd: req.cwd,
      // Dùng phiên đăng nhập claude.ai của máy (gói đăng ký), KHÔNG dùng ANTHROPIC_API_KEY/BASE_URL hay khóa khác
      // (scrubEnv bỏ mọi biến khóa/token) — trừ khi cấu hình useApiKey.
      env: { ...(this.cfg.useApiKey ? process.env : scrubEnv(process.env)), ...env },
      replaceEnv: true,
      stdin: prompt,
      timeoutMs: req.timeoutMs,
      signal: hooks.signal,
      onLine: (l) => parser.feed(l),
    });
    if (req.toolPolicy?.guardState) fs.rmSync(req.toolPolicy.guardState, { force: true });
    const limit = proc.timedOut || proc.aborted ? undefined : cliLimitError(parser);
    // câu hạn mức/đăng nhập do CLI sinh không phải đầu ra — để trống cho bộ điều phối coi là lỗi (chuyển tài nguyên / tạm dừng)
    const text = limit ? '' : (parser.resultText ?? parser.text).trim();
    const u = parser.finalUsage();
    const estimated = !limit && !u.input_tokens && !u.output_tokens;
    let error: string | undefined;
    if (proc.timedOut) error = `Hết thời gian (${Math.round(req.timeoutMs / 1000)}s)`;
    else if (proc.aborted) error = 'Đã hủy';
    else if (limit) error = limit.message;
    else if (parser.isError) error = parser.errorText;
    else if (proc.code !== 0 && !text) error = `claude thoát mã ${proc.code}: ${proc.stderr.slice(-400)}`;
    return {
      text,
      usage: {
        input: estimated ? estimateTokens(prompt) : u.input_tokens ?? 0,
        output: estimated ? estimateTokens(text) : u.output_tokens ?? 0,
        cacheRead: u.cache_read_input_tokens ?? 0,
        cacheWrite: u.cache_creation_input_tokens ?? 0,
        costUsd: parser.costUsd,
      },
      estimated,
      model: limit || !parser.model ? model : parser.model,
      runtime: this.id,
      durationMs: Date.now() - started,
      error,
      ...(limit ? { errorKind: limit.kind, retryAt: limit.retryAt } : {}),
      toolCalls: parser.toolCalls.length ? parser.toolCalls : undefined,
    };
  }
}

import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import { capText, onLines, send, toolsHash, type RpcMessage } from './stdio.js';

/**
 * Proxy MCP của CCoding đứng giữa Claude Code và một máy chủ MCP bên ngoài (stdio). Áp ba luật bằng mã:
 *  1. chỉ công cụ trong danh sách cho phép (`tools`) hiện ra và gọi được;
 *  2. mã băm định nghĩa công cụ phải khớp `pin` — máy chủ đổi mô tả/lược đồ âm thầm thì không công cụ nào hiện ra;
 *  3. kết quả công cụ bị cắt ở `maxResultChars`.
 * Chạy: node dist/mcp/proxy.js với env CCODING_MCP_PROXY = JSON ProxyConfig.
 */
export interface ProxyConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  tools?: string[];
  pin?: string;
  maxResultChars?: number;
}

export function runProxy(cfg: ProxyConfig, io: { input?: Readable; output?: Writable; log?: (s: string) => void } = {}): ChildProcess {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const log = io.log ?? ((s: string) => void process.stderr.write(`${s}\n`));
  const max = cfg.maxResultChars ?? 20_000;
  const allowed = cfg.tools?.length ? new Set(cfg.tools) : undefined;
  const child = spawn(cfg.command, cfg.args ?? [], { cwd: cfg.cwd, env: { ...process.env, ...(cfg.env ?? {}) }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.stderr?.on('data', () => undefined); // không chuyển log của máy chủ ngoài vào kênh của agent
  const pending = new Map<string | number, string>();
  onLines(input, (m) => {
    if (m.method === 'tools/call' && m.id !== undefined && m.id !== null) {
      const name = String(m.params?.name ?? '');
      if (allowed && !allowed.has(name)) return send(output, { id: m.id, error: { code: -32602, message: `CCoding chặn công cụ MCP ${name}: không có trong danh sách cho phép` } });
    }
    if (m.method && m.id !== undefined && m.id !== null) pending.set(m.id, m.method);
    child.stdin?.write(`${JSON.stringify(m)}\n`);
  });
  onLines(child.stdout!, (m: RpcMessage) => {
    const method = m.id !== undefined && m.id !== null ? pending.get(m.id) : undefined;
    if (method) pending.delete(m.id!);
    if (method === 'tools/list' && m.result && Array.isArray(m.result.tools)) {
      const tools = (m.result.tools as Array<{ name: string; description?: string; inputSchema?: unknown }>).filter((t) => !allowed || allowed.has(t.name));
      const hash = toolsHash(tools);
      if (cfg.pin && hash !== cfg.pin) {
        log(`CCoding: định nghĩa công cụ MCP đổi (băm ${hash}, ghim ${cfg.pin}) — không cấp công cụ nào`);
        m = { ...m, result: { ...m.result, tools: [] } };
      } else m = { ...m, result: { ...m.result, tools } };
    }
    if (method === 'tools/call' && m.result && Array.isArray(m.result.content)) {
      let left = max;
      const content = (m.result.content as Array<{ type: string; text?: string }>).flatMap((c) => {
        if (c.type !== 'text') return []; // ảnh/tệp nhúng không vào ngữ cảnh agent
        const t = capText(c.text ?? '', Math.max(0, left));
        left -= Math.min(left, (c.text ?? '').length);
        return [{ type: 'text', text: t }];
      });
      m = { ...m, result: { ...m.result, content } };
    }
    output.write(`${JSON.stringify(m)}\n`);
  });
  input.on('end', () => child.stdin?.end());
  child.on('exit', () => io.output === undefined && process.exit(0));
  return child;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let cfg: ProxyConfig;
  try {
    cfg = JSON.parse(process.env.CCODING_MCP_PROXY ?? '');
  } catch {
    process.stderr.write('CCoding MCP proxy: thiếu cấu hình CCODING_MCP_PROXY\n');
    process.exit(1);
  }
  runProxy(cfg);
}

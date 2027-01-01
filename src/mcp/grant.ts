import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Classification, Phase } from '../types.js';
import { writeJsonAtomic } from '../util/fsx.js';
import { papersTools } from './papers.js';
import { onLines, PROTOCOL_VERSION } from './stdio.js';
import type { ProxyConfig } from './proxy.js';

/**
 * MCP theo vai (G3): CCoding chỉ cấp máy chủ MCP cho agent nằm trong `mcp.grants` (mặc định rỗng — không ai có MCP), chỉ cho runtime
 * nhận cấu hình MCP riêng (claude-cli: `--strict-mcp-config --mcp-config <tệp tạm>`), chỉ nhãn dữ liệu máy chủ cho phép. Máy chủ ngoài
 * luôn chạy sau proxy của CCoding (danh sách công cụ cho phép + mã băm ghim + trần kết quả) — thiếu `tools` hoặc `pin` thì không cấp.
 */
export interface McpServerConfig {
  /** Máy chủ dựng sẵn của CCoding. */
  builtin?: 'papers';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Công cụ được phép (bắt buộc với máy chủ ngoài). */
  tools?: string[];
  /** Mã băm định nghĩa công cụ (`ccoding mcp pin <id>`) — bắt buộc với máy chủ ngoài. */
  pin?: string;
  maxResultChars?: number;
  /** Nhãn dữ liệu được dùng máy chủ này (mặc định Công khai + Nội bộ). */
  classifications?: Classification[];
  /** Máy chủ gọi ra Internet → cần `tools.web` bật. */
  network?: boolean;
  /** Pha được cấp (mặc định lập kế hoạch, thực thi, sửa, review). */
  phases?: Phase[];
}

export interface McpConfig {
  servers: Record<string, McpServerConfig>;
  /** Khóa = id agent, vai (`role`) hoặc id phòng; giá trị = id máy chủ. Rỗng = không agent nào có MCP. */
  grants: Record<string, string[]>;
}

export const MCP_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const DEFAULT_PHASES: Phase[] = ['plan', 'execute', 'revise', 'review'];
const here = path.dirname(fileURLToPath(import.meta.url));

/** Lý do máy chủ không dùng được (cấu hình thiếu/sai) — undefined = dùng được. */
export function serverProblem(id: string, s: McpServerConfig | undefined): string | undefined {
  if (!s) return `không có máy chủ MCP "${id}" trong mcp.servers`;
  if (!MCP_ID.test(id)) return `id máy chủ MCP "${id}" chỉ được chữ/số/_- (≤ 32 ký tự)`;
  if (s.builtin) return s.builtin === 'papers' ? undefined : `máy chủ dựng sẵn "${s.builtin}" không tồn tại`;
  if (!s.command) return `máy chủ MCP "${id}" thiếu command`;
  if (!s.tools?.length) return `máy chủ MCP "${id}" thiếu danh sách công cụ cho phép (tools)`;
  if (!s.pin) return `máy chủ MCP "${id}" chưa ghim mã băm công cụ (chạy: ccoding mcp pin ${id})`;
  return undefined;
}

/** Máy chủ MCP cấp cho một lượt gọi: theo agent/vai/phòng, pha, nhãn dữ liệu và quyền tra cứu web. */
export function grantedServers(mcp: McpConfig | undefined, who: { agentId: string; role?: string; department?: string }, phase: Phase, cls: Classification, webOn: boolean): string[] {
  if (!mcp) return [];
  const ids = new Set([who.agentId, who.role, who.department].filter((k): k is string => !!k).flatMap((k) => mcp.grants[k] ?? []));
  return [...ids].filter((id) => {
    const s = mcp.servers[id];
    if (serverProblem(id, s)) return false;
    if (!(s.classifications ?? ['public', 'internal']).includes(cls)) return false;
    if ((s.network ?? !!s.builtin) && !webOn) return false;
    return (s.phases ?? DEFAULT_PHASES).includes(phase);
  });
}

/** Công cụ của máy chủ, dạng tên Claude Code (`mcp__<id>__<công cụ>`). */
export function serverToolNames(id: string, s: McpServerConfig): string[] {
  const names = s.builtin === 'papers' ? papersTools.map((t) => t.name) : (s.tools ?? []);
  return names.map((t) => `mcp__${id}__${t}`);
}

/** Lệnh chạy máy chủ (dựng sẵn → node dist/mcp/<tên>.js; ngoài → node dist/mcp/proxy.js bọc lệnh gốc). */
export function serverLaunch(s: McpServerConfig, opts: { proxied?: boolean } = {}): { command: string; args: string[]; env: Record<string, string> } {
  const max = String(s.maxResultChars ?? 20_000);
  if (s.builtin) {
    const env: Record<string, string> = { CCODING_MCP_MAX: max };
    if (process.env.CCODING_OPENALEX_URL) env.CCODING_OPENALEX_URL = process.env.CCODING_OPENALEX_URL;
    return { command: process.execPath, args: [path.join(here, `${s.builtin}.js`)], env };
  }
  if (opts.proxied === false) return { command: s.command!, args: s.args ?? [], env: s.env ?? {} };
  const proxy: ProxyConfig = { command: s.command!, args: s.args, env: s.env, tools: s.tools, pin: s.pin, maxResultChars: s.maxResultChars };
  return { command: process.execPath, args: [path.join(here, 'proxy.js')], env: { CCODING_MCP_PROXY: JSON.stringify(proxy) } };
}

/** Ghi tệp `--mcp-config` tạm (trong data/runs/<nhiệm vụ>/mcp/) cho một lượt gọi; trả đường dẫn + công cụ được phép. */
export function writeMcpConfig(file: string, ids: string[], mcp: McpConfig): { config: string; tools: string[] } {
  const mcpServers = Object.fromEntries(ids.map((id) => [id, serverLaunch(mcp.servers[id])]));
  writeJsonAtomic(file, { mcpServers });
  return { config: file, tools: ids.flatMap((id) => serverToolNames(id, mcp.servers[id])) };
}

/** Khởi động máy chủ (không qua proxy), hỏi tools/list rồi tắt — để ghim mã băm (`ccoding mcp pin`). */
export function probeTools(launch: { command: string; args: string[]; env: Record<string, string> }, timeoutMs = 20_000): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, launch.args, { env: { ...process.env, ...launch.env }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Máy chủ MCP không trả lời tools/list trong ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    onLines(child.stdout!, (m) => {
      if (m.id === 1) child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
      if (m.id === 2) {
        clearTimeout(timer);
        child.kill();
        resolve(Array.isArray(m.result?.tools) ? (m.result!.tools as Array<{ name: string }>) : []);
      }
    });
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'ccoding', version: '1' } } })}\n`);
  });
}

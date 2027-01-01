import crypto from 'node:crypto';
import type { Readable, Writable } from 'node:stream';

/**
 * Khung MCP tối thiểu qua stdio (JSON-RPC 2.0, mỗi thông điệp một dòng) — không thêm phụ thuộc. Đủ cho máy chủ CHỈ ĐỌC của CCoding:
 * initialize, ping, tools/list, tools/call. Không có resources/prompts/sampling (agent không xin được gì ngoài công cụ đã khai).
 */

export const PROTOCOL_VERSION = '2025-06-18';

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
}

export interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** Đọc từng dòng JSON từ luồng; dòng hỏng bị bỏ qua (không làm chết máy chủ). */
export function onLines(input: Readable, fn: (msg: RpcMessage) => void): void {
  let buf = '';
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        fn(JSON.parse(line) as RpcMessage);
      } catch {
        /* dòng không phải JSON */
      }
    }
  });
}

export const send = (out: Writable, msg: RpcMessage): void => void out.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

/** Cắt kết quả công cụ (trần cỡ kết quả đi vào ngữ cảnh agent). */
export function capText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (CCoding cắt kết quả ở ${max} ký tự)` : text;
}

/** Mã băm định nghĩa công cụ (tên + mô tả + lược đồ) — ghim để phát hiện máy chủ đổi công cụ âm thầm ("rug pull"). */
export function toolsHash(tools: Array<{ name: string; description?: string; inputSchema?: unknown }>): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;
  const list = [...tools].sort((a, b) => a.name.localeCompare(b.name)).map((t) => canon({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? {} }));
  return crypto.createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 16);
}

/** Chạy máy chủ MCP trên stdin/stdout (hoặc luồng truyền vào — để test). Trả Promise kết thúc khi đầu vào đóng. */
export function serveStdio(info: { name: string; version: string }, tools: McpTool[], o: { maxResultChars?: number; input?: Readable; output?: Writable } = {}): Promise<void> {
  const input = o.input ?? process.stdin;
  const output = o.output ?? process.stdout;
  const max = o.maxResultChars ?? 20_000;
  const byName = new Map(tools.map((t) => [t.name, t]));
  onLines(input, (m) => {
    if (m.id === undefined || m.id === null || !m.method) return; // thông báo (initialized, cancelled…) — không trả lời
    const id = m.id;
    const reply = (result: Record<string, unknown>) => send(output, { id, result });
    switch (m.method) {
      case 'initialize':
        return reply({ protocolVersion: typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo: info });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
      case 'tools/call': {
        const name = String(m.params?.name ?? '');
        const tool = byName.get(name);
        if (!tool) return send(output, { id, error: { code: -32602, message: `Không có công cụ ${name}` } });
        const args = (m.params?.arguments ?? {}) as Record<string, unknown>;
        tool.run(args).then(
          (text) => reply({ content: [{ type: 'text', text: capText(text, max) }] }),
          (e: unknown) => reply({ content: [{ type: 'text', text: `Lỗi: ${e instanceof Error ? e.message : String(e)}`.slice(0, 2000) }], isError: true }),
        );
        return;
      }
      default:
        return send(output, { id, error: { code: -32601, message: `Không hỗ trợ ${m.method}` } });
    }
  });
  return new Promise((resolve) => input.on('end', () => resolve()));
}

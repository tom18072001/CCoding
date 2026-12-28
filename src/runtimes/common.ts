import type { RunRequest } from '../types.js';

/**
 * Ghép một khối prompt duy nhất: bối cảnh chung của nhiệm vụ (giống nhau giữa các agent → tận dụng cache tiền tố)
 * → hồ sơ vị trí → công việc của lượt gọi.
 */
export function combinedPrompt(req: Pick<RunRequest, 'system' | 'prompt' | 'context'>): string {
  const parts: string[] = [];
  if (req.context) parts.push(req.context);
  if (req.system) parts.push(`═══════════════════ VAI TRÒ CỦA BẠN ═══════════════════\n\n${req.system}`);
  parts.push(`${req.system || req.context ? '═══════════════════ CÔNG VIỆC ═══════════════════\n\n' : ''}${req.prompt}`);
  return parts.join('\n\n');
}

/** Nội dung user cho kiểu "split" (system riêng): bối cảnh chung + công việc. */
export function userPrompt(req: Pick<RunRequest, 'prompt' | 'context'>): string {
  return req.context ? `${req.context}\n\n═══════════════════ CÔNG VIỆC ═══════════════════\n\n${req.prompt}` : req.prompt;
}

/** Ghép tín hiệu hủy của người dùng với hạn thời gian. */
export function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const t = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, t]) : t;
}

/** Mã lỗi khi máy chủ đóng/reset kết nối (undici: `SocketError: other side closed` = UND_ERR_SOCKET). */
const DROPPED_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);

/**
 * fetch ném lỗi vì kết nối bị máy chủ đóng/reset TRƯỚC khi có phản hồi (chưa nhận header) — không tính hủy, hết giờ,
 * từ chối kết nối hay lỗi DNS. Lỗi giữa luồng (đã có header) không đi qua đây vì fetch đã trả Response.
 */
export function isDroppedBeforeResponse(e: unknown): boolean {
  const err = e as { name?: string; cause?: { code?: unknown; message?: unknown } } | undefined;
  if (err?.name !== 'TypeError' || !err.cause) return false;
  if (typeof err.cause.code === 'string' && DROPPED_CODES.has(err.cause.code)) return true;
  return /other side closed|socket hang up/i.test(String(err.cause.message ?? ''));
}

/** Chờ trước khi thử lại: đủ một vòng I/O để undici xử lý xong mọi socket mà máy chủ đã đóng cùng lúc. */
const RECONNECT_DELAY_MS = 100;

/**
 * POST tới API LLM; kết nối bị đóng/reset trước khi có byte phản hồi nào thì thử lại đúng MỘT lần.
 *
 * Ca hay gặp: socket keep-alive trong pool đã bị máy chủ (Bifrost, LiteLLM, Ollama…) đóng vì rảnh quá hạn, nhưng tiến trình
 * chưa kịp biết — vòng lặp sự kiện bị chặn (git đồng bộ, spawnSync) lâu hơn hạn keep-alive nên bộ hẹn giờ đóng socket của
 * undici chưa chạy. Yêu cầu ghi vào socket đó nhận RST/FIN, và undici không tự thử lại POST.
 * Lần thử lại đi sau khi undici đã bỏ socket hỏng (và các socket máy chủ đóng cùng lúc) khỏi pool, nên dùng kết nối mới
 * hoặc kết nối còn sống. Thường máy chủ chưa đọc yêu cầu; nếu nó đã xử lý rồi mới sập thì có thể tính thêm một lượt — vì
 * vậy chỉ thử một lần. `init.body` phải đọc lại được (chuỗi).
 */
export async function fetchRetryDropped(url: string, init: RequestInit, onRetry?: (reason: string) => void): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (e) {
    if (init.signal?.aborted || !isDroppedBeforeResponse(e)) throw e;
    const cause = (e as { cause?: { code?: unknown; message?: unknown } }).cause;
    onRetry?.(String(cause?.code ?? cause?.message ?? 'kết nối bị đóng'));
    await new Promise((r) => setTimeout(r, RECONNECT_DELAY_MS));
    return fetch(url, init);
  }
}

/** Đọc luồng Server-Sent Events từ fetch Response, trả về từng payload `data:`. */
export async function* sseData(res: Response, onChunk?: () => void): AsyncGenerator<string> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    onChunk?.();
    buf += decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  if (buf.startsWith('data:')) yield buf.slice(5).trim();
}

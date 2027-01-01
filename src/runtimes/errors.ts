import type { ErrorKind } from '../types.js';

/** Lỗi từ runtime kèm phân loại — bộ điều phối dựa vào đây để chuyển tài nguyên. */
export class RuntimeError extends Error {
  constructor(
    message: string,
    public kind: ErrorKind,
    public status?: number,
    /** Thời điểm (ms epoch) tài nguyên mở lại, nếu nhà cung cấp cho biết. */
    public retryAt?: number,
    /** Phần đã làm trước khi lỗi (vòng lặp công cụ dài): usage cộng dồn, thao tác công cụ — để vẫn ghi sổ token. */
    public partial?: { input: number; output: number; cacheRead: number; turns: number; toolCalls?: import('../types.js').ToolCallRecord[]; model?: string },
  ) {
    super(message);
    this.name = 'RuntimeError';
  }
}

const QUOTA_RE =
  /(usage limit|limit reached|quota|insufficient[_ ]?(quota|credit|balance|funds)|credit balance|out of credits|exceeded your|billing|exhausted|hết hạn mức|vượt hạn mức|weekly limit|monthly limit|daily limit|5-hour limit|plan limit)/i;
const RATE_RE = /(rate.?limit|too many requests|overloaded|slow down|try again later|capacity)/i;
const CONTEXT_RE = /(context (length|window)|maximum context|too many tokens|prompt is too long|input is too long|max_tokens.*exceed)/i;
const MODEL_RE = /(model[^\n]{0,40}(not found|does not exist|not supported|unavailable|invalid)|unknown model|no such model|no provider)/i;
const NET_RE = /(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|socket hang up|fetch failed|network|terminated|other side closed|connection (was )?(closed|reset|aborted|lost|refused)|upstream (connection|error|timeout|closed)|stream (closed|ended|error)|UND_ERR|premature close|bad gateway|service unavailable|gateway timeout|ECONNABORTED|wsasend|wsarecv)/i;

const LOGIN_RE = /(not logged in|log ?in required|please (log|sign) in|use \/login|sign in|No model configured|no api key|missing api key|unauthenticated|invalid (api )?key|authentication_error)/i;

/** Mã lỗi của nhà cung cấp gốc khi proxy (9router, Bifrost) bọc lại: "[claude/x] [429]: …", "status_code":429, "type":"rate_limit_error". */
export function upstreamStatus(text: string): number | undefined {
  const m = /\]\s*\[(\d{3})\]\s*:/.exec(text) ?? /\\?"status(?:_code)?\\?"\s*:\s*(4\d\d|5\d\d)/.exec(text);
  if (m) return Number(m[1]);
  if (/rate_limit_error/.test(text)) return 429;
  if (/overloaded_error/.test(text)) return 529;
  return undefined;
}

/** Phân loại lỗi từ mã HTTP + nội dung thông báo. */
export function classifyError(status: number | undefined, text: string): ErrorKind {
  const t = text ?? '';
  // proxy trả 5xx nhưng lỗi thật của nhà cung cấp là 429/401… → phân loại theo lỗi gốc
  const inner = upstreamStatus(t);
  if (inner && inner !== status && (status === undefined || status >= 500)) {
    if (inner === 429 || inner === 402 || inner === 401 || inner === 403 || inner === 529 || inner === 400 || inner === 404) return classifyError(inner, t.replace(/\]\s*\[\d{3}\]\s*:/g, ']:'));
  }
  if (LOGIN_RE.test(t) && !QUOTA_RE.test(t) && (!status || status === 401 || status === 403 || status === 400)) return 'auth';
  if (status === 402) return 'quota';
  if (status === 401 || status === 403) return QUOTA_RE.test(t) ? 'quota' : 'auth';
  if (status === 429) return QUOTA_RE.test(t) && !/per minute|rpm|tpm/i.test(t) ? 'quota' : 'rate';
  if (status === 408) return 'timeout';
  if (status && status >= 500) {
    if (QUOTA_RE.test(t)) return 'quota';
    if (MODEL_RE.test(t)) return 'model';
    if (RATE_RE.test(t) && status === 529) return 'rate';
    return 'transient';
  }
  if (status === 400 || status === 404 || status === 422 || status === 413) {
    if (CONTEXT_RE.test(t) || status === 413) return 'context';
    if (MODEL_RE.test(t) || status === 404) return 'model';
    if (QUOTA_RE.test(t)) return 'quota';
    return 'fatal';
  }
  if (/TimeoutError|timed? ?out|hết thời gian/i.test(t)) return 'timeout';
  if (QUOTA_RE.test(t)) return 'quota';
  if (RATE_RE.test(t)) return 'rate';
  if (NET_RE.test(t)) return 'transient';
  if (CONTEXT_RE.test(t)) return 'context';
  return 'fatal';
}

/** Những loại lỗi nên thử sang runtime/model khác thay vì báo lỗi ngay (kể cả phản hồi rỗng từ nhà cung cấp). */
export function shouldFailover(kind: ErrorKind): boolean {
  return kind !== 'fatal';
}

/** Đọc thời điểm mở lại từ header Retry-After hoặc nội dung thông báo (vd. "usage limit reached|1730000000"). */
export function parseRetryAt(headers: Headers | undefined, text: string, now = Date.now()): number | undefined {
  const ra = headers?.get('retry-after');
  if (ra) {
    const sec = Number(ra);
    if (Number.isFinite(sec)) return now + sec * 1000;
    const d = Date.parse(ra);
    if (Number.isFinite(d)) return d;
  }
  const reset = headers?.get('x-ratelimit-reset-requests') ?? headers?.get('x-ratelimit-reset-tokens') ?? headers?.get('anthropic-ratelimit-unified-reset');
  if (reset) {
    const n = Number(reset);
    if (Number.isFinite(n) && n > 1e9) return n < 1e12 ? n * 1000 : n;
    const m = /^(\d+(?:\.\d+)?)s$/.exec(reset);
    if (m) return now + Number(m[1]) * 1000;
  }
  const epoch = /\|(\d{10})\b/.exec(text) ?? /reset[^0-9]{0,20}(\d{10})\b/i.exec(text);
  if (epoch) return Number(epoch[1]) * 1000;
  const iso = /(?:reset|resets|available)[^0-9]{0,20}(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)/i.exec(text);
  if (iso && Number.isFinite(Date.parse(iso[1]))) return Date.parse(iso[1]);
  // 9router: "(reset after 1h23m4s)" / "reset after 42s"
  const ra2 = /reset (?:after|in)\s+((?:\d+(?:\.\d+)?\s*(?:ms|h|m|s)\s*)+)/i.exec(text);
  if (ra2) {
    let ms = 0;
    for (const [, n, u] of ra2[1].matchAll(/(\d+(?:\.\d+)?)\s*(ms|h|m|s)/gi)) ms += Number(n) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as Record<string, number>)[u.toLowerCase()];
    if (ms > 0) return now + ms;
  }
  const mins = /(?:in|after|sau)\s+(\d+)\s*(?:minutes?|mins?|phút)/i.exec(text);
  if (mins) return now + Number(mins[1]) * 60_000;
  const hours = /(?:in|after|sau)\s+(\d+)\s*(?:hours?|giờ)/i.exec(text);
  if (hours) return now + Number(hours[1]) * 3_600_000;
  return resetClockAt(text, now);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Độ lệch (ms) giờ treo tường của múi giờ `tz` so với UTC tại thời điểm `at`; múi giờ lạ → undefined. */
function tzOffset(tz: string | undefined, at: number): number | undefined {
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - Math.floor(at / 1000) * 1000;
  } catch {
    return undefined;
  }
}

/**
 * Giờ mở lại dạng giờ treo tường: "resets 5:10pm (Asia/Bangkok)", "resets Jan 3, 5pm (Asia/Bangkok)" — claude-cli chạm hạn mức gói.
 * Múi giờ trong ngoặc, không có thì múi giờ máy; giờ đã qua (so với `now`) thì là ngày hôm sau. Thiếu phút và am/pm thì không đoán.
 */
export function resetClockAt(text: string, now = Date.now()): number | undefined {
  const m = /\bresets?\s+(?:at\s+)?(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?(?!\d)\s*(?:\(([\w+\-/]+)\))?/i.exec(text);
  if (!m || (!m[4] && !m[5])) return undefined;
  let hour = Number(m[3]);
  const minute = Number(m[4] ?? 0);
  const ampm = m[5]?.toLowerCase().replace(/\./g, '');
  if (hour > 23 || minute > 59 || (ampm && (hour < 1 || hour > 12))) return undefined;
  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;
  const month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
  if (m[1] && month < 0) return undefined;
  const tz = m[6];
  const off = tzOffset(tz, now) ?? tzOffset(undefined, now);
  if (off === undefined) return undefined;
  const wall = new Date(now + off); // giờ treo tường "bây giờ" ở múi giờ đó, đọc bằng getUTC*
  const year = wall.getUTCFullYear();
  const at = (y: number, mo: number, d: number) => {
    const guess = Date.UTC(y, mo, d, hour, minute) - off;
    return Date.UTC(y, mo, d, hour, minute) - (tzOffset(tz, guess) ?? off); // chỉnh lại nếu qua mốc đổi giờ
  };
  let t: number;
  if (month >= 0) {
    t = at(year, month, Number(m[2]));
    if (t < now - 86_400_000) t = at(year + 1, month, Number(m[2]));
  } else {
    t = at(year, wall.getUTCMonth(), wall.getUTCDate());
    if (t <= now) t = at(year, wall.getUTCMonth(), wall.getUTCDate() + 1);
  }
  return t;
}

/** Đầu ra ngắn chỉ chứa thông báo hết hạn mức (một số proxy trả 200 kèm câu này). */
export function looksLikeLimitMessage(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length < 400 && QUOTA_RE.test(t) && !/##\s/.test(t);
}

/** Chuẩn hóa mọi lỗi ném ra từ runtime thành RuntimeError. */
export function toRuntimeError(e: unknown): RuntimeError {
  if (e instanceof RuntimeError) return e;
  const err = e as Error & { cause?: { code?: string; message?: string } };
  const msg = `${err?.name === 'TimeoutError' ? 'TimeoutError: ' : ''}${err?.message ?? String(e)}${err?.cause?.code ? ` (${err.cause.code})` : err?.cause?.message ? ` (${err.cause.message})` : ''}`;
  const m = /\b([1-5]\d{2})\b:/.exec(msg);
  const status = m ? Number(m[1]) : undefined;
  return new RuntimeError(msg, classifyError(status, msg), status, parseRetryAt(undefined, msg));
}

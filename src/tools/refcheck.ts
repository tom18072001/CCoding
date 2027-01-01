import { assertPublicUrl } from './web.js';
import { normRef } from '../evidence.js';

/**
 * CCoding tự kiểm DOI/URL trong sản phẩm (chủ yếu Phòng Nghiên cứu) — tất định, không gọi model:
 *   DOI → API handle của doi.org (`/api/handles/<doi>`: responseCode 1 = có, 100 = không có) — nguồn gốc của mọi DOI
 *   URL → GET (theo chuyển hướng, chỉ đọc header) — 2xx/3xx = có, 404/410 = không có; 401/403/429/5xx, lỗi mạng = chưa rõ
 * "Chưa rõ" không ghi kết quả (không phạt agent vì trang chặn bot). Chỉ chạy khi nhãn dữ liệu cho phép tra cứu ngoài.
 */

const doiBase = () => (process.env.CCODING_DOI_URL ?? 'https://doi.org').replace(/\/$/, '');
const UA = 'Mozilla/5.0 (compatible; CCodingOffice/0.2; reference checker)';

export interface RefCandidate {
  ref: string;
  kind: 'doi' | 'url';
}

/** DOI và URL trong văn bản (đã chuẩn hóa, DOI dạng `doi.org/…` tính là DOI), tối đa `limit`. */
export function extractRefs(text: string, limit = 40): RefCandidate[] {
  const out = new Map<string, RefCandidate>();
  for (const m of text.matchAll(/(?:https?:\/\/(?:dx\.)?doi\.org\/|\bdoi:\s*|\b)(10\.\d{4,9}\/[^\s<>"'`|)\]]+)/gi)) {
    const ref = normRef(m[1]);
    if (!out.has(ref)) out.set(ref, { ref, kind: 'doi' });
  }
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`|)\]]+/gi)) {
    if (/^https?:\/\/(?:dx\.)?doi\.org\//i.test(m[0])) continue;
    const raw = m[0].replace(/[).,;:'"`>]+$/, '');
    // URL mang tham số định danh (mã phiên, khóa, email) thì không gửi lại cho chủ trang
    if (/[?&#](?:[^=&#]*(?:token|session|sid|key|auth|sig|signature|password|code)[^=&#]*)=|[?&#][^#]*@/i.test(raw) || /\/\/[^/]*@/.test(raw)) continue;
    const ref = normRef(raw);
    if (!out.has(ref)) out.set(ref, { ref: raw, kind: 'url' });
  }
  return [...out.values()].slice(0, limit);
}

/** Kết quả một lần kiểm: true/false = chắc chắn có/không; undefined = chưa rõ (không ghi). */
export async function checkRef(c: RefCandidate, signal?: AbortSignal): Promise<{ ok?: boolean; status?: number }> {
  const t = AbortSignal.timeout(10_000);
  const sig = signal ? AbortSignal.any([signal, t]) : t;
  try {
    if (c.kind === 'doi') {
      const res = await fetch(`${doiBase()}/api/handles/${encodeURIComponent(c.ref)}`, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: sig });
      const j = (await res.json().catch(() => ({}))) as { responseCode?: number };
      if (j.responseCode === 1) return { ok: true, status: res.status };
      if (j.responseCode === 100 || res.status === 404) return { ok: false, status: res.status };
      return { status: res.status };
    }
    let cur = c.ref;
    for (let hop = 0; hop < 5; hop++) {
      const u = await assertPublicUrl(cur);
      const res = await fetch(u, { redirect: 'manual', headers: { 'user-agent': UA, accept: 'text/html,application/pdf,*/*;q=0.5' }, signal: sig });
      await res.body?.cancel().catch(() => undefined);
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        cur = new URL(res.headers.get('location')!, u).toString();
        continue;
      }
      if (res.status < 300) return { ok: true, status: res.status };
      if (res.status === 404 || res.status === 410) return { ok: false, status: res.status };
      return { status: res.status };
    }
    return {};
  } catch {
    return {};
  }
}

/** Kiểm nhiều nguồn, tối đa `concurrency` cùng lúc. Chỉ trả nguồn có kết quả chắc chắn. */
export async function checkRefs(list: RefCandidate[], opts: { concurrency?: number; signal?: AbortSignal } = {}): Promise<Array<RefCandidate & { ok: boolean; status?: number }>> {
  const out: Array<RefCandidate & { ok: boolean; status?: number }> = [];
  let i = 0;
  const worker = async () => {
    while (i < list.length && !opts.signal?.aborted) {
      const c = list[i++];
      const r = await checkRef(c, opts.signal);
      if (r.ok !== undefined) out.push({ ...c, ok: r.ok, status: r.status });
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 4, list.length) }, worker));
  return out;
}

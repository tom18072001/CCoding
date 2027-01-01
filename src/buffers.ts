import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from './util/frontmatter.js';
import { writeText } from './util/fsx.js';
import { redact } from './util/redact.js';
import type { Phase } from './types.js';

/**
 * Bộ đệm (buffer) — chỉ dẫn thường trực của giám đốc theo lĩnh vực, nạp vào MỌI nhiệm vụ của phòng mà không phải nhắc lại.
 *
 * Mỗi bộ đệm là một tệp Markdown trong `buffers/` (frontmatter + các mục `##`). Hai tầng, đúng thứ tự tin cậy:
 *  1. `checks` (frontmatter) — kiểm tra MÁY trên sản phẩm của từng hạng mục, CCoding tự chạy trước review. Lỗi mức "major"
 *     buộc sửa dù reviewer nói gì (luật bằng mã, LLM chỉ đề xuất).
 *  2. Văn xuôi (các mục `##`) — đưa vào prompt theo pha, chỉ mục cần cho pha đó, có trần độ dài.
 * Mỗi lỗi lặp lại nên thành một `check` trước; chỉ khi không kiểm được bằng máy mới thêm một dòng "Bài học".
 */

export type BufferSeverity = 'major' | 'minor';

export interface BufferCheck {
  id: string;
  label: string;
  message: string;
  severity: BufferSeverity;
  /** Văn bản PHẢI khớp. */
  require?: string;
  /** Văn bản KHÔNG được khớp. */
  forbid?: string;
  /** Mỗi dòng liệt kê (-, *, 1.) trong mục có tiêu đề khớp `section` phải khớp `each`. */
  section?: string;
  each?: string;
  flags: string;
  /** Chỉ áp dụng khi tiêu đề + mô tả hạng mục khớp (không phân biệt hoa thường). */
  when?: string;
  /** Chỉ áp dụng khi người làm hạng mục chạy được lệnh trong nhiệm vụ này. */
  runners?: boolean;
  /**
   * Bỏ qua khi đã có bằng chứng chạy thật: dự án có lệnh kiểm tra do CCoding tự chạy, hoặc người làm đã chạy lệnh kiểm tra
   * (test/typecheck/lint/build) qua công cụ. Dùng cho kiểm tra đòi báo cáo "nói" về kiểm chứng — bằng chứng máy hơn lời khai.
   */
  unlessVerified?: boolean;
  /**
   * Chạy trên gì: `report` (mặc định) — văn bản báo cáo bàn giao của hạng mục (lời khai); `diff` — các dòng THÊM trong diff của
   * worktree nhiệm vụ so với commit gốc (gồm tệp mới chưa theo dõi, bỏ `.ccoding/`), tức là chính mã/tệp agent để lại;
   * `final` — báo cáo tổng hợp của phòng (`<phòng>-FINAL.md`) lúc nghiệm thu: máy kiểm mục "Định nghĩa xong" và tự ghi tiêu chí đó.
   */
  on: 'report' | 'diff' | 'final';
  /** Chỉ với `on: diff` — chỉ xét tệp có đường dẫn khớp biểu thức này (không phân biệt hoa thường), vd. `\.(test|spec)\.`. */
  paths?: string;
  /**
   * Mẫu chứng minh kiểm tra bắt đúng lỗi: `fail` — mỗi mẫu PHẢI bị kiểm tra bắt (thường là lỗi thật đã xảy ra, đã che);
   * `pass` — mỗi mẫu KHÔNG được bị bắt. Với `on: diff`, mẫu là nội dung dòng thêm; dòng đầu `# file: <đường dẫn>` đặt tên tệp.
   * Mẫu sai thì bộ đệm không lưu được và `ccoding buffer lint` báo lỗi.
   */
  fixtures?: { fail: string[]; pass: string[] };
  /** Số thứ tự chỉ dẫn trong mục "Chỉ dẫn bắt buộc" mà kiểm tra này cưỡng chế (bảng luật ↔ cơ chế). */
  rule?: number;
  /** Kiểm tra mới: trước ngày này (YYYY-MM-DD) mức `major` chỉ tính là `minor` — chạy thử để xem dương tính giả rồi mới chặn. */
  majorFrom?: string;
  /** Ngoại lệ có thời hạn: tới hết ngày `until` kiểm tra bị bỏ qua. Bắt buộc có lý do và người duyệt; hết hạn thì tự chạy lại. */
  waive?: { reason: string; until: string; by: string };
}

export interface BufferDef {
  id: string;
  name: string;
  /** Id phòng ban được áp; "*" = mọi phòng. */
  applies: string[];
  updated?: string;
  checks: BufferCheck[];
  body: string;
  file: string;
  /** Chỉ dẫn bắt buộc (theo số) đã được mã NGOÀI bộ đệm cưỡng chế, vd. `{ 7: "chính sách lệnh chặn git push" }` — cho bảng luật ↔ cơ chế. */
  enforced?: Record<number, string>;
  /** repo: bản mặc định trong `buffers/` (theo git) · local: bản Tom sửa trên máy trong `data/buffers/` (đè bản repo cùng id). */
  source: 'repo' | 'local';
  /** Bản repo bị bản local đè (để khôi phục mặc định). */
  repoFile?: string;
}

export interface BufferFinding {
  check: string;
  label: string;
  severity: BufferSeverity;
  message: string;
  /** Trích đoạn gây lỗi (đã cắt ngắn). */
  sample?: string;
}

export const SECTION = {
  context: 'Bối cảnh thường trực',
  rules: 'Chỉ dẫn bắt buộc',
  sizing: 'Định cỡ & loại việc',
  done: 'Định nghĩa xong',
  lessons: 'Bài học',
  signals: 'Nhận diện',
} as const;

/** Mục văn xuôi đưa vào từng pha — pha nào chỉ nhận phần nó cần (ngữ cảnh ít mà đủ tín hiệu). */
export const SECTIONS_BY_PHASE: Record<Phase, string[]> = {
  route: [SECTION.signals],
  plan: [SECTION.context, SECTION.rules, SECTION.sizing, SECTION.done, SECTION.lessons],
  discuss: [SECTION.rules],
  finalize: [SECTION.rules, SECTION.sizing],
  // thực thi: mỗi vòng công cụ gửi lại phần nền → chỉ phần người làm cần (bối cảnh rộng đã nằm trong kế hoạch của trưởng phòng)
  execute: [SECTION.rules, SECTION.done, SECTION.lessons],
  revise: [SECTION.rules, SECTION.done],
  review: [SECTION.rules, SECTION.done, SECTION.lessons],
  synthesize: [SECTION.rules, SECTION.done],
  accept: [SECTION.done],
};

/** Trần ký tự của phần bộ đệm trong một lượt gọi (cộng mọi bộ đệm áp dụng). */
export const BUFFER_MAX_CHARS: Record<Phase, number> = { route: 600, plan: 9000, discuss: 1800, finalize: 4000, execute: 5000, revise: 3500, review: 4500, synthesize: 3500, accept: 2500 };
/** Bộ đệm dài hơn mức này bị cảnh báo khi nạp: văn xuôi là tầng mỏng nhất — dồn sang `checks` hoặc rút gọn. */
export const BUFFER_WARN_CHARS = 9000;

const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).filter(Boolean) : typeof v === 'string' && v ? v.split(/[,\s]+/).filter(Boolean) : []);

function compile(src: string, flags: string, where: string): RegExp {
  try {
    return new RegExp(src, flags);
  } catch (e) {
    throw new Error(`${where}: biểu thức chính quy lỗi — ${(e as Error).message}`);
  }
}

function parseCheck(raw: unknown, file: string, i: number): BufferCheck {
  const r = (raw ?? {}) as Record<string, unknown>;
  const id = String(r.id ?? `check-${i + 1}`);
  const where = `${file}: checks[${id}]`;
  if (!ID_RE.test(id)) throw new Error(`${where}: id chỉ gồm chữ thường, số, gạch ngang`);
  const flags = [...new Set(String(r.flags ?? '').replace(/[^imsu]/g, '') + 'm')].join('');
  const str = (k: string) => (r[k] === undefined || r[k] === null || r[k] === '' ? undefined : String(r[k]));
  const c: BufferCheck = {
    id,
    label: String(r.label ?? id),
    message: String(r.message ?? r.label ?? id),
    severity: r.severity === 'major' ? 'major' : 'minor',
    require: str('require'),
    forbid: str('forbid'),
    section: str('section'),
    each: str('each'),
    flags,
    when: str('when'),
    runners: r.runners === true,
    unlessVerified: r.unlessVerified === true,
    on: r.on === 'diff' || r.on === 'final' ? r.on : 'report',
    paths: str('paths'),
  };
  if (r.on !== undefined && r.on !== 'report' && r.on !== 'diff' && r.on !== 'final') throw new Error(`${where}: on chỉ nhận report, diff hoặc final`);
  const kinds = [c.require, c.forbid, c.section || c.each].filter(Boolean).length;
  if (kinds !== 1) throw new Error(`${where}: cần đúng một kiểu kiểm tra — require, forbid, hoặc section + each`);
  if (!!c.section !== !!c.each) throw new Error(`${where}: section và each phải đi cùng nhau`);
  if (c.on === 'diff' && c.section) throw new Error(`${where}: section + each chỉ dùng cho báo cáo (on: report hoặc final)`);
  if (c.on === 'final' && (c.runners || c.unlessVerified)) throw new Error(`${where}: runners/unlessVerified chỉ dùng cho báo cáo hạng mục (on: report)`);
  if (c.paths && c.on !== 'diff') throw new Error(`${where}: paths chỉ dùng với on: diff`);
  for (const k of ['require', 'forbid', 'section', 'each'] as const) if (c[k]) compile(c[k]!, flags, `${where}.${k}`);
  if (c.when) compile(c.when, 'i', `${where}.when`);
  if (c.paths) compile(c.paths, 'i', `${where}.paths`);
  if (r.fixtures !== undefined) {
    const fx = (r.fixtures ?? {}) as Record<string, unknown>;
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : v === undefined || v === null ? [] : [String(v)]);
    c.fixtures = { fail: list(fx.fail), pass: list(fx.pass) };
    if (!c.fixtures.fail.length) throw new Error(`${where}: fixtures cần ít nhất một mẫu fail (lỗi mà kiểm tra phải bắt)`);
  }
  if (r.rule !== undefined) {
    const n = Number(r.rule);
    if (!Number.isInteger(n) || n < 1) throw new Error(`${where}: rule là số thứ tự chỉ dẫn (1, 2, …)`);
    c.rule = n;
  }
  const day = (v: unknown, k: string) => {
    const s = String(v ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw new Error(`${where}: ${k} phải là ngày YYYY-MM-DD`);
    return s;
  };
  if (r.majorFrom !== undefined) c.majorFrom = day(r.majorFrom, 'majorFrom');
  if (r.waive !== undefined) {
    const w = (r.waive ?? {}) as Record<string, unknown>;
    const reason = String(w.reason ?? '').trim();
    const by = String(w.by ?? '').trim();
    if (!reason || !by) throw new Error(`${where}: ngoại lệ (waive) cần reason (lý do) và by (người duyệt)`);
    c.waive = { reason, by, until: day(w.until, 'waive.until') };
  }
  return c;
}

const today = (now: Date) => now.toISOString().slice(0, 10);

/** Ngoại lệ còn hiệu lực tới hết ngày `until`. */
export function isWaived(c: BufferCheck, now = new Date()): boolean {
  return !!c.waive && today(now) <= c.waive.until;
}

/** Mức thực tế hôm nay: kiểm tra `major` còn trong thời gian chạy thử (`majorFrom`) chỉ tính `minor`. */
export function effectiveSeverity(c: BufferCheck, now = new Date()): BufferSeverity {
  return c.severity === 'major' && c.majorFrom && today(now) < c.majorFrom ? 'minor' : c.severity;
}

export function parseBuffer(file: string, text: string): BufferDef {
  const { data, body } = parseFrontmatter<Record<string, unknown>>(text, file);
  const id = String(data.id ?? path.basename(file, '.md'));
  if (!ID_RE.test(id)) throw new Error(`${file}: id bộ đệm "${id}" không hợp lệ`);
  const applies = arr(data.applies);
  if (!applies.length) throw new Error(`${file}: thiếu "applies" (id phòng ban, hoặc "*" cho mọi phòng)`);
  const rawChecks = Array.isArray(data.checks) ? data.checks : data.checks ? [data.checks] : [];
  const checks = rawChecks.map((c, i) => parseCheck(c, file, i));
  const ids = new Set<string>();
  for (const c of checks) {
    if (ids.has(c.id)) throw new Error(`${file}: trùng id kiểm tra "${c.id}"`);
    ids.add(c.id);
  }
  let enforced: Record<number, string> | undefined;
  if (data.enforced !== undefined) {
    if (!data.enforced || typeof data.enforced !== 'object' || Array.isArray(data.enforced)) throw new Error(`${file}: enforced là bảng số chỉ dẫn → cơ chế`);
    enforced = {};
    for (const [k, v] of Object.entries(data.enforced as Record<string, unknown>)) {
      const n = Number(k);
      if (!Number.isInteger(n) || n < 1 || !String(v ?? '').trim()) throw new Error(`${file}: enforced.${k} cần số chỉ dẫn và mô tả cơ chế`);
      enforced[n] = String(v).trim();
    }
  }
  return { id, name: String(data.name ?? id), applies, updated: data.updated ? String(data.updated) : undefined, checks, enforced, body, file, source: 'repo' };
}

function mdFiles(dir: string | undefined): string[] {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md') && !/^readme\.md$/i.test(e.name) && !e.name.startsWith('_'))
    .map((e) => path.join(dir, e.name))
    .sort();
}

/**
 * Nạp bộ đệm: bản mặc định trong `dir` (repo), rồi bản sửa trên máy trong `localDir` (`data/buffers`) đè theo id.
 * Bỏ qua README.md và tệp bắt đầu bằng "_". Tệp lỗi không chặn tệp khác (báo trong `errors`).
 */
export function loadBuffers(dir: string, localDir?: string): { buffers: BufferDef[]; errors: string[]; warnings: string[] } {
  const byId = new Map<string, BufferDef>();
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const [src, list] of [['repo', mdFiles(dir)], ['local', mdFiles(localDir)]] as const) {
    const seen = new Set<string>();
    for (const f of list) {
      try {
        const b = parseBuffer(f, fs.readFileSync(f, 'utf8'));
        if (seen.has(b.id)) {
          errors.push(`${f}: trùng id bộ đệm "${b.id}"`);
          continue;
        }
        seen.add(b.id);
        if (src === 'local') {
          b.source = 'local';
          b.repoFile = byId.get(b.id)?.file;
        }
        byId.set(b.id, b);
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
  }
  const buffers = [...byId.values()];
  const now = new Date();
  for (const b of buffers) {
    // mẫu fixture sai = biểu thức không bắt đúng lỗi nó hứa bắt — vẫn nạp (không chặn máy chủ) nhưng báo lỗi
    errors.push(...checkFixtures(b));
    for (const c of b.checks) if (c.waive && !isWaived(c, now)) warnings.push(`Bộ đệm ${b.id}: ngoại lệ của kiểm tra ${c.id} đã hết hạn ${c.waive.until} — kiểm tra chạy lại; xóa khối waive hoặc gia hạn`);
  }
  for (const b of buffers)
    if (b.body.length > BUFFER_WARN_CHARS) warnings.push(`Bộ đệm ${b.id}: ${b.body.length.toLocaleString('vi-VN')} ký tự văn xuôi (> ${BUFFER_WARN_CHARS.toLocaleString('vi-VN')}) — chuyển bớt sang checks hoặc rút gọn`);
  return { buffers, errors, warnings };
}

/** Trần kích thước một tệp bộ đệm (ký tự). */
export const BUFFER_MAX_FILE_CHARS = 30_000;

/**
 * Kiểm tra văn bản bộ đệm trước khi lưu: cú pháp, phòng áp dụng tồn tại, không có dấu hiệu khóa bí mật / dữ liệu cá nhân
 * (bộ đệm đi vào prompt của MỌI nhiệm vụ của phòng, kể cả runtime bên ngoài). Ném lỗi tiếng Việt khi không đạt.
 */
export function validateBufferText(id: string, text: string, knownDepts: Iterable<string>): BufferDef {
  if (!ID_RE.test(id)) throw new Error(`Id bộ đệm "${id}" không hợp lệ (chữ thường, số, gạch ngang)`);
  const src = String(text ?? '').replace(/\r\n/g, '\n');
  if (!src.trim()) throw new Error('Bộ đệm rỗng');
  if (src.length > BUFFER_MAX_FILE_CHARS) throw new Error(`Bộ đệm dài ${src.length.toLocaleString('vi-VN')} ký tự (tối đa ${BUFFER_MAX_FILE_CHARS.toLocaleString('vi-VN')})`);
  if (redact(src, { secrets: true, pii: false }) !== src) throw new Error('Bộ đệm có chuỗi giống khóa bí mật/token — bỏ đi rồi lưu lại');
  if (redact(src, { secrets: false, pii: true }) !== src) throw new Error('Bộ đệm có dấu hiệu dữ liệu cá nhân (email, số điện thoại, CCCD, số thẻ) — bỏ đi rồi lưu lại');
  const b = parseBuffer(`${id}.md`, src);
  if (b.id !== id) throw new Error(`Id trong frontmatter ("${b.id}") khác id bộ đệm ("${id}")`);
  const depts = new Set(knownDepts);
  const bad = b.applies.filter((d) => d !== '*' && !depts.has(d));
  if (bad.length) throw new Error(`Phòng không tồn tại: ${bad.join(', ')}`);
  const fx = checkFixtures(b);
  if (fx.length) throw new Error(`Mẫu fixture không khớp kiểm tra — ${fx.join('; ')}`);
  return b;
}

/** Lưu bản sửa trên máy của một bộ đệm vào `localDir/<id>.md` (sau khi kiểm tra). Trả về đường dẫn tệp. */
export function saveLocalBuffer(localDir: string, id: string, text: string, knownDepts: Iterable<string>): string {
  validateBufferText(id, text, knownDepts);
  const file = path.join(localDir, `${id}.md`);
  writeText(file, String(text).replace(/\r\n/g, '\n').replace(/\s*$/, '\n'));
  return file;
}

/** Bỏ bản sửa trên máy (quay về bản mặc định trong repo). Trả về true nếu có tệp bị xóa. */
export function removeLocalBuffer(localDir: string, id: string): boolean {
  if (!ID_RE.test(id)) return false;
  const file = path.join(localDir, `${id}.md`);
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  return true;
}

/** Bộ đệm áp cho một phòng: bộ đệm chung ("*") trước, bộ đệm riêng của phòng sau. */
export function buffersFor(all: Iterable<BufferDef>, deptId: string | undefined): BufferDef[] {
  const list = [...all];
  return [...list.filter((b) => b.applies.includes('*')), ...list.filter((b) => !!deptId && b.applies.includes(deptId) && !b.applies.includes('*'))];
}

/** Lấy một mục "## Tiêu đề" của thân bộ đệm (không kể tiêu đề). */
export function bufferSection(body: string, title: string): string {
  const esc = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^##\\s+${esc}[^\\n]*\\n([\\s\\S]*?)(?=^##\\s|$(?![\\s\\S]))`, 'm').exec(body);
  // bỏ chú thích HTML (hướng dẫn cho người sửa tệp, không gửi cho model)
  return m ? m[1].replace(/<!--[\s\S]*?-->/g, '').trim() : '';
}

/**
 * Khối bộ đệm cho một pha. Đặt ĐẦU phần bối cảnh chung của lượt gọi: giống nhau giữa các agent và giữa các nhiệm vụ
 * cùng phòng → runtime có cache tiền tố dùng lại được. Rỗng khi không có bộ đệm/mục nào cho pha.
 */
export function bufferBlock(list: BufferDef[], phase: Phase): string {
  const titles = SECTIONS_BY_PHASE[phase];
  const parts: string[] = [];
  for (const b of list) {
    const secs = titles.map((t) => [t, bufferSection(b.body, t)] as const).filter(([, s]) => s);
    if (secs.length) parts.push(`### ${b.name}\n${secs.map(([t, s]) => `#### ${t}\n${s}`).join('\n\n')}`);
  }
  if (!parts.length) return '';
  let text = parts.join('\n\n');
  const max = BUFFER_MAX_CHARS[phase];
  if (text.length > max) text = `${text.slice(0, max)}…\n_(bộ đệm đã rút gọn theo trần của pha)_`;
  if (phase === 'route') return text;
  return `# Bộ đệm — chỉ dẫn thường trực của giám đốc
Áp dụng cho mọi nhiệm vụ của phòng, không cần nhắc lại trong đề bài. Khi mâu thuẫn: quy tắc an toàn & dữ liệu > yêu cầu của nhiệm vụ và chỉ dẫn bổ sung > bộ đệm > hồ sơ vị trí.

${text}

---

`;
}

/** Dòng "Nhận diện" của từng phòng cho pha định tuyến. */
export function routeSignals(all: Iterable<BufferDef>, deptId: string): string {
  return buffersFor(all, deptId)
    .filter((b) => !b.applies.includes('*'))
    .map((b) => bufferSection(b.body, SECTION.signals).replace(/\s*\n\s*/g, ' '))
    .filter(Boolean)
    .join(' ')
    .slice(0, BUFFER_MAX_CHARS.route);
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\S/;
const clip = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Các dòng liệt kê trong mục có tiêu đề khớp `heading` (tới tiêu đề cùng cấp hoặc cao hơn). */
function listItemsUnder(text: string, heading: RegExp): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let level = 0;
  for (const line of lines) {
    const h = /^(#{1,6})\s/.exec(line);
    if (h) {
      if (level && h[1].length <= level) level = 0;
      heading.lastIndex = 0;
      if (!level && heading.test(line)) level = h[1].length;
      continue;
    }
    if (level && LIST_ITEM.test(line)) out.push(line.trim());
  }
  return out;
}

export interface LintTarget {
  title: string;
  description?: string;
  /** Người làm hạng mục chạy được lệnh trong nhiệm vụ này. */
  canRun?: boolean;
  /** Đã có bằng chứng chạy thật cho hạng mục (lệnh kiểm tra của dự án, hoặc người làm đã chạy lệnh kiểm tra). */
  verified?: boolean;
}

/** Kiểm tra có áp cho hạng mục này không (loại nguồn, ngoại lệ, người làm chạy được lệnh, đã có bằng chứng, `when`). */
function applies(c: BufferCheck, on: BufferCheck['on'], target: LintTarget, now: Date): boolean {
  if (c.on !== on) return false;
  if (isWaived(c, now)) return false;
  if (c.runners && !target.canRun) return false;
  if (c.unlessVerified && target.verified) return false;
  if (c.when && !new RegExp(c.when, 'i').test(`${target.title}\n${target.description ?? ''}`)) return false;
  return true;
}

const findingBase = (c: BufferCheck, now: Date) => ({ check: c.id, label: c.label, severity: effectiveSeverity(c, now), message: c.message });

/** Kiểm tra máy của bộ đệm trên BÁO CÁO bàn giao của một hạng mục (các kiểm tra `on: report`). Tất định, không gọi model. */
export function lintOutput(text: string, checks: BufferCheck[], target: LintTarget, now = new Date()): BufferFinding[] {
  return lintText(text, checks, 'report', target, now);
}

/**
 * Kiểm tra máy của bộ đệm trên BÁO CÁO TỔNG HỢP của một phòng (các kiểm tra `on: final`, vd. đủ các mục "Định nghĩa xong"). Chạy lúc
 * nghiệm thu; `target` là tiêu đề + đề bài của nhiệm vụ. Tất định, không gọi model.
 */
export function lintFinal(text: string, checks: BufferCheck[], target: LintTarget, now = new Date()): BufferFinding[] {
  return lintText(text, checks, 'final', target, now);
}

/** Các kiểm tra `on` nào áp cho mục tiêu này hôm nay (bỏ kiểm tra đang miễn, `when` không khớp…). */
export function applicableChecks(checks: BufferCheck[], on: BufferCheck['on'], target: LintTarget, now = new Date()): BufferCheck[] {
  return checks.filter((c) => applies(c, on, target, now));
}

function lintText(text: string, checks: BufferCheck[], on: 'report' | 'final', target: LintTarget, now: Date): BufferFinding[] {
  const out: BufferFinding[] = [];
  for (const c of checks) {
    if (!applies(c, on, target, now)) continue;
    const base = findingBase(c, now);
    if (c.require) {
      if (!new RegExp(c.require, c.flags).test(text)) out.push(base);
    } else if (c.forbid) {
      const m = new RegExp(c.forbid, c.flags).exec(text);
      if (m) out.push({ ...base, sample: clip(m[0]) });
    } else if (c.section && c.each) {
      const items = listItemsUnder(text, new RegExp(c.section, c.flags.replace('g', '')));
      const each = new RegExp(c.each, c.flags);
      const bad = items.filter((l) => !each.test(l));
      if (bad.length) out.push({ ...base, message: `${c.message} (${bad.length}/${items.length} dòng)`, sample: clip(bad[0]) });
    }
  }
  return out;
}

/** Dòng thêm của một tệp trong diff (đã bỏ dấu `+`). `line` là số dòng ở bản mới (dòng đầu của tệp mới = 1). */
export interface DiffFile {
  file: string;
  added: Array<{ line: number; text: string }>;
}

/**
 * Kiểm tra máy của bộ đệm trên DIFF của worktree (các kiểm tra `on: diff`): `forbid` — không dòng thêm nào (trong tệp khớp `paths`)
 * được khớp; `require` — phải có ít nhất một dòng thêm khớp (vd. có sửa tệp test). Tất định, không gọi model.
 */
export function lintDiff(files: DiffFile[], checks: BufferCheck[], target: LintTarget, now = new Date()): BufferFinding[] {
  const out: BufferFinding[] = [];
  for (const c of checks) {
    if (!applies(c, 'diff', target, now)) continue;
    const scope = c.paths ? files.filter((f) => new RegExp(c.paths!, 'i').test(f.file)) : files;
    const base = findingBase(c, now);
    if (c.forbid) {
      const re = new RegExp(c.forbid, c.flags);
      let first: string | undefined;
      let n = 0;
      for (const f of scope)
        for (const a of f.added)
          if (re.test(a.text)) {
            n++;
            first ??= `${f.file}:${a.line}: ${a.text.trim()}`;
          }
      if (first) out.push({ ...base, message: n > 1 ? `${c.message} (${n} dòng)` : c.message, sample: clip(first) });
    } else if (c.require) {
      const re = new RegExp(c.require, c.flags);
      if (!scope.some((f) => f.added.some((a) => re.test(a.text)))) out.push(base);
    }
  }
  return out;
}

/** Mẫu fixture của kiểm tra `on: diff` → một tệp giả (dòng đầu `# file: <đường dẫn>` đặt tên tệp, mặc định `fixture.ts`). */
export function fixtureDiff(sample: string): DiffFile[] {
  const lines = sample.replace(/\r\n/g, '\n').split('\n');
  const m = /^#\s*file:\s*(\S+)\s*$/.exec(lines[0] ?? '');
  const file = m ? m[1] : 'fixture.ts';
  const body = m ? lines.slice(1) : lines;
  return [{ file, added: body.map((text, i) => ({ line: i + 1, text })) }];
}

/**
 * Chạy mẫu fixture của từng kiểm tra: mẫu `fail` phải bị bắt, mẫu `pass` không được bị bắt. Bỏ qua điều kiện áp dụng (`when`,
 * `runners`, `unlessVerified`, ngoại lệ) — mẫu chứng minh biểu thức, không chứng minh lúc nào chạy. Trả về danh sách lỗi.
 */
export function checkFixtures(b: Pick<BufferDef, 'id' | 'checks'>): string[] {
  const errs: string[] = [];
  for (const c0 of b.checks) {
    if (!c0.fixtures) continue;
    const c: BufferCheck = { ...c0, when: undefined, runners: false, unlessVerified: false, waive: undefined };
    const hit = (sample: string) =>
      (c.on === 'diff' ? lintDiff(fixtureDiff(sample), [c], { title: '' }) : lintText(sample, [c], c.on, { title: '' }, new Date())).some((f) => f.check === c.id);
    c.fixtures!.fail.forEach((x, i) => {
      if (!hit(x)) errs.push(`Bộ đệm ${b.id}: kiểm tra ${c.id} KHÔNG bắt mẫu fail #${i + 1} (${clip(x.replace(/\s+/g, ' '), 60)})`);
    });
    c.fixtures!.pass.forEach((x, i) => {
      if (hit(x)) errs.push(`Bộ đệm ${b.id}: kiểm tra ${c.id} bắt nhầm mẫu pass #${i + 1} (${clip(x.replace(/\s+/g, ' '), 60)})`);
    });
  }
  return errs;
}

/** Các chỉ dẫn đánh số trong mục "Chỉ dẫn bắt buộc": số → dòng đầu (đã bỏ định dạng đậm). */
export function mandatoryRules(body: string): Map<number, string> {
  const out = new Map<number, string>();
  const sec = bufferSection(body, SECTION.rules);
  for (const line of sec.split('\n')) {
    const m = /^\s*(\d+)[.)]\s+(.+)$/.exec(line);
    if (m) out.set(Number(m[1]), m[2].replace(/\*\*/g, '').trim());
  }
  return out;
}

/**
 * Bảng luật ↔ cơ chế cưỡng chế, sinh từ bộ đệm: mỗi chỉ dẫn bắt buộc đánh số được kiểm tra nào chặn (regex trên báo cáo / trên diff,
 * mức, mẫu fixture, ngoại lệ) hay chỉ là văn bản (model tự theo); cộng các kiểm tra không gắn chỉ dẫn nào.
 */
export function enforcementTable(list: BufferDef[], now = new Date()): string {
  const L: string[] = ['| Bộ đệm | Chỉ dẫn | Cưỡng chế bằng | Mức hôm nay | Mẫu fixture (fail/pass) | Ngoại lệ |', '|---|---|---|---|---|---|'];
  const esc = (s: string) => s.replace(/\|/g, '\\|');
  const mech = (c: BufferCheck) => `\`${c.id}\` — regex trên ${c.on === 'diff' ? `diff${c.paths ? ` (tệp ~ \`${esc(c.paths)}\`)` : ''}` : c.on === 'final' ? 'báo cáo tổng hợp (nghiệm thu)' : 'báo cáo'}`;
  const sev = (c: BufferCheck) => {
    const e = effectiveSeverity(c, now);
    return e !== c.severity ? `${e} (thử, major từ ${c.majorFrom})` : e;
  };
  const fx = (c: BufferCheck) => (c.fixtures ? `${c.fixtures.fail.length}/${c.fixtures.pass.length}` : '**thiếu**');
  const wv = (c: BufferCheck) => (c.waive ? `${isWaived(c, now) ? 'đang miễn' : 'hết hạn'} tới ${c.waive.until} — ${esc(c.waive.reason)} (${esc(c.waive.by)})` : '');
  for (const b of list) {
    const rules = mandatoryRules(b.body);
    for (const [n, text] of rules) {
      const cs = b.checks.filter((c) => c.rule === n);
      const label = `${n}. ${esc(clip(text, 70))}`;
      const other = b.enforced?.[n];
      if (other) L.push(`| ${b.id} | ${label} | mã ngoài bộ đệm: ${esc(other)} | chặn | — | |`);
      if (!cs.length && !other) L.push(`| ${b.id} | ${label} | chỉ văn bản (model tự theo) | — | — | |`);
      for (const c of cs) L.push(`| ${b.id} | ${label} | ${mech(c)} | ${sev(c)} | ${fx(c)} | ${wv(c)} |`);
    }
    for (const c of b.checks.filter((x) => !x.rule || !rules.has(x.rule))) L.push(`| ${b.id} | (không gắn chỉ dẫn) ${esc(c.label)} | ${mech(c)} | ${sev(c)} | ${fx(c)} | ${wv(c)} |`);
  }
  return L.join('\n');
}

/** Thêm một dòng bài học (có ngày) vào cuối mục "Bài học" của văn bản bộ đệm; tạo mục nếu chưa có. */
export function appendLesson(text: string, lesson: string, date = new Date()): string {
  const line = `- ${date.toISOString().slice(0, 10)} — ${lesson.replace(/\s+/g, ' ').trim()}`;
  const src = text.replace(/\r\n/g, '\n').replace(/\s+$/, '');
  const re = new RegExp(`^##\\s+${SECTION.lessons}[^\\n]*\\n`, 'm');
  const m = re.exec(src);
  if (!m) return `${src}\n\n## ${SECTION.lessons}\n\n${line}\n`;
  const start = m.index + m[0].length;
  const next = src.slice(start).search(/^##\s/m);
  const end = next < 0 ? src.length : start + next;
  const before = src.slice(0, end).replace(/\s+$/, '');
  const after = src.slice(end);
  return `${before}\n${line}\n${after ? `\n${after}` : ''}`.replace(/\n{3,}/g, '\n\n').replace(/\s*$/, '\n');
}

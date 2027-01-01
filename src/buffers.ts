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
  };
  const kinds = [c.require, c.forbid, c.section || c.each].filter(Boolean).length;
  if (kinds !== 1) throw new Error(`${where}: cần đúng một kiểu kiểm tra — require, forbid, hoặc section + each`);
  if (!!c.section !== !!c.each) throw new Error(`${where}: section và each phải đi cùng nhau`);
  for (const k of ['require', 'forbid', 'section', 'each'] as const) if (c[k]) compile(c[k]!, flags, `${where}.${k}`);
  if (c.when) compile(c.when, 'i', `${where}.when`);
  return c;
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
  return { id, name: String(data.name ?? id), applies, updated: data.updated ? String(data.updated) : undefined, checks, body, file, source: 'repo' };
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

/** Chạy các kiểm tra máy của bộ đệm trên sản phẩm của một hạng mục. Tất định, không gọi model. */
export function lintOutput(text: string, checks: BufferCheck[], target: LintTarget): BufferFinding[] {
  const out: BufferFinding[] = [];
  const subject = `${target.title}\n${target.description ?? ''}`;
  for (const c of checks) {
    if (c.runners && !target.canRun) continue;
    if (c.unlessVerified && target.verified) continue;
    if (c.when && !new RegExp(c.when, 'i').test(subject)) continue;
    const base = { check: c.id, label: c.label, severity: c.severity, message: c.message };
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

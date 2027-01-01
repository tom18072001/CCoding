import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { appendLesson, saveLocalBuffer, type BufferDef } from './buffers.js';
import type { LogStore } from './logger.js';
import type { Task } from './types.js';
import { readJsonFile, writeJsonAtomic } from './util/fsx.js';
import { nowIso } from './util/ids.js';

/**
 * Vòng học (G4 của lộ trình harness): lỗi LẶP LẠI → đề xuất → Tom duyệt → mã áp vào bộ đệm trên máy (`data/buffers/`).
 * - Tín hiệu lấy từ bằng chứng máy đã lưu trong task.json (kiểm tra máy, hồi quy lệnh kiểm tra, review không chạy lệnh, tiêu chí CTO
 *   bị hạ, DOI/URL không tồn tại) và vấn đề review phân loại bằng regex. Không gọi model.
 * - Đề xuất lấy từ MẪU cố định (không chép đề bài, báo cáo hay lời review vào bộ đệm — bộ đệm đi vào prompt của mọi nhiệm vụ
 *   của phòng, kể cả dự án khác). Chỉ lưu mã nhiệm vụ làm bằng chứng.
 * - "Lỗi lặp lại nên thành kiểm tra máy trước" (docs/BUFFERS.md): mẫu có kiểm tra máy (kèm fixture) thì đề xuất kiểm tra, chạy thử
 *   7 ngày ở mức minor (`majorFrom`); bộ đệm đã có kiểm tra đó thì đề xuất bài học.
 */

export interface LearnSignal {
  kind: string;
  dept: string;
  taskId: string;
  at: string;
}

interface Template {
  title: string;
  lesson: string;
  /** Kiểm tra máy đề xuất (YAML một mục của `checks`) — có fixture để validateBufferText kiểm. */
  check?: Record<string, unknown>;
  /** Chỉ áp cho phòng này (vd. kiểm tra diff chỉ cho Phòng Sản phẩm). */
  dept?: string;
}

/** Phân loại vấn đề review (không phải kiểm tra máy) — chỉ lấy loại, không giữ lời review. */
const ISSUE_KINDS: Array<[string, RegExp]> = [
  ['issue:giu-cho', /TODO|FIXME|placeholder|giữ chỗ|existing code|rest of (the )?code|bỏ sót mã|mã (bị )?lược/i],
  ['issue:thieu-test', /(thiếu|chưa có|không có|chưa viết|bổ sung)\s.{0,25}\b(test|kiểm thử|unit test)/i],
  ['issue:chua-kiem-chung', /chưa (chạy|kiểm chứng)|không (chạy|kiểm chứng)|thiếu (bằng chứng|kiểm chứng)|tự khai/i],
  ['issue:nguon', /nguồn|trích dẫn|\bDOI\b|citation|tài liệu tham khảo/i],
  ['issue:lech-yeu-cau', /(không|chưa) (đúng|đáp ứng|bám) (yêu cầu|đề bài)|lệch (yêu cầu|đề bài)|ngoài phạm vi/i],
];

export const TEMPLATES: Record<string, Template> = {
  'review-unverified': {
    title: 'Reviewer kết luận mà không chạy lệnh kiểm tra nào',
    lesson: 'Reviewer chạy ít nhất một lệnh kiểm tra (test/typecheck/lint/build) có sẵn trong repo trước khi kết luận; review không chạy lệnh nào bị ghi "chưa có bằng chứng chạy thật".',
  },
  regression: {
    title: 'Lệnh kiểm tra đang đạt bị hỏng sau khi sửa',
    lesson: 'Sau mỗi thay đổi và trước khi bàn giao, chạy lại đúng các lệnh kiểm tra của dự án đã đạt ở baseline; lệnh hỏng sau khi sửa là lỗi của hạng mục, không bàn giao khi còn hỏng.',
  },
  'accept-unbacked': {
    title: 'Tiêu chí nghiệm thu "Đạt" không trỏ được tới bằng chứng máy',
    lesson: 'Báo cáo bàn giao ghi nguyên văn lệnh kiểm tra đã chạy (kèm kết quả) và đường dẫn các tệp đã tạo/sửa — nghiệm thu chỉ tính "Đạt" khi trỏ được tới chúng.',
  },
  'fake-source': {
    title: 'DOI/URL không tồn tại trong sản phẩm',
    lesson: 'Chỉ trích DOI/URL đã mở được bằng công cụ (search_papers, fetch_url); nguồn chưa mở được thì ghi [CHƯA KIỂM CHỨNG] thay vì đoán DOI.',
  },
  'issue:giu-cho': {
    title: 'Mã giữ chỗ / bỏ sót (TODO, "existing code unchanged")',
    lesson: 'Viết trọn mã của phần mình sửa: không để TODO, mã giả hay chú thích kiểu "phần còn lại giữ nguyên" thay cho mã thật.',
    dept: 'dev',
    check: {
      id: 'diff-khong-giu-cho',
      label: 'Diff không có mã giữ chỗ',
      on: 'diff',
      paths: '\\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|vue|svelte)$',
      forbid: '(?:\\/\\/|#|\\/\\*)\\s*(?:\\.{3}\\s*)?(?:TODO|FIXME|existing code|rest of (?:the )?code|giữ nguyên phần còn lại)',
      flags: 'i',
      severity: 'major',
      message: 'Mã giữ chỗ trong diff — viết trọn phần cần sửa.',
      fixtures: { fail: ['# file: src/a.ts\n// TODO: xử lý lỗi'], pass: ['# file: src/a.ts\nconst todoList = [];'] },
    },
  },
  'issue:thieu-test': {
    title: 'Thiếu test cho phần đã sửa',
    lesson: 'Mỗi thay đổi hành vi có ít nhất một test đặt tên theo hành vi đó, chạy đỏ trước khi sửa và xanh sau khi sửa; ghi lệnh chạy test trong báo cáo bàn giao.',
  },
  'issue:chua-kiem-chung': {
    title: 'Bàn giao chưa kiểm chứng',
    lesson: 'Mục "Đã kiểm chứng" liệt kê lệnh đã chạy và kết quả thật; việc chưa kiểm được thì ghi rõ "chưa kiểm chứng" và lý do, không viết "đã test" khi chưa chạy.',
  },
  'issue:nguon': {
    title: 'Nguồn/trích dẫn thiếu hoặc không kiểm được',
    lesson: 'Mỗi khẳng định số liệu hay kết luận nghiên cứu có nguồn kèm DOI/URL đã mở; danh mục tài liệu tham khảo mỗi dòng một nguồn có định danh.',
  },
  'issue:lech-yeu-cau': {
    title: 'Sản phẩm lệch yêu cầu',
    lesson: 'Trước khi làm, chép các yêu cầu đo được của hạng mục thành danh sách kiểm; bàn giao đối chiếu từng mục (đạt / chưa / ngoài phạm vi có lý do).',
  },
};

export interface Proposal {
  id: string;
  kind: string;
  dept: string;
  buffer: string;
  type: 'lesson' | 'check';
  title: string;
  text: string;
  check?: Record<string, unknown>;
  /** Mã nhiệm vụ làm bằng chứng (không chép nội dung). */
  tasks: string[];
  count: number;
  lastSeen: string;
  status: 'open' | 'applied' | 'rejected';
  createdAt: string;
  updatedAt: string;
  decidedAt?: string;
  by?: string;
  reason?: string;
  /** Số nhiệm vụ lúc bị từ chối — chỉ mở lại khi bằng chứng tăng gấp đôi. */
  countAtDecision?: number;
}

export interface LearnQueue {
  version: 1;
  scannedAt?: string;
  proposals: Proposal[];
}

const queueFile = (dataDir: string) => path.join(dataDir, 'learning', 'queue.json');
export const loadQueue = (dataDir: string): LearnQueue => readJsonFile<LearnQueue>(queueFile(dataDir), { version: 1, proposals: [] });
export const saveQueue = (dataDir: string, q: LearnQueue): void => writeJsonAtomic(queueFile(dataDir), q);

/** Tín hiệu lỗi của một nhiệm vụ (đã xong/lỗi, không phải lượt bench). */
export function taskSignals(t: Task): LearnSignal[] {
  if (t.options.variant || (t.status !== 'done' && t.status !== 'failed')) return [];
  const at = t.finishedAt ?? t.updatedAt;
  const out: LearnSignal[] = [];
  const add = (kind: string, dept: string) => out.push({ kind, dept, taskId: t.id, at });
  for (const r of t.runs) {
    const rv = r.review;
    if (!rv || rv.by === 'director') continue;
    if (rv.verified === false) add('review-unverified', r.department);
    for (const i of rv.issues) {
      if (i.severity === 'minor') continue;
      const m = /^\[([a-z0-9-]{2,40})\]/.exec(i.comment);
      if (m) {
        add(`check:${m[1]}`, r.department);
        continue;
      }
      if (/lỗi sau khi sửa|đạt trước khi sửa/.test(i.comment)) continue; // hồi quy — tính riêng
      const k = ISSUE_KINDS.find(([, re]) => re.test(i.comment));
      if (k) add(k[0], r.department);
    }
  }
  const depts = t.runs.map((r) => r.department);
  const lastDept = depts.at(-1);
  if (lastDept && t.projectChecks?.latest?.some((c) => !c.ok && t.projectChecks?.baseline?.some((b) => b.command === c.command && b.ok))) add('regression', lastDept);
  if (lastDept && t.acceptance?.criteria.some((c) => c.result === 'unknown' && c.evidence.includes('CCoding: bằng chứng không trỏ'))) add('accept-unbacked', lastDept);
  if (t.refChecks?.some((r) => !r.ok)) for (const d of new Set(depts)) add('fake-source', d);
  // một loại chỉ tính một lần mỗi nhiệm vụ mỗi phòng
  const seen = new Set<string>();
  return out.filter((s) => !seen.has(`${s.kind}|${s.dept}`) && !!seen.add(`${s.kind}|${s.dept}`));
}

/** Bộ đệm riêng của phòng (không phải bộ đệm chung "*"). */
function bufferFor(buffers: BufferDef[], dept: string): BufferDef | undefined {
  return buffers.find((b) => b.applies.includes(dept)) ?? buffers.find((b) => b.applies.includes('*'));
}

const pid = (kind: string, dept: string) => `L-${crypto.createHash('sha256').update(`${kind}|${dept}`).digest('hex').slice(0, 8)}`;

/**
 * Quét lịch sử → cập nhật hàng đợi đề xuất. Chỉ loại lỗi gặp ở ≥ `minTasks` nhiệm vụ khác nhau trong `days` ngày.
 * Đề xuất đã áp giữ nguyên; đã từ chối chỉ mở lại khi số nhiệm vụ ≥ 2 lần lúc từ chối.
 */
export function scanLearning(q: LearnQueue, tasks: Task[], buffers: BufferDef[], o: { days?: number; minTasks?: number; now?: Date } = {}): { queue: LearnQueue; opened: Proposal[] } {
  const now = o.now ?? new Date();
  const since = new Date(now.getTime() - (o.days ?? 30) * 86_400_000).toISOString();
  const min = o.minTasks ?? 3;
  const groups = new Map<string, LearnSignal[]>();
  for (const t of tasks) for (const s of taskSignals(t)) if (s.at >= since) (groups.get(`${s.kind}|${s.dept}`) ?? groups.set(`${s.kind}|${s.dept}`, []).get(`${s.kind}|${s.dept}`)!).push(s);
  const opened: Proposal[] = [];
  const byId = new Map(q.proposals.map((p) => [p.id, p]));
  for (const [key, sigs] of groups) {
    const ids = [...new Set(sigs.map((s) => s.taskId))];
    if (ids.length < min) continue;
    const [kind, dept] = key.split('|');
    const buf = bufferFor(buffers, dept);
    if (!buf) continue;
    let tpl = TEMPLATES[kind];
    if (!tpl && kind.startsWith('check:')) {
      const c = buffers.flatMap((b) => b.checks).find((x) => x.id === kind.slice(6));
      if (!c) continue;
      tpl = { title: `Kiểm tra máy "${c.label}" lỗi lặp lại`, lesson: `Làm đúng ngay từ lượt đầu điều mà kiểm tra máy "${c.label}" chặn: ${c.message}` };
    }
    if (!tpl || (tpl.dept && tpl.dept !== dept)) continue;
    const asCheck = !!tpl.check && !buf.checks.some((c) => c.id === tpl.check!.id);
    const id = pid(kind, dept);
    const prev = byId.get(id);
    const last = sigs.map((s) => s.at).sort().at(-1)!;
    const at = now.toISOString();
    const base = { tasks: ids.slice(-20), count: ids.length, lastSeen: last, updatedAt: at };
    if (prev) {
      Object.assign(prev, base);
      if (prev.status === 'rejected' && ids.length >= 2 * (prev.countAtDecision ?? ids.length)) {
        Object.assign(prev, { status: 'open', reason: `mở lại: ${ids.length} nhiệm vụ (lúc từ chối ${prev.countAtDecision})` });
        opened.push(prev);
      }
      continue;
    }
    const p: Proposal = { id, kind, dept, buffer: buf.id, type: asCheck ? 'check' : 'lesson', title: tpl.title, text: tpl.lesson, check: asCheck ? tpl.check : undefined, ...base, status: 'open', createdAt: at };
    q.proposals.push(p);
    opened.push(p);
  }
  q.scannedAt = now.toISOString();
  return { queue: q, opened };
}

/** Thêm một kiểm tra máy vào frontmatter `checks` của văn bản bộ đệm (giữ chú thích), chạy thử tới `majorFrom`. */
export function addCheck(text: string, check: Record<string, unknown>, majorFrom: string): string {
  const src = text.replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(src);
  if (!m) throw new Error('Bộ đệm không có frontmatter');
  const doc = YAML.parseDocument(m[1]);
  const list = (doc.get('checks') as YAML.YAMLSeq | undefined) ?? doc.createNode([]);
  list.add(doc.createNode({ ...check, ...(check.severity === 'major' ? { majorFrom } : {}) }));
  doc.set('checks', list);
  return `---\n${String(doc).replace(/\s*$/, '')}\n---\n${src.slice(m[0].length)}`;
}

/** Áp đề xuất (sau khi Tom duyệt): ghi bản bộ đệm trên máy qua saveLocalBuffer (kiểm cú pháp + fixture). Trả đường dẫn tệp. */
export function applyProposal(p: Proposal, buf: BufferDef, localDir: string, knownDepts: Iterable<string>, by: string, now = new Date()): string {
  if (p.status !== 'open') throw new Error(`Đề xuất ${p.id} đang ở trạng thái ${p.status}`);
  const cur = fs.readFileSync(buf.file, 'utf8');
  const trial = new Date(now.getTime() + 7 * 86_400_000).toISOString().slice(0, 10);
  const next = p.type === 'check' && p.check ? addCheck(cur, p.check, trial) : appendLesson(cur, p.text, now);
  const file = saveLocalBuffer(localDir, buf.id, next, knownDepts);
  Object.assign(p, { status: 'applied', decidedAt: nowIso(), by, countAtDecision: p.count });
  return file;
}

export function rejectProposal(p: Proposal, by: string, reason?: string): void {
  if (p.status !== 'open') throw new Error(`Đề xuất ${p.id} đang ở trạng thái ${p.status}`);
  Object.assign(p, { status: 'rejected', decidedAt: nowIso(), by, reason: reason?.slice(0, 300), countAtDecision: p.count });
}

/** Một lượt quét + lưu + ghi log (dùng chung cho CLI, API và lượt quét định kỳ của máy chủ). */
export function runScan(deps: { dataDir: string; tasks: Task[]; buffers: BufferDef[]; logs: Pick<LogStore, 'write'> }, o: { days?: number; minTasks?: number; by?: string } = {}): { queue: LearnQueue; opened: Proposal[] } {
  const q = loadQueue(deps.dataDir);
  const r = scanLearning(q, deps.tasks, deps.buffers, o);
  saveQueue(deps.dataDir, q);
  deps.logs.write({ level: 'info', kind: 'learn.scan', msg: `Quét lỗi lặp lại${o.by ? ` (${o.by})` : ''}: ${r.opened.length} đề xuất mới/mở lại, ${q.proposals.filter((p) => p.status === 'open').length} đang mở`, data: { opened: r.opened.map((p) => p.id) } });
  return r;
}

/** "Người làm vườn": máy chủ quét định kỳ (không gọi model, không áp gì — chỉ thêm đề xuất chờ Tom duyệt). */
export function startGardener(deps: { dataDir: string; tasks: () => Task[]; buffers: () => BufferDef[]; logs: Pick<LogStore, 'write'> }, o: { scanHours?: number; days?: number; minTasks?: number }): NodeJS.Timeout | undefined {
  const hours = o.scanHours ?? 24;
  if (!(hours > 0)) return undefined;
  const tick = () => {
    try {
      runScan({ dataDir: deps.dataDir, tasks: deps.tasks(), buffers: deps.buffers(), logs: deps.logs }, { days: o.days, minTasks: o.minTasks, by: 'định kỳ' });
    } catch (e) {
      deps.logs.write({ level: 'warn', kind: 'learn.scan', msg: `Quét lỗi lặp lại hỏng: ${(e as Error).message}` });
    }
  };
  const first = setTimeout(tick, 60_000);
  first.unref();
  const t = setInterval(tick, hours * 3600_000);
  t.unref();
  return t;
}

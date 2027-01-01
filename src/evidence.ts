import fs from 'node:fs';
import path from 'node:path';
import { applicableChecks, lintFinal, type BufferCheck, type LintTarget } from './buffers.js';
import type { AcceptanceCriterion, Task, ToolCallRecord } from './types.js';
import { isCheckCommand } from './tools/workspace.js';

/**
 * Bằng chứng máy kiểm được cho nghiệm thu của CTO: lệnh CCoding/agent đã chạy THẬT và đạt, tệp có thật trong worktree hoặc thư mục
 * chạy của nhiệm vụ, URL/DOI agent đã mở bằng công cụ (hoặc CCoding đã kiểm). Tiêu chí CTO ghi "Đạt" mà bằng chứng không trỏ tới
 * thứ nào trong đây thì chỉ là lời khai → CCoding hạ xuống "Chưa kiểm được" (luật bằng mã, LLM chỉ đề xuất).
 */
export interface EvidenceIndex {
  /** Lệnh kiểm tra đã chạy và đạt (lệnh kiểm tra của dự án, reviewer/agent chạy qua công cụ). */
  commands: string[];
  /** Thư mục để tra đường dẫn tệp nêu trong bằng chứng (worktree, thư mục chạy). */
  roots: string[];
  /** URL/DOI đã mở hoặc đã kiểm (chuẩn hóa bằng `normRef`). */
  refs: Set<string>;
}

/** Chuẩn hóa URL/DOI để so: bỏ giao thức, `doi.org/`, dấu câu cuối, chữ thường. */
export function normRef(s: string): string {
  return s
    .trim()
    .replace(/[)\].,;:'"`>]+$/, '')
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/$/, '')
    .toLowerCase();
}

const URL_RE = /https?:\/\/[^\s<>"'`|)\]]+/gi;
const DOI_RE = /\b10\.\d{4,9}\/[^\s<>"'`|)\]]+/gi;

/** URL và DOI trong một đoạn văn bản (đã chuẩn hóa). */
export function refsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(URL_RE)) out.add(normRef(m[0]));
  for (const m of text.matchAll(DOI_RE)) out.add(normRef(m[0]));
  return [...out];
}

/** Đường dẫn tệp dạng `a/b.ts`, `FINAL.md`, `src/x.py:12` trong bằng chứng (bỏ URL). */
function pathsIn(text: string): string[] {
  const t = text.replace(URL_RE, ' ');
  const out = new Set<string>();
  for (const m of t.matchAll(/(?:^|[\s`'"(\[,;:])((?:[\w.-]+[\\/])*[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,7})(?::\d+(?:-\d+)?)?(?=$|[\s`'"),;:\]])/g)) {
    const p = m[1].replace(/\\/g, '/');
    if (/^\d+(\.\d+)+$/.test(p) || p.startsWith('10.')) continue; // số phiên bản, DOI
    out.add(p);
  }
  return [...out];
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Tách lệnh ghép theo toán tử shell ở tầng ngoài cùng (bỏ qua phần trong nháy): trả các đoạn và toán tử đứng trước mỗi đoạn. */
function splitShell(cmd: string): Array<{ op: string; text: string }> {
  const out: Array<{ op: string; text: string }> = [];
  let op = '';
  let cur = '';
  let quote = '';
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = cmd.slice(i, i + 2);
    const sep = two === '&&' || two === '||' ? two : ch === ';' || ch === '\n' || ch === '|' ? ch : '';
    if (!sep) {
      cur += ch;
      continue;
    }
    out.push({ op, text: cur.trim() });
    op = sep === '\n' ? ';' : sep;
    cur = '';
    i += sep.length - 1;
  }
  out.push({ op, text: cur.trim() });
  return out.filter((s) => s.text);
}

/**
 * Lệnh kiểm tra chắc chắn đã chạy và đạt khi cả lệnh ghép thoát 0 — vd. `cd app/server; npm test` → `npm test`. Chỉ xét nhóm cuối
 * (sau `;`/xuống dòng — mã thoát là của nhóm đó), tách theo `&&`; bỏ `cd …`, đoạn nằm trong ống `|` (mã thoát là của đoạn cuối ống)
 * và cả nhóm nếu có `||` (đoạn trước có thể đã lỗi).
 */
export function passedChecks(cmd: string): string[] {
  const parts = splitShell(cmd);
  let start = 0;
  parts.forEach((p, i) => {
    if (p.op === ';') start = i;
  });
  const group = parts.slice(start);
  if (group.some((p, i) => i > 0 && p.op === '||')) return [];
  return group
    .filter((p, i) => p.op !== '|' && group[i + 1]?.op !== '|')
    .map((p) => p.text)
    .filter((t) => !/^(cd|pushd|set-location|sl|chdir)\b/i.test(t) && isCheckCommand(t));
}

/** Bằng chứng của một tiêu chí trỏ tới artifact máy kiểm được nào (undefined = không có). */
export function backing(evidence: string, idx: EvidenceIndex): string | undefined {
  const ev = norm(evidence);
  for (const c of idx.commands)
    for (const cand of new Set([c, ...passedChecks(c)])) {
      const full = norm(cand);
      // cả lệnh, hoặc 2–3 từ đầu đủ đặc trưng ("npm test", "npm run typecheck", "pytest tests/")
      const head = full.split(' ').slice(0, /^(npm|pnpm|yarn|bun) run$/.test(full.split(' ').slice(0, 2).join(' ')) ? 3 : 2).join(' ');
      if ((full.length >= 4 && ev.includes(full)) || (head.length >= 6 && ev.includes(head))) return `lệnh \`${c.slice(0, 80)}\``;
    }
  for (const p of pathsIn(evidence)) {
    if (p.includes('..')) continue;
    for (const root of idx.roots) {
      const abs = path.resolve(root, p);
      if (abs.startsWith(path.resolve(root)) && fs.existsSync(abs)) return `tệp ${p}`;
    }
  }
  for (const r of refsIn(evidence)) if (idx.refs.has(r)) return `nguồn ${r}`;
  return undefined;
}

export const UNBACKED_NOTE = 'CCoding: bằng chứng không trỏ tới lệnh đã chạy, tệp có thật hay nguồn đã mở — hạ xuống "Chưa kiểm được"';

/** Hạ tiêu chí "Đạt" không có artifact máy xuống "Chưa kiểm được". Trả về tiêu chí mới + số tiêu chí bị hạ. */
export function backCriteria(criteria: AcceptanceCriterion[], idx: EvidenceIndex): { criteria: AcceptanceCriterion[]; downgraded: number } {
  let downgraded = 0;
  const out = criteria.map((c) => {
    if (c.result !== 'pass' || backing(c.evidence, idx)) return c;
    downgraded++;
    return { ...c, result: 'unknown' as const, evidence: `${c.evidence}${c.evidence ? ' — ' : ''}${UNBACKED_NOTE}`.slice(0, 600) };
  });
  return { criteria: out, downgraded };
}

/** Tiêu chí CTO rút từ mục "Định nghĩa xong" của bộ đệm — khi bộ đệm có kiểm tra `on: final`, máy quyết tiêu chí này thay CTO. */
export const DONE_RE = /định nghĩa (?:xong|hoàn thành)|definition of done|\bDoD\b/i;
/**
 * Tiêu chí về THỦ TỤC kiểm chứng của người làm mà máy chưa chạy lại được: thử đỏ (trả lại lỗi thì test phải đỏ), thử đột biến.
 * Còn "Chưa kiểm được" nhưng không cần người xem khi lệnh kiểm tra của dự án (CCoding tự chạy) đều đạt.
 */
export const RED_CLAIM_RE = /thử đỏ|test đỏ|đỏ trước|red[- ]?(?:test|first|check)|thử đột biến|đột biến|mutation/i;
export const DONE_NAME = 'Định nghĩa xong của bộ đệm (máy kiểm báo cáo tổng hợp)';
export const CLAIM_NOTE = 'CCoding: lời khai thủ tục, máy chưa chạy lại; lệnh kiểm tra của dự án đều đạt → không tính "cần xem"';

/**
 * Tiêu chí "Định nghĩa xong" do MÁY kiểm: chạy các kiểm tra `on: final` của bộ đệm trên báo cáo tổng hợp của từng phòng. Đạt khi
 * không có lỗi mức major (lỗi mức minor — kiểm tra đang chạy thử — chỉ ghi chú). Không phòng nào có kiểm tra `on: final` áp dụng → undefined.
 */
export function doneCriterion(items: Array<{ file: string; text: string; checks: BufferCheck[] }>, target: LintTarget, now = new Date()): AcceptanceCriterion | undefined {
  const bad: string[] = [];
  const trial: string[] = [];
  const ok: string[] = [];
  let n = 0;
  for (const it of items) {
    const checks = applicableChecks(it.checks, 'final', target, now);
    if (!checks.length) continue;
    n += checks.length;
    if (!it.text.trim()) {
      bad.push(`\`${it.file}\`: không có báo cáo tổng hợp`);
      continue;
    }
    const found = lintFinal(it.text, checks, target, now);
    for (const f of found) (f.severity === 'major' ? bad : trial).push(`\`${it.file}\`: ${f.message}`);
    if (!found.length) ok.push(`\`${it.file}\` đủ ${checks.map((c) => c.label).join(', ')}`);
  }
  if (!n) return undefined;
  const evidence = [bad.length ? `Thiếu: ${bad.join('; ')}` : '', ok.length ? `Đạt: ${ok.join('; ')}` : '', trial.length ? `Chạy thử, chưa tính: ${trial.join('; ')}` : '']
    .filter(Boolean)
    .join(' · ');
  return { name: DONE_NAME, result: bad.length ? 'fail' : 'pass', evidence: `CCoding kiểm bằng máy — ${evidence}`.slice(0, 600) };
}

export interface AcceptDecision {
  criteria: AcceptanceCriterion[];
  accepted: boolean;
  /** Số tiêu chí "Đạt" bị hạ vì không có bằng chứng máy. */
  downgraded: number;
  /** Tiêu chí CTO rút từ "Định nghĩa xong" đã được thay bằng kết quả máy. */
  replaced: number;
  /** Chưa đạt / chưa kiểm được mà cần người xem. */
  needsHuman: AcceptanceCriterion[];
  /** Chưa kiểm được nhưng không cần người xem (lời khai thủ tục khi lệnh kiểm tra của dự án đều đạt). */
  claims: AcceptanceCriterion[];
  /** Có đưa nhiệm vụ vào "cần xem" không. */
  attention: boolean;
}

/**
 * Luật nghiệm thu bằng mã trên kết luận CTO đề xuất:
 *  1. Có `done` (máy kiểm "Định nghĩa xong") → bỏ tiêu chí CTO tự rút từ mục đó, dùng kết quả máy.
 *  2. Tiêu chí "Đạt" của CTO phải trỏ tới artifact máy kiểm được (`idx`), không thì hạ "Chưa kiểm được".
 *  3. Nghiệm thu khi mọi tiêu chí đạt và CTO ghi accepted — hoặc mọi tiêu chí CTO chưa cho đạt đều là "Định nghĩa xong" máy đã kiểm đạt.
 *  4. "Cần xem" khi chưa nghiệm thu, trừ khi mọi tiêu chí chưa đạt chỉ là lời khai thủ tục (thử đỏ…) còn lệnh kiểm tra của dự án đều đạt.
 *     Tiêu chí nghiệp vụ "Chưa kiểm được" hay "Không" vẫn luôn cần người xem.
 */
export function decideAcceptance(o: { criteria: AcceptanceCriterion[]; claimed: boolean; idx?: EvidenceIndex; done?: AcceptanceCriterion; checksGreen: boolean }): AcceptDecision {
  const ctoNonPass = o.criteria.filter((c) => c.result !== 'pass');
  let list = o.criteria;
  let replaced = 0;
  if (o.done) {
    replaced = list.filter((c) => DONE_RE.test(c.name)).length;
    list = list.filter((c) => !DONE_RE.test(c.name));
  }
  let downgraded = 0;
  if (o.idx) ({ criteria: list, downgraded } = backCriteria(list, o.idx));
  if (o.done) list = [...list, o.done];
  const allPass = list.length > 0 && list.every((c) => c.result === 'pass');
  const accepted = allPass && (o.claimed || (!!o.done && ctoNonPass.length > 0 && ctoNonPass.every((c) => DONE_RE.test(c.name))));
  const claims: AcceptanceCriterion[] = [];
  const needsHuman: AcceptanceCriterion[] = [];
  const criteria = list.map((c) => {
    if (c.result === 'pass') return c;
    if (c.result === 'unknown' && o.checksGreen && RED_CLAIM_RE.test(c.name)) {
      const x = { ...c, evidence: `${c.evidence}${c.evidence ? ' — ' : ''}${CLAIM_NOTE}`.slice(0, 600) };
      claims.push(x);
      return x;
    }
    needsHuman.push(c);
    return c;
  });
  const nonPass = claims.length + needsHuman.length;
  return { criteria, accepted, downgraded, replaced, needsHuman, claims, attention: !accepted && (needsHuman.length > 0 || nonPass === 0) };
}

/** Lệnh kiểm tra của dự án do CCoding tự chạy lần cuối: có ít nhất một lệnh và mọi lệnh đều đạt. */
export function projectChecksGreen(task: Pick<Task, 'projectChecks'>): boolean {
  const latest = task.projectChecks?.latest ?? [];
  return latest.length > 0 && latest.every((r) => r.ok && !r.denied);
}

/** Dựng chỉ mục bằng chứng của nhiệm vụ từ task.json + thao tác công cụ đã ghi (calls.jsonl). */
export function evidenceIndex(task: Task, runDir: string, tools: ToolCallRecord[], extraRefs: Iterable<string> = []): EvidenceIndex {
  const commands = new Set<string>();
  for (const r of task.projectChecks?.latest ?? []) if (r.ok && !r.denied) commands.add(r.command);
  for (const run of task.runs) for (const c of run.review?.checks ?? []) if (c.ok && c.command && isCheckCommand(c.command)) commands.add(c.command);
  const refs = new Set<string>([...extraRefs].map(normRef));
  for (const tc of tools) {
    if (!tc.ok) continue;
    if (tc.name === 'run_command') {
      const cmd = tc.args.replace(/^command=/, '');
      if (isCheckCommand(cmd)) commands.add(cmd.slice(0, 300));
    } else if (tc.name === 'fetch_url' || tc.name === 'search_papers' || tc.name === 'web_search') for (const r of refsIn(tc.args)) refs.add(r);
  }
  const roots = [task.workspace, runDir].filter((x): x is string => !!x && fs.existsSync(x));
  return { commands: [...commands], roots, refs };
}

import fs from 'node:fs';
import path from 'node:path';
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

/** Bằng chứng của một tiêu chí trỏ tới artifact máy kiểm được nào (undefined = không có). */
export function backing(evidence: string, idx: EvidenceIndex): string | undefined {
  const ev = norm(evidence);
  for (const c of idx.commands) {
    const full = norm(c);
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

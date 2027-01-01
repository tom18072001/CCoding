import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';
import { baselineMarkdown, computeBaseline } from '../baseline.js';
import { loadQueue } from '../learn.js';
import type { Task } from '../types.js';
import { readJsonFile, safeName } from '../util/fsx.js';
import { redact } from '../util/redact.js';
import type { McpTool } from './stdio.js';

/**
 * CCoding làm máy chủ MCP CHỈ ĐỌC cho Claude Code của Tom (`ccoding mcp serve`): xem nhiệm vụ, số đo harness, hàng đợi đề xuất học.
 * Không có công cụ ghi (giao việc, hủy, áp đề xuất vẫn qua giao diện/CLI). Đầu ra đi tới model của Claude Code (nhà cung cấp ngoài) nên:
 * nhiệm vụ nhãn Bảo mật/Hạn chế chỉ trả số liệu (không tiêu đề, đề bài, báo cáo); mọi văn bản qua `redact` (bí mật + DLCN).
 * Đọc thẳng task.json mỗi lần gọi (không qua Store — không đổi trạng thái "đang chạy" của máy chủ đang chạy).
 */

const OPEN: Task['classification'][] = ['public', 'internal'];
const clean = (s: string | undefined, max: number) => redact(String(s ?? ''), { secrets: true, pii: true }).slice(0, max);
const tok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const total = (t: Task) => t.usage.input + t.usage.output + t.usage.cacheRead + (t.usage.cacheWrite ?? 0);

export function readTasks(dataDir: string): Task[] {
  const dir = path.join(dataDir, 'runs');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => readJsonFile<Task | null>(path.join(dir, e.name, 'task.json'), null))
    .filter((t): t is Task => !!t)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const label = (t: Task) => (t.seq ? `CC-${t.seq}` : t.id);

function line(t: Task): string {
  const title = OPEN.includes(t.classification) ? clean(t.title, 90) : `(nhãn ${t.classification} — ẩn tiêu đề)`;
  const flags = [t.attention ? `⚠ ${t.attention.reason}` : '', t.acceptance ? (t.acceptance.accepted ? 'CTO ✓' : 'CTO ✗') : '', t.options.variant ? 'bench' : ''].filter(Boolean).join(' · ');
  return `${label(t)} (${t.id}) · ${t.status} · ${t.runs.map((r) => r.department).join('+') || t.mode} · ${tok(total(t))} token${flags ? ` · ${flags}` : ''} — ${title}`;
}

export function ccodingTools(config: Pick<Config, 'dataDir' | 'runtimes'>): McpTool[] {
  const find = (ref: string) => {
    const r = ref.trim().toUpperCase();
    return readTasks(config.dataDir).find((t) => t.id.toUpperCase() === r || label(t) === r);
  };
  return [
    {
      name: 'list_tasks',
      description: 'Liệt kê nhiệm vụ của văn phòng CCoding (mới nhất trước): mã, trạng thái, phòng, token, cờ cần xem, kết quả nghiệm thu, tiêu đề (ẩn với nhãn Bảo mật/Hạn chế). Chỉ đọc.',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['queued', 'running', 'paused', 'done', 'failed', 'cancelled'] },
          project: { type: 'string', description: 'Mã dự án' },
          attention: { type: 'boolean', description: 'Chỉ nhiệm vụ gắn cờ cần xem' },
          limit: { type: 'number', description: '1–100, mặc định 20' },
        },
        additionalProperties: false,
      },
      run: async (a) => {
        const lim = Math.min(100, Math.max(1, Number(a.limit) || 20));
        const list = readTasks(config.dataDir)
          .filter((t) => !a.status || t.status === a.status)
          .filter((t) => !a.project || t.projectId === a.project)
          .filter((t) => !a.attention || !!t.attention)
          .slice(0, lim);
        return list.length ? list.map(line).join('\n') : '(không có nhiệm vụ khớp)';
      },
    },
    {
      name: 'get_task',
      description: 'Chi tiết một nhiệm vụ CCoding (mã CC-n hoặc T-…): trạng thái, từng phòng (hạng mục, review, vấn đề), lệnh kiểm tra, nghiệm thu, nguồn đã kiểm, phần đầu báo cáo tổng hợp. Nhãn Bảo mật/Hạn chế: chỉ số liệu. Chỉ đọc.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      run: async (a) => {
        const t = find(String(a.id ?? ''));
        if (!t) return `Không có nhiệm vụ ${String(a.id ?? '')}`;
        const open = OPEN.includes(t.classification);
        const L = [line(t), `Nhãn: ${t.classification} · chế độ ${t.mode}${t.projectId ? ` · dự án ${t.projectId}` : ''} · tạo ${t.createdAt}${t.finishedAt ? ` · xong ${t.finishedAt}` : ''}`];
        if (t.attention) L.push(`Cần xem: ${open ? clean(t.attention.detail, 300) : t.attention.reason}`);
        for (const r of t.runs) {
          L.push(`\n## Phòng ${r.department} — ${r.status}${r.replanned ? ' (đã lập lại kế hoạch)' : ''}`);
          for (const s of r.subtasks) L.push(`- ${s.id} ${open ? clean(s.title, 80) : ''} → @${s.assignee} · ${s.status}${s.attempts ? ` · ${s.attempts} lần` : ''}`);
          if (r.review) {
            L.push(`Review: ${r.review.approved ? 'duyệt' : 'chưa duyệt'}${r.review.verified === false ? ' (reviewer không chạy lệnh kiểm tra)' : ''}${open ? ` — ${clean(r.review.summary, 300)}` : ''}`);
            for (const i of r.review.issues.filter((x) => x.severity !== 'minor').slice(0, 10)) L.push(`  - [${i.severity}] ${i.subtask}${open ? `: ${clean(i.comment, 240)}` : ''}`);
          }
        }
        const pc = t.projectChecks?.latest;
        if (pc?.length) L.push(`\nLệnh kiểm tra (CCoding tự chạy): ${pc.map((c) => `${open ? c.command.slice(0, 80) : 'lệnh'} ${c.ok ? '✓' : '✗'}`).join(' · ')}`);
        if (t.acceptance) {
          const cr = t.acceptance.criteria;
          L.push(`\nNghiệm thu CTO: ${t.acceptance.accepted ? 'đạt' : 'chưa đạt'} — ${cr.filter((c) => c.result === 'pass').length} đạt / ${cr.filter((c) => c.result === 'fail').length} không / ${cr.filter((c) => c.result === 'unknown').length} chưa kiểm được`);
          if (open) for (const c of cr.slice(0, 8)) L.push(`  - ${c.result}: ${clean(c.name, 120)}`);
        }
        if (t.refChecks?.length) L.push(`\nDOI/URL CCoding đã kiểm: ${t.refChecks.filter((r) => r.ok).length} có thật, ${t.refChecks.filter((r) => !r.ok).length} không tồn tại`);
        if (t.mcpServers?.length) L.push(`Máy chủ MCP đã cấp: ${t.mcpServers.join(', ')}`);
        const fin = t.runs.map((r) => r.finalPath).filter(Boolean).at(-1);
        if (open && fin) {
          let text = '';
          try {
            text = fs.readFileSync(path.join(config.dataDir, 'runs', safeName(t.id), fin), 'utf8');
          } catch {
            /* báo cáo đã bị xóa */
          }
          if (text) L.push(`\n## Báo cáo tổng hợp (${fin}, 3.000 ký tự đầu)\n${clean(text, 3000)}`);
        }
        return L.join('\n');
      },
    },
    {
      name: 'harness_metrics',
      description: 'Số đo harness của CCoding (như `ccoding baseline`): tỉ lệ việc xong có kết quả máy đạt, tự khai, hồi quy, nghiệm thu, review không chạy lệnh, token theo pha. Không có nội dung nhiệm vụ. Chỉ đọc.',
      inputSchema: { type: 'object', properties: { days: { type: 'number', description: 'Số ngày gần nhất (bỏ trống = tất cả)' }, project: { type: 'string' } }, additionalProperties: false },
      run: async (a) => {
        const tasks = readTasks(config.dataDir);
        const store = { list: () => tasks, callsFile: (id: string) => path.join(config.dataDir, 'runs', safeName(id), 'calls.jsonl') };
        return baselineMarkdown(computeBaseline({ store, config }, { days: Number(a.days) || undefined, project: a.project ? String(a.project) : undefined }));
      },
    },
    {
      name: 'learning_queue',
      description: 'Hàng đợi đề xuất học của CCoding (lỗi lặp lại → bài học hoặc kiểm tra máy cho bộ đệm), chờ Tom duyệt. Áp/từ chối làm qua `ccoding learn`. Chỉ đọc.',
      inputSchema: { type: 'object', properties: { all: { type: 'boolean', description: 'Cả đề xuất đã áp/từ chối' } }, additionalProperties: false },
      run: async (a) => {
        const q = loadQueue(config.dataDir);
        const ps = q.proposals.filter((p) => a.all || p.status === 'open');
        if (!ps.length) return `(không có đề xuất${a.all ? '' : ' đang mở'}${q.scannedAt ? ` — quét lần cuối ${q.scannedAt}` : ''})`;
        return ps.map((p) => `${p.id} · ${p.status} · ${p.dept} → bộ đệm ${p.buffer} · ${p.type === 'check' ? `kiểm tra máy ${String(p.check?.id)}` : 'bài học'} · ${p.count} nhiệm vụ\n  ${p.title}\n  ${p.text}`).join('\n');
      },
    },
  ];
}

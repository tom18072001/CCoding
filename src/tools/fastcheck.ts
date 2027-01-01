import fs from 'node:fs';
import { deniedReason, lockWorkspace, runShell } from './workspace.js';

/**
 * Kiểm tra nhanh sau mỗi lần agent ghi tệp mã (`fastChecks` của dự án, vd. typecheck, lint một tệp): phản hồi tất định ngay trong
 * vòng công cụ thay vì đợi tới review (tầng 2 của kim tự tháp Lauren Tan). Đạt thì im lặng; lỗi thì agent nhận lệnh + phần cuối đầu ra.
 * Dùng chung cho vòng công cụ của CCoding (`write_file`/`edit_file`) và hook PostToolUse của claude-cli (`claude-guard --post`).
 */

/** Tệp mã nguồn/cấu hình đáng kiểm — ghi tài liệu, ảnh… thì không chạy. */
export const FAST_CHECK_FILES = /\.(?:[cm]?[jt]sx?|json|py|go|rs|java|kt|cs|rb|php|vue|svelte|c|cc|cpp|h|hpp|sql|sh|ps1|ya?ml|toml)$/i;

export interface FastCheckOptions {
  deny: string[];
  timeoutSec: number;
  maxChars?: number;
  signal?: AbortSignal;
}

/** Chạy lần lượt, dừng ở lệnh lỗi đầu tiên. Trả thông báo cho agent khi lỗi; undefined khi mọi lệnh đạt (hoặc không có lệnh). */
export async function runFastChecks(cmds: string[], root: string, o: FastCheckOptions): Promise<string | undefined> {
  if (!cmds.length) return undefined;
  const real = fs.realpathSync(root);
  for (const cmd of cmds) {
    const why = deniedReason(cmd, o.deny, false);
    if (why) return `Kiểm tra nhanh \`${cmd.slice(0, 120)}\` bị chặn theo chính sách an toàn (${why}) — báo chủ dự án sửa fastChecks.`;
    const unlock = await lockWorkspace(real, o.timeoutSec, o.signal);
    let r: Awaited<ReturnType<typeof runShell>>;
    try {
      r = await runShell(cmd, real, o.timeoutSec, o.maxChars ?? 6000, o.signal);
    } finally {
      unlock();
    }
    if (r.timedOut) return `Kiểm tra nhanh \`${cmd.slice(0, 120)}\` quá ${o.timeoutSec}s — bỏ qua lần này (không tính là lỗi của bạn).`;
    if (r.code !== 0) {
      const tail = r.out.trim().split(/\r?\n/).slice(-25).join('\n').slice(-3000);
      return `Kiểm tra nhanh lỗi sau khi ghi tệp: \`${cmd.slice(0, 120)}\` → exit ${r.code}\n${tail || '(không có đầu ra)'}\nSửa lỗi này trước khi làm tiếp (lệnh tự chạy lại sau mỗi lần ghi tệp mã).`;
    }
  }
  return undefined;
}

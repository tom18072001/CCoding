import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp, type App } from '../src/app.js';
import { loadConfig } from '../src/config.js';

/** Dựng app với thư mục dữ liệu tạm và runtime mock chạy nhanh. */
export function testApp(extra: { reviewRejectRate?: number; acceptRejectRate?: number; dataDir?: string } = {}): App & { cleanup: () => void } {
  const dataDir = extra.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ccoding-test-'));
  const base = loadConfig();
  const app = createApp({
    dataDir,
    workspacesDir: path.join(dataDir, 'workspaces'),
    runner: 'process',
    runtime: { ...base.runtime, default: 'mock', order: ['mock'] },
    runtimes: { ...base.runtimes, mock: { minDelayMs: 1, maxDelayMs: 5, reviewRejectRate: extra.reviewRejectRate ?? 0, acceptRejectRate: extra.acceptRejectRate ?? 0 } },
    herdr: { ...base.herdr, notify: false, agentPanes: false },
  });
  return Object.assign(app, { cleanup: () => fs.rmSync(dataDir, { recursive: true, force: true }) });
}

/**
 * `claude` giả trong `dir`: đọc hết stdin rồi in `lines` (stream-json). Windows: `.cmd` gọi node (như claude.cmd của npm), nơi khác:
 * script có shebang. Trả đường dẫn lệnh để đặt vào `runtimes['claude-cli'].command`.
 */
export function fakeClaude(dir: string, lines: object[]): string {
  const out = lines.map((l) => JSON.stringify(l)).join('\n');
  const js = `process.stdin.resume();process.stdin.on('end',()=>{process.stdout.write(${JSON.stringify(out)}+'\\n');});\n`;
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, 'fake-claude.js'), js);
    const bin = path.join(dir, 'fake-claude.cmd');
    fs.writeFileSync(bin, '@node "%~dp0fake-claude.js" %*\r\n');
    return bin;
  }
  const bin = path.join(dir, 'fake-claude');
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${js}`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

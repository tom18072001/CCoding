import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeTool } from '../src/tools/workspace.js';
import { postCheck } from '../src/tools/claude-guard.js';
import { claudeArgs } from '../src/runtimes/claude-cli.js';
import type { RunRequest, ToolPolicy } from '../src/types.js';

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-fast-'));
  // "typecheck" giả: lỗi khi có tệp .ts chứa BAD
  fs.writeFileSync(path.join(root, 'check.js'), "const fs=require('fs');const bad=fs.readdirSync('.').filter(f=>f.endsWith('.ts')&&fs.readFileSync(f,'utf8').includes('BAD'));if(bad.length){console.log('lỗi kiểu ở '+bad.join(','));process.exit(1)}");
  return root;
}

const policy = (root: string, fastChecks?: string[]): ToolPolicy => ({ root, allow: ['write_file', 'edit_file', 'read_file', 'run_command'], maxTurns: 5, commandTimeoutSec: 60, maxOutputChars: 20_000, denyCommands: [], allowGitCommit: false, fastChecks });

test('vòng công cụ CCoding: ghi tệp mã xong tự chạy kiểm tra nhanh — lỗi trả ngay cho agent, đạt thì im lặng, tệp tài liệu không chạy', async () => {
  const root = repo();
  try {
    const p = policy(root, ['node check.js']);
    const ok = await executeTool('write_file', { path: 'a.ts', content: 'export const x = 1;\n' }, p);
    assert.equal(ok.ok, true);
    assert.doesNotMatch(ok.output, /Kiểm tra nhanh/);
    const bad = await executeTool('edit_file', { path: 'a.ts', old_string: 'x = 1', new_string: 'x = BAD' }, p);
    assert.equal(bad.ok, true, 'việc ghi vẫn thành công');
    assert.match(bad.output, /⚠ Kiểm tra nhanh lỗi sau khi ghi tệp: `node check.js` → exit 1\nlỗi kiểu ở a\.ts/);
    assert.match(bad.summary, /kiểm tra nhanh lỗi/);
    const doc = await executeTool('write_file', { path: 'GHI-CHU.md', content: 'BAD' }, p);
    assert.doesNotMatch(doc.output, /Kiểm tra nhanh/, 'tệp .md không kích kiểm tra');
    const none = await executeTool('write_file', { path: 'b.ts', content: 'BAD' }, policy(root));
    assert.doesNotMatch(none.output, /Kiểm tra nhanh/, 'dự án không khai báo fastChecks');
    const denied = await executeTool('write_file', { path: 'c.ts', content: '1' }, { ...policy(root, ['git push origin main']) });
    assert.match(denied.output, /bị chặn theo chính sách an toàn/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('claude-cli: hook PostToolUse chạy kiểm tra nhanh sau Edit/Write tệp mã trong thư mục nhiệm vụ', async () => {
  const root = repo();
  try {
    const cfg = { root, deny: [], allowGitCommit: false, fastChecks: ['node check.js'], fastCheckTimeoutSec: 30 };
    fs.writeFileSync(path.join(root, 'a.ts'), 'BAD');
    assert.match((await postCheck({ tool_name: 'Edit', tool_input: { file_path: path.join(root, 'a.ts') } }, cfg))!, /exit 1/);
    assert.equal(await postCheck({ tool_name: 'Read', tool_input: { file_path: path.join(root, 'a.ts') } }, cfg), undefined);
    assert.equal(await postCheck({ tool_name: 'Write', tool_input: { file_path: path.join(root, 'README.md') } }, cfg), undefined);
    assert.equal(await postCheck({ tool_name: 'Write', tool_input: { file_path: path.join(os.tmpdir(), 'ngoai.ts') } }, cfg), undefined);
    fs.writeFileSync(path.join(root, 'a.ts'), 'ok');
    assert.equal(await postCheck({ tool_name: 'Write', tool_input: { file_path: path.join(root, 'a.ts') } }, cfg), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('claudeArgs: có fastChecks thì cài hook PostToolUse cho Edit/Write, không có thì chỉ PreToolUse', () => {
  const req = (fastChecks?: string[]) => ({ allowTools: true, tools: ['Read', 'Edit', 'Bash'], cwd: os.tmpdir(), toolPolicy: { ...policy(os.tmpdir(), fastChecks), fastCheckTimeoutSec: 40 } }) as unknown as RunRequest;
  const hooks = (r: RunRequest) => JSON.parse(claudeArgs({ type: 'claude-cli' } as never, r, 'm').args.at(claudeArgs({ type: 'claude-cli' } as never, r, 'm').args.indexOf('--settings') + 1)!).hooks;
  const h = hooks(req(['npx tsc --noEmit']));
  assert.equal(h.PostToolUse[0].matcher, 'Edit|Write|MultiEdit|NotebookEdit');
  assert.match(h.PostToolUse[0].hooks[0].command, /claude-guard\.js" --post$/);
  assert.equal(h.PostToolUse[0].hooks[0].timeout, 55);
  const env = JSON.parse(claudeArgs({ type: 'claude-cli' } as never, req(['npx tsc --noEmit']), 'm').env.CCODING_GUARD!);
  assert.deepEqual(env.fastChecks, ['npx tsc --noEmit']);
  assert.equal(hooks(req()).PostToolUse, undefined);
});

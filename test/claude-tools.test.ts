import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeCliRuntime, ClaudeStreamParser, cliLimitError, recordedTool } from '../src/runtimes/claude-cli.js';
import type { AgentDef } from '../src/types.js';
import { fakeClaude } from './helpers.js';

test('ClaudeStreamParser: ghi lượt gọi công cụ theo tên CCoding, kèm lỗi khi bị chặn', () => {
  const p = new ClaudeStreamParser();
  const lines = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cd app/server && npm test' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ℹ pass 417' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'C:/Users/admin/workhub/.env' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'CCoding chặn: Read ngoài thư mục làm việc' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: 'app/server/src/a.js' } }] } },
  ];
  for (const l of lines) p.feed(JSON.stringify(l));
  assert.deepEqual(p.toolCalls.map((t) => [t.name, t.ok]), [['run_command', true], ['read_file', false], ['edit_file', true]]);
  assert.equal(p.toolCalls[0].args, 'cd app/server && npm test');
  assert.equal(p.toolCalls[0].outputChars, 'ℹ pass 417'.length);
  assert.match(p.toolCalls[1].error ?? '', /CCoding chặn/);
});

test('ClaudeStreamParser: công cụ tra cứu qua MCP ghi theo tên CCoding (KPI, bằng chứng nhận ra), công cụ MCP khác giữ tên', () => {
  // dạng sự kiện lấy từ lượt chạy `claude -p --mcp-config` thật (01/01/2027)
  const p = new ClaudeStreamParser();
  const lines = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'm1', name: 'mcp__papers__search_papers', input: { query: 'retrieval-augmented generation', sort: 'cited', limit: 2 } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'm1', content: [{ type: 'text', text: 'OpenAlex: 42870 kết quả' }] }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'm2', name: 'mcp__my_srv__run_command', input: { command: 'npm test' } }] } },
  ];
  for (const l of lines) p.feed(JSON.stringify(l));
  assert.deepEqual(p.toolCalls.map((t) => [t.name, t.via, t.ok]), [['search_papers', 'mcp:papers', true], ['mcp__my_srv__run_command', 'mcp:my_srv', true]]);
  assert.equal(p.toolCalls[0].args, 'retrieval-augmented generation');
  assert.deepEqual(recordedTool('WebFetch'), { name: 'fetch_url' });
  assert.deepEqual(recordedTool('mcp__ext__fetch_url'), { name: 'fetch_url', via: 'mcp:ext' });
});

test('cliTools: review qua CLI được chạy lệnh (như toolsFor) nhưng không ghi tệp; lập kế hoạch chỉ đọc', async () => {
  const { cliTools } = await import('../src/orchestrator.js');
  const qa = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash'];
  assert.deepEqual(cliTools(qa, 'exec', 'review'), ['Read', 'Glob', 'Grep', 'Bash']);
  assert.deepEqual(cliTools(qa, 'write', 'review'), ['Read', 'Glob', 'Grep'], 'dự án không cho chạy lệnh thì review cũng không');
  assert.deepEqual(cliTools(qa, 'exec', 'plan'), ['Read', 'Glob', 'Grep']);
  assert.deepEqual(cliTools(qa, 'exec', 'execute'), qa);
  assert.deepEqual(cliTools(qa, 'read', 'execute'), ['Read', 'Glob', 'Grep']);
  assert.deepEqual(cliTools(qa, 'none', 'review'), []);
});

// 01/01/2027: claude -p chạm hạn mức 5 giờ không thoát lỗi mà trả câu "trả lời" do CLI sinh (model <synthetic>) — câu đó bị nhận như
// đầu ra của agent nên nhiệm vụ hỏng dồn dập thay vì chuyển tài nguyên / tạm dừng tới giờ mở lại.
const LIMIT = "You've hit your 5-hour limit · resets 5:10pm (Asia/Bangkok)";
const T0 = Date.parse('2027-01-01T09:52:00Z'); // 16:52 giờ Bangkok
const syntheticLines = (text: string, isError = true) => [
  { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5' },
  { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text }], usage: { input_tokens: 0, output_tokens: 0 } } },
  { type: 'result', subtype: 'success', is_error: isError, result: text, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {} },
];
const parse = (lines: object[]) => {
  const p = new ClaudeStreamParser();
  for (const l of lines) p.feed(JSON.stringify(l));
  return p;
};

test('cliLimitError: câu hạn mức/đăng nhập do claude-cli sinh (<synthetic>, is_error) là lỗi có phân loại + giờ mở lại; câu trả lời thật thì không', () => {
  const quota = cliLimitError(parse(syntheticLines(LIMIT)), T0);
  assert.deepEqual(quota, { message: LIMIT, kind: 'quota', retryAt: Date.parse('2027-01-01T10:10:00Z') });
  // không có cờ is_error nhưng model là <synthetic> — vẫn nhận ra
  assert.equal(cliLimitError(parse(syntheticLines(LIMIT, false)), T0)?.kind, 'quota');
  assert.equal(cliLimitError(parse(syntheticLines('Not logged in · Please run /login')), T0)?.kind, 'auth');
  // lỗi khác của CLI (hết lượt, lỗi lạ) giữ nguyên cách cũ
  assert.equal(cliLimitError(parse([{ type: 'result', subtype: 'error_max_turns', is_error: true, usage: {} }]), T0), undefined);
  // model thật trả lời có nhắc "usage limit" (vd. báo cáo về hạn mức API) — không phải lỗi
  const real = parse([
    { type: 'assistant', message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'API trả 429 khi vượt usage limit.' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'API trả 429 khi vượt usage limit.', usage: { input_tokens: 5, output_tokens: 9 }, modelUsage: { 'claude-sonnet-5-5': {} } },
  ]);
  assert.equal(cliLimitError(real, T0), undefined);
  const report = parse(syntheticLines(`## Tóm tắt\n${LIMIT}`));
  assert.equal(cliLimitError(report, T0), undefined, 'văn bản có cấu trúc báo cáo không bị coi là câu hạn mức');
});

test('claude-cli run(): chạm hạn mức → text rỗng, errorKind quota, retryAt theo giờ mở lại (bộ điều phối mới chuyển tài nguyên / tạm dừng)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-fake-claude-limit-'));
  try {
    const bin = fakeClaude(dir, syntheticLines(LIMIT));
    const rt = new ClaudeCliRuntime({ command: bin } as never, {});
    const r = await rt.run(
      { agent: { id: 'backend-dev' } as AgentDef, phase: 'execute', system: 's', prompt: 'p', model: 'sonnet', cwd: dir, timeoutMs: 20_000, meta: { taskId: 't', department: 'dev', callId: 'c' } },
      {},
    );
    assert.equal(r.text, '');
    assert.equal(r.error, LIMIT);
    assert.equal(r.errorKind, 'quota');
    assert.equal(r.model, 'sonnet', 'ghi model được yêu cầu, không ghi <synthetic>');
    assert.equal(r.estimated, false, 'không ước lượng token cho lượt bị chặn');
    assert.ok(r.retryAt && r.retryAt > Date.now() && r.retryAt - Date.now() <= 24 * 3_600_000, `retryAt ${r.retryAt}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

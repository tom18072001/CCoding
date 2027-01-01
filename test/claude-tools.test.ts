import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeStreamParser, recordedTool } from '../src/runtimes/claude-cli.js';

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

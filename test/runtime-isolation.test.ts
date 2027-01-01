import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { claudeArgs } from '../src/runtimes/claude-cli.js';
import { CodexCliRuntime, KimiCliRuntime, mcpConfigSources } from '../src/runtimes/cli-agents.js';
import { RuntimeError } from '../src/runtimes/errors.js';
import type { AgentDef, RunRequest } from '../src/types.js';

const req = (over: Partial<RunRequest> = {}): RunRequest =>
  ({
    agent: { id: 'backend-dev' } as AgentDef,
    phase: 'execute',
    system: 's',
    prompt: 'p',
    model: 'sonnet',
    cwd: os.tmpdir(),
    tools: ['Read', 'Edit', 'Bash'],
    allowTools: true,
    timeoutMs: 10_000,
    meta: { taskId: 't', department: 'dev', callId: 'c' },
    ...over,
  }) as RunRequest;

test('claude-cli: luôn có --strict-mcp-config và chỉ nạp cấu hình project/local (có công cụ hay không)', () => {
  for (const r of [req(), req({ allowTools: false, tools: [] })]) {
    const { args } = claudeArgs({}, r, 'sonnet');
    assert.ok(args.includes('--strict-mcp-config'), 'thiếu --strict-mcp-config: MCP cấp người dùng và .mcp.json của repo sẽ được nạp');
    const i = args.indexOf('--setting-sources');
    assert.ok(i > 0 && args[i + 1] === 'project,local', 'phải bỏ cấu hình cấp người dùng (plugin, MCP, hook)');
    assert.ok(!args.includes('--mcp-config'), 'chưa cấp MCP server nào cho agent');
  }
  // chỉ tắt khi cấu hình nói rõ
  assert.ok(!claudeArgs({ userSettings: true }, req(), 'sonnet').args.includes('--strict-mcp-config'));
  // extraArgs của cấu hình đứng sau, không làm mất cờ cô lập
  const { args } = claudeArgs({ extraArgs: ['--max-turns', '40'] }, req(), 'sonnet');
  assert.ok(args.indexOf('--strict-mcp-config') < args.indexOf('--max-turns'));
});

test('mcpConfigSources: phát hiện MCP mà Kimi/Codex sẽ tự nạp (người dùng + dự án); tệp rỗng hoặc không có server thì bỏ qua', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mcp-src-'));
  try {
    const home = path.join(root, 'home');
    const cwd = path.join(root, 'repo');
    fs.mkdirSync(path.join(home, '.kimi-code'), { recursive: true });
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const env = {};
    assert.deepEqual(mcpConfigSources('kimi', cwd, env, home), []);
    assert.deepEqual(mcpConfigSources('codex', cwd, env, home), []);

    // Kimi: tệp người dùng không có server → bỏ qua; có server → phát hiện
    fs.writeFileSync(path.join(home, '.kimi-code', 'mcp.json'), JSON.stringify({ mcpServers: {} }));
    assert.deepEqual(mcpConfigSources('kimi', cwd, env, home), []);
    fs.writeFileSync(path.join(home, '.kimi-code', 'mcp.json'), JSON.stringify({ mcpServers: { fs: { command: 'npx' } } }));
    assert.equal(mcpConfigSources('kimi', cwd, env, home).length, 1);
    // KIMI_CODE_HOME đổi thư mục người dùng
    assert.deepEqual(mcpConfigSources('kimi', cwd, { KIMI_CODE_HOME: path.join(root, 'khac') }, home), []);
    fs.rmSync(path.join(home, '.kimi-code', 'mcp.json'));
    // .mcp.json của repo (Kimi đọc như Claude) — tệp hỏng cũng tính là có (không nạp mù)
    fs.writeFileSync(path.join(cwd, '.mcp.json'), '{ hỏng');
    assert.deepEqual(mcpConfigSources('kimi', cwd, env, home), [path.join(cwd, '.mcp.json')]);

    // Codex: config.toml không có mcp_servers → bỏ qua; có bảng [mcp_servers.x] → phát hiện
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5"\n[profiles.a]\nmodel = "o3"\n');
    assert.deepEqual(mcpConfigSources('codex', cwd, env, home), []);
    fs.appendFileSync(path.join(home, '.codex', 'config.toml'), '\n[mcp_servers.docs]\ncommand = "npx"\n');
    assert.equal(mcpConfigSources('codex', cwd, env, home).length, 1);
    fs.mkdirSync(path.join(cwd, '.codex'));
    fs.writeFileSync(path.join(cwd, '.codex', 'config.toml'), 'mcp_servers = { a = { command = "x" } }\n');
    assert.equal(mcpConfigSources('codex', cwd, env, home).length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Kimi/Codex: thư mục làm việc có MCP → từ chối lượt gọi (lỗi fatal, chuyển runtime) trước khi chạy CLI; allowMcp bỏ chặn', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mcp-refuse-'));
  try {
    fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { web: { command: 'npx' } } }));
    fs.mkdirSync(path.join(cwd, '.codex'));
    fs.writeFileSync(path.join(cwd, '.codex', 'config.toml'), '[mcp_servers.web]\ncommand = "npx"\n');
    // lệnh không tồn tại: nếu runtime cố chạy CLI thì lỗi khác hẳn (không phải RuntimeError fatal về MCP)
    const missing = path.join(cwd, 'khong-co-cli');
    for (const rt of [new KimiCliRuntime({ command: missing }, {}), new CodexCliRuntime({ command: missing }, {})]) {
      await assert.rejects(
        () => rt.run(req({ cwd }), {}),
        (e: unknown) => e instanceof RuntimeError && e.kind === 'fatal' && /MCP/.test(e.message) && /allowMcp/.test(e.message),
      );
    }
    // chấp nhận MCP: runtime chạy CLI (ở đây lệnh không tồn tại → kết quả lỗi, không phải lỗi MCP)
    const r = await new KimiCliRuntime({ command: missing, allowMcp: true }, {}).run(req({ cwd }), {}).catch((e: Error) => ({ error: e.message, text: '' }));
    assert.doesNotMatch(String(r.error ?? ''), /MCP server/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

/** Gateway OpenAI giả: luôn trả lời ngắn; không gọi công cụ. */
async function plainGateway() {
  const srv = http.createServer(async (rq, res) => {
    if (rq.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'm' }] }));
    }
    for await (const _ of rq);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ model: 'm', choices: [{ delta: { content: '## Tóm tắt\nXong.' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 5 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1` };
}

test('runtime không có công cụ không nhận bước thực thi/sửa; chỉ còn nó thì tạm dừng chứ không làm "trên giấy"', async () => {
  const gw = await plainGateway();
  const base = loadConfig();
  const mk = (order: string[]) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-notools-'));
    const models = { opus: ['m'], sonnet: ['m'], haiku: ['m'] };
    const app = createApp({
      dataDir,
      workspacesDir: path.join(dataDir, 'workspaces'),
      buffersDir: path.join(dataDir, 'no-buffers'),
      runner: 'process',
      runtime: { ...base.runtime, default: 'auto', order },
      runtimes: {
        notools: { type: 'openai-api', baseUrl: gw.url, tags: 'none', local: false, supportsTools: false },
        tools: { type: 'openai-api', baseUrl: gw.url, tags: 'none', local: false },
      },
      models: { notools: models, tools: models },
      herdr: { ...base.herdr, notify: false, agentPanes: false },
    });
    return { app, dataDir };
  };
  const a = mk(['notools', 'tools']);
  const b = mk(['notools']);
  try {
    const t = a.app.orchestrator.submit({ brief: 'Viết đề cương ngắn', mode: 'department', department: 'research', options: { discussionRounds: 0, review: false } });
    const done = await a.app.orchestrator.waitFor(t.id);
    assert.equal(done.status, 'done', done.error ?? done.pause?.detail);
    const recs = a.app.usage.all({ task: t.id });
    const exec = recs.filter((r) => r.phase === 'execute');
    assert.ok(exec.length > 0);
    assert.ok(exec.every((r) => r.runtime === 'tools'), 'bước thực thi phải chạy trên runtime có công cụ');
    assert.ok(recs.some((r) => r.phase !== 'execute' && r.runtime === 'notools'), 'các bước chỉ viết chữ vẫn dùng runtime đầu bảng');
    assert.ok(a.app.logs.query({ task: t.id, limit: 500 }).some((e) => e.kind === 'runtime.notools'));

    const t2 = b.app.orchestrator.submit({ brief: 'Viết đề cương ngắn', mode: 'department', department: 'research', options: { discussionRounds: 0, review: false } });
    const r2 = await b.app.orchestrator.waitFor(t2.id);
    assert.equal(r2.status, 'paused');
    assert.match(r2.pause?.detail ?? '', /có công cụ/);
    assert.ok(b.app.usage.all({ task: t2.id }).every((r) => r.phase !== 'execute'));
  } finally {
    gw.srv.close();
    for (const x of [a, b]) fs.rmSync(x.dataDir, { recursive: true, force: true });
  }
});

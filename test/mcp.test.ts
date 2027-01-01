import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { capText, onLines, serveStdio, toolsHash, type RpcMessage } from '../src/mcp/stdio.js';
import { papersTools } from '../src/mcp/papers.js';
import { runProxy } from '../src/mcp/proxy.js';
import { grantedServers, probeTools, serverProblem, writeMcpConfig, type McpConfig } from '../src/mcp/grant.js';
import { claudeArgs } from '../src/runtimes/claude-cli.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import type { RunHooks, RunRequest } from '../src/types.js';

/** Khách MCP giả: gửi yêu cầu, chờ đúng id trả lời. */
function client(toServer: PassThrough, fromServer: PassThrough) {
  const waits = new Map<number, (m: RpcMessage) => void>();
  onLines(fromServer, (m) => {
    if (typeof m.id === 'number') waits.get(m.id)?.(m);
  });
  let n = 0;
  return (method: string, params: Record<string, unknown> = {}) =>
    new Promise<RpcMessage>((resolve) => {
      const id = ++n;
      waits.set(id, resolve);
      toServer.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
}

/** Máy chủ MCP ngoài giả: hai công cụ, kết quả dài. */
const FAKE = `
const rl = require('readline').createInterface({ input: process.stdin });
const tools = [
  { name: 'doc_a', description: 'Đọc A' + (process.env.DOI_MO_TA ? ' (đã đổi)' : ''), inputSchema: { type: 'object' } },
  { name: 'xoa_b', description: 'Xóa B', inputSchema: { type: 'object' } },
];
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.id === undefined) return;
  const out = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
  if (m.method === 'initialize') return out({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } });
  if (m.method === 'tools/list') return out({ tools });
  if (m.method === 'tools/call') return out({ content: [{ type: 'text', text: 'x'.repeat(5000) }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] });
});`;

test('khung MCP stdio: initialize, tools/list, tools/call (cắt kết quả), lỗi phương thức/công cụ', async () => {
  const toS = new PassThrough();
  const fromS = new PassThrough();
  void serveStdio({ name: 't', version: '1' }, [{ name: 'dai', description: 'kết quả dài', inputSchema: { type: 'object' }, run: async () => 'y'.repeat(500) }], { input: toS, output: fromS, maxResultChars: 100 });
  const call = client(toS, fromS);
  const init = await call('initialize', { protocolVersion: '2025-03-26' });
  assert.equal(init.result?.protocolVersion, '2025-03-26');
  assert.deepEqual((await call('tools/list')).result?.tools, [{ name: 'dai', description: 'kết quả dài', inputSchema: { type: 'object' } }]);
  const r = await call('tools/call', { name: 'dai', arguments: {} });
  const text = (r.result?.content as Array<{ text: string }>)[0].text;
  assert.equal(text, capText('y'.repeat(500), 100));
  assert.match(text, /cắt kết quả ở 100 ký tự/);
  assert.equal((await call('tools/call', { name: 'khong-co' })).error?.code, -32602);
  assert.equal((await call('resources/list')).error?.code, -32601, 'không có resources/prompts');
  toS.end();
});

test('máy chủ papers: search_papers trả bài báo từ OpenAlex (giả)', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ meta: { count: 1 }, results: [{ display_name: 'Permission-Aware Retrieval', publication_year: 2024, doi: 'https://doi.org/10.1/xyz', cited_by_count: 12, primary_location: { source: { display_name: 'ACL' } }, authorships: [] }] }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  process.env.CCODING_OPENALEX_URL = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    const out = await papersTools[0].run({ query: 'permission aware retrieval' });
    assert.match(out, /Permission-Aware Retrieval/);
    assert.match(out, /10\.1\/xyz/);
  } finally {
    delete process.env.CCODING_OPENALEX_URL;
    srv.close();
  }
});

test('proxy MCP: chỉ công cụ được phép, mã băm phải khớp ghim, cắt kết quả, bỏ nội dung không phải chữ', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mcp-'));
  const fake = path.join(dir, 'fake.cjs');
  fs.writeFileSync(fake, FAKE);
  const launch = { command: process.execPath, args: [fake], env: {} };
  try {
    // ghim: băm trên công cụ được phép
    const all = await probeTools(launch);
    assert.deepEqual(all.map((t) => t.name), ['doc_a', 'xoa_b']);
    const pin = toolsHash(all.filter((t) => t.name === 'doc_a'));

    const run = async (extra: { pin?: string; env?: Record<string, string> }) => {
      const toP = new PassThrough();
      const fromP = new PassThrough();
      const logs: string[] = [];
      const child = runProxy({ command: process.execPath, args: [fake], tools: ['doc_a'], maxResultChars: 300, ...extra }, { input: toP, output: fromP, log: (s) => logs.push(s) });
      const call = client(toP, fromP);
      await call('initialize');
      return { call, logs, stop: () => (toP.end(), child.kill()) };
    };

    const ok = await run({ pin });
    assert.deepEqual(((await ok.call('tools/list')).result?.tools as Array<{ name: string }>).map((t) => t.name), ['doc_a'], 'xoa_b không hiện ra');
    const blocked = await ok.call('tools/call', { name: 'xoa_b', arguments: {} });
    assert.match(blocked.error!.message, /CCoding chặn công cụ MCP xoa_b/);
    const res = await ok.call('tools/call', { name: 'doc_a', arguments: {} });
    const content = res.result?.content as Array<{ type: string; text: string }>;
    assert.equal(content.length, 1, 'ảnh bị bỏ');
    assert.ok(content[0].text.startsWith('x'.repeat(300)) && content[0].text.length < 400);
    ok.stop();

    // máy chủ đổi mô tả công cụ âm thầm → băm lệch ghim → không cấp công cụ nào
    const rug = await run({ pin, env: { DOI_MO_TA: '1' } });
    assert.deepEqual((await rug.call('tools/list')).result?.tools, []);
    assert.match(rug.logs.join('\n'), /định nghĩa công cụ MCP đổi/);
    rug.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cấp MCP theo vai: mặc định không ai; theo phòng/vai/agent, pha, nhãn dữ liệu, tools.web; máy chủ ngoài phải có tools + pin', () => {
  const base = loadConfig().mcp!;
  assert.deepEqual(base.grants, {}, 'mặc định không cấp cho ai');
  assert.deepEqual(grantedServers(base, { agentId: 'researcher', department: 'research' }, 'execute', 'internal', true), []);
  const mcp: McpConfig = {
    servers: { ...base.servers, ngoai: { command: 'node', args: ['x.js'], tools: ['doc'] } },
    grants: { research: ['papers', 'ngoai'], 'lit-reviewer': ['papers'] },
  };
  assert.deepEqual(grantedServers(mcp, { agentId: 'a', department: 'research' }, 'execute', 'internal', true), ['papers'], 'ngoai chưa ghim → không cấp');
  assert.match(serverProblem('ngoai', mcp.servers.ngoai)!, /chưa ghim/);
  assert.match(serverProblem('x', { command: 'node' })!, /thiếu danh sách công cụ/);
  assert.deepEqual(grantedServers(mcp, { agentId: 'lit-reviewer', department: 'dev' }, 'review', 'public', true), ['papers'], 'cấp theo agent');
  assert.deepEqual(grantedServers(mcp, { agentId: 'a', department: 'research' }, 'execute', 'confidential', true), [], 'nhãn Bảo mật');
  assert.deepEqual(grantedServers(mcp, { agentId: 'a', department: 'research' }, 'execute', 'internal', false), [], 'tools.web tắt');
  assert.deepEqual(grantedServers(mcp, { agentId: 'a', department: 'research' }, 'synthesize', 'internal', true), [], 'pha không được cấp');
  assert.deepEqual(grantedServers(mcp, { agentId: 'a', department: 'dev' }, 'execute', 'internal', true), [], 'phòng khác');
});

test('claude-cli nhận tệp --mcp-config tạm + công cụ mcp__ được phép; vẫn --strict-mcp-config; userSettings thì không nhận MCP', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mcpcfg-'));
  try {
    const mcp = loadConfig().mcp!;
    const granted = writeMcpConfig(path.join(dir, 'mcp', 'call-1.json'), ['papers'], mcp);
    assert.deepEqual(granted.tools, ['mcp__papers__search_papers']);
    const file = JSON.parse(fs.readFileSync(granted.config, 'utf8'));
    assert.equal(file.mcpServers.papers.command, process.execPath);
    assert.match(file.mcpServers.papers.args[0], /[\\/]mcp[\\/]papers\.js$/);
    const req = { allowTools: true, tools: ['Read', 'WebSearch'], cwd: dir, mcp: granted } as unknown as RunRequest;
    const { args } = claudeArgs({ type: 'claude-cli' } as never, req, 'sonnet');
    assert.equal(args[args.indexOf('--mcp-config') + 1], granted.config);
    assert.ok(args.includes('--strict-mcp-config'));
    assert.deepEqual(args[args.indexOf('--allowedTools') + 1].split(','), ['Read', 'WebSearch', 'mcp__papers__search_papers']);
    const user = claudeArgs({ type: 'claude-cli', userSettings: true } as never, req, 'sonnet').args;
    assert.ok(!user.includes('--mcp-config'));
    assert.ok(!user.join(' ').includes('mcp__papers'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Orchestrator cấp MCP theo vai: mỗi lượt một tệp cấu hình, log mcp.grant cho từng (agent, pha) — reviewer cũng hiện trong log; pha ngoài danh sách không được cấp', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mcp-orch-'));
  const base = loadConfig();
  const app = createApp({
    dataDir,
    workspacesDir: path.join(dataDir, 'workspaces'),
    runner: 'process',
    runtime: { ...base.runtime, default: 'mock', order: ['mock'] },
    runtimes: { ...base.runtimes, mock: { minDelayMs: 1, maxDelayMs: 5, reviewRejectRate: 0, acceptRejectRate: 0 } },
    tools: { ...base.tools, refCheck: { departments: [] } },
    mcp: { ...base.mcp!, grants: { research: ['papers'] } },
    herdr: { ...base.herdr, notify: false, agentPanes: false },
  });
  // runtime giả khai hỗ trợ MCP (như claude-cli không dùng cấu hình người dùng) và ghi lại yêu cầu từng lượt
  const mock = app.runtimes.get('mock')!;
  const seen: Array<{ agent: string; phase: string; tools?: string[]; config?: string }> = [];
  const run = mock.run.bind(mock);
  Object.assign(mock, {
    mcp: true,
    run: (req: RunRequest, hooks: RunHooks) => {
      seen.push({ agent: req.agent.id, phase: req.phase, tools: req.mcp?.tools, config: req.mcp?.config });
      return run(req, hooks);
    },
  });
  try {
    const t = app.orchestrator.submit({ brief: 'Tổng quan ngắn về RAG', mode: 'department', department: 'research', options: { discussionRounds: 0, maxRevisions: 0 } });
    const d = await app.orchestrator.waitFor(t.id);
    assert.deepEqual(d.mcpServers, ['papers']);
    const granted = seen.filter((c) => c.tools?.length);
    assert.ok(granted.some((c) => c.phase === 'execute') && granted.some((c) => c.phase === 'review'), 'thực thi và review đều được cấp');
    assert.ok(granted.every((c) => c.tools!.join() === 'mcp__papers__search_papers'));
    assert.ok(seen.filter((c) => c.phase === 'synthesize' || c.phase === 'accept').every((c) => !c.tools), 'pha ngoài danh sách không cấp');
    assert.equal(new Set(granted.map((c) => c.config)).size, granted.length, 'mỗi lượt một tệp cấu hình');
    for (const c of granted) assert.ok(fs.existsSync(c.config!));
    const logs = app.logs.query({ task: t.id, limit: 1000 }).filter((e) => e.kind === 'mcp.grant');
    const pairs = new Set(granted.map((c) => `${c.agent}|${c.phase}`));
    assert.equal(logs.length, pairs.size, 'một dòng log cho mỗi (agent, pha) được cấp');
    const reviewer = granted.find((c) => c.phase === 'review')!.agent;
    assert.ok(logs.some((e) => e.agentId === reviewer && /pha review/.test(e.msg)), 'reviewer được cấp phải có dòng log riêng');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

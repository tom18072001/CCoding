import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { Herdr, type LogGroup } from '../src/herdr.js';
import type { AgentDef, DepartmentDef } from '../src/types.js';

/** Pane của herdr giả: đúng các trường `pane list` / `pane get` trả về mà CCoding dùng. */
interface FakePane {
  pane_id: string;
  label: string | null;
  tab_id: string;
  workspace_id: string;
}

/**
 * herdr giả chạy trong tiến trình (thay `Herdr.exec`): giữ workspace/tab/pane kèm nhãn như herdr thật,
 * ghi lại mọi lệnh. Pane tạo mới có id `<ws>:n<k>` và chưa có nhãn cho tới khi `pane rename`.
 */
class FakeHerdr {
  workspaces = new Map<string, string>(); // id -> nhãn
  panes = new Map<string, FakePane>();
  calls: string[][] = [];
  private seq = 0;

  workspace(id: string, label: string): this {
    this.workspaces.set(id, label);
    return this;
  }

  pane(pane_id: string, tab_id: string, label: string | null): this {
    this.panes.set(pane_id, { pane_id, tab_id, label, workspace_id: pane_id.split(':')[0] });
    return this;
  }

  private newPane(ws: string, tab: string): FakePane {
    const p = { pane_id: `${ws}:n${++this.seq}`, tab_id: tab, label: null, workspace_id: ws };
    this.panes.set(p.pane_id, p);
    return p;
  }

  private newWorkspace(label: string): string {
    const id = `wN${++this.seq}`;
    this.workspaces.set(id, label);
    return id;
  }

  exec = async (args: string[]): Promise<any> => {
    this.calls.push(args);
    const opt = (name: string) => args[args.indexOf(name) + 1];
    const k = `${args[0]} ${args[1]}`;
    if (k === 'pane list') {
      const ws = opt('--workspace');
      if (!this.workspaces.has(ws)) throw new Error('herdr pane list: workspace_not_found');
      return { result: { type: 'pane_list', panes: [...this.panes.values()].filter((p) => p.workspace_id === ws).map((p) => ({ ...p })) } };
    }
    if (k === 'pane get') {
      const p = this.panes.get(args[2]);
      if (!p) throw new Error('herdr pane get: pane_not_found');
      return { result: { type: 'pane_info', pane: { ...p } } };
    }
    if (k === 'pane split') {
      const src = this.panes.get(args[2]);
      if (!src) throw new Error('herdr pane split: pane_not_found');
      return { result: { pane: { ...this.newPane(src.workspace_id, src.tab_id) } } };
    }
    if (k === 'pane rename') {
      this.panes.get(args[2])!.label = args[3];
      return {};
    }
    if (k === 'tab create') {
      const ws = opt('--workspace');
      const tab = `${ws}:t${++this.seq}`;
      return { result: { tab: { tab_id: tab }, root_pane: { ...this.newPane(ws, tab) } } };
    }
    if (k === 'workspace create') {
      const ws = this.newWorkspace(opt('--label'));
      const tab = `${ws}:t1`;
      return { result: { workspace: { workspace_id: ws }, tab: { tab_id: tab }, root_pane: { ...this.newPane(ws, tab) } } };
    }
    if (k === 'workspace list') return { result: { type: 'workspace_list', workspaces: [...this.workspaces].map(([workspace_id, label]) => ({ workspace_id, label })) } };
    if (k === 'workspace close') {
      if (!this.workspaces.delete(args[2])) throw new Error('herdr workspace close: workspace_not_found');
      for (const [id, p] of this.panes) if (p.workspace_id === args[2]) this.panes.delete(id);
      return {};
    }
    return {}; // tab rename, pane run, report-*
  };

  splits(): string[] {
    return this.calls.filter((c) => c[0] === 'pane' && c[1] === 'split').map((c) => c[2]);
  }

  withLabel(label: string): string[] {
    return [...this.workspaces].filter(([, l]) => l === label).map(([id]) => id);
  }
}

const agent = (id: string, short: string, department: string) => ({ id, short, name: short, title: short, department }) as AgentDef;
const dept = (id: string, short: string) => ({ id, short, name: short }) as DepartmentDef;
const DEV = dept('dev', 'Sản phẩm');

/** Herdr với thư mục dữ liệu tạm, data/herdr.json ghi sẵn `state`, lệnh herdr đi vào `fake`. */
function setup(fake: FakeHerdr, state: Record<string, unknown>, herdr: Record<string, unknown> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccoding-herdr-'));
  fs.writeFileSync(path.join(dataDir, 'herdr.json'), JSON.stringify({ session: 'ccoding', tabs: {}, tabPanes: {}, panes: {}, ...state }));
  const base = loadConfig();
  const h = new Herdr({ ...base, dataDir, herdr: { ...base.herdr, notify: false, services: [], ...herdr } });
  h.exec = fake.exec as Herdr['exec'];
  h.ensureServer = async () => undefined;
  const file = path.join(dataDir, 'herdr.json');
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const write = (s: unknown) => fs.writeFileSync(file, JSON.stringify(s));
  return { h, saved, write, cleanup: () => fs.rmSync(dataDir, { recursive: true, force: true }) };
}

test('ensureAgentPane: pane không nhãn không được dùng lại (pane vừa tách, chưa đặt tên)', async () => {
  const fake = new FakeHerdr().workspace('w1', 'CCoding Office').pane('w1:p5', 'w1:t3', 'dev-log').pane('w1:p8', 'w1:t3', null);
  const { h, saved, cleanup } = setup(fake, { workspaceId: 'w1', tabs: { dev: 'w1:t3' }, tabPanes: { dev: ['w1:p5', 'w1:p8'] }, panes: { 'backend-dev': 'w1:p8' } });
  try {
    const pane = await h.ensureAgentPane(agent('backend-dev', 'Backend', 'dev'), DEV);
    assert.notEqual(pane, 'w1:p8', 'pane không nhãn bị nhận làm pane của Backend');
    assert.equal(fake.panes.get(pane)?.label, 'Backend');
    assert.equal(fake.panes.get(pane)?.tab_id, 'w1:t3');
    assert.equal(saved().panes['backend-dev'], pane);
  } finally {
    cleanup();
  }
});

test('ensureAgentPane: pane đúng nhãn nhưng nằm ở tab khác không được dùng lại', async () => {
  // 01/01/2027: senior-swe trỏ w1:pQ, pane đó nằm trong tab Bench w1:t7
  const fake = new FakeHerdr().workspace('w1', 'CCoding Office').pane('w1:p5', 'w1:t3', 'dev-log').pane('w1:pQ', 'w1:t7', 'Senior SE');
  const { h, cleanup } = setup(fake, { workspaceId: 'w1', tabs: { dev: 'w1:t3' }, tabPanes: { dev: ['w1:p5'] }, panes: { 'senior-swe': 'w1:pQ' } });
  try {
    const pane = await h.ensureAgentPane(agent('senior-swe', 'Senior SE', 'dev'), DEV);
    assert.notEqual(pane, 'w1:pQ', 'dùng lại pane nằm ngoài tab của phòng');
    assert.equal(fake.panes.get(pane)?.tab_id, 'w1:t3');
    assert.equal(fake.panes.get(pane)?.label, 'Senior SE');
  } finally {
    cleanup();
  }
});

test('ensureAgentPane: pane mới luôn được tách trong tab của phòng, tabPanes bỏ pane ở tab khác', async () => {
  const fake = new FakeHerdr()
    .workspace('w1', 'CCoding Office')
    .pane('w1:p5', 'w1:t3', 'dev-log')
    .pane('w1:p9', 'w1:t3', 'Kiến trúc')
    .pane('w1:pT', 'w1:t7', 'bench')
    .pane('w1:pV', 'w1:t7', 'claude');
  // tabPanes.dev còn giữ hai pane nay nằm trong tab Bench, đứng cuối danh sách
  const { h, saved, cleanup } = setup(fake, {
    workspaceId: 'w1',
    tabs: { dev: 'w1:t3' },
    tabPanes: { dev: ['w1:p5', 'w1:p9', 'w1:pT', 'w1:pV'] },
    panes: { 'solution-architect': 'w1:p9' },
  });
  try {
    const pane = await h.ensureAgentPane(agent('data-engineer', 'Data', 'dev'), DEV);
    assert.deepEqual(fake.splits().map((p) => fake.panes.get(p)?.tab_id), ['w1:t3'], 'pane agent được tách từ pane ở tab khác');
    assert.equal(fake.panes.get(pane)?.tab_id, 'w1:t3');
    const list: string[] = saved().tabPanes.dev;
    assert.ok(list.every((p) => fake.panes.get(p)?.tab_id === 'w1:t3'), `tabPanes.dev còn pane ngoài tab: ${list.join(', ')}`);
    assert.deepEqual(list, ['w1:p5', 'w1:p9', pane]);
  } finally {
    cleanup();
  }
});

test('ensureAgentPane: herdr đánh số lại pane → tìm lại pane và tab của phòng theo nhãn, không tách thêm', async () => {
  // sau khi khôi phục: tab phòng nay là w1:t9, pane của dev-lead nay là w1:p3; w1:pS là một pane mới chưa có nhãn
  const fake = new FakeHerdr()
    .workspace('w1', 'CCoding Office')
    .pane('w1:p2', 'w1:t9', 'dev-log')
    .pane('w1:p3', 'w1:t9', 'Trưởng nhóm')
    .pane('w1:pS', 'w1:t9', null)
    .pane('w1:p5', 'w1:t3', 'tokens');
  const { h, saved, cleanup } = setup(fake, { workspaceId: 'w1', tabs: { dev: 'w1:t3' }, tabPanes: { dev: ['w1:p5', 'w1:pS'] }, panes: { 'dev-lead': 'w1:pS' } });
  try {
    const pane = await h.ensureAgentPane(agent('dev-lead', 'Trưởng nhóm', 'dev'), DEV);
    assert.equal(pane, 'w1:p3');
    assert.deepEqual(fake.splits(), []);
    assert.equal(fake.calls.filter((c) => c[0] === 'tab' && c[1] === 'create').length, 0, 'dựng thêm tab phòng trong khi tab cũ còn');
    assert.equal(saved().tabs.dev, 'w1:t9');
    assert.equal(saved().tabPanes.dev[0], 'w1:p2');
  } finally {
    cleanup();
  }
});

test('up: đối chiếu bố cục với pane list sau khi herdr khôi phục phiên và đánh số lại pane', async () => {
  const fake = new FakeHerdr()
    .workspace('w1', 'CCoding Office')
    // tab Văn phòng: pane server nay là w1:p2, id cũ w1:p1 là pane tokens
    .pane('w1:p1', 'w1:t1', 'tokens')
    .pane('w1:p2', 'w1:t1', 'server')
    // tab Dịch vụ: bifrost nay là w1:pB, id cũ w1:p4 là pane logs
    .pane('w1:p4', 'w1:t1', 'logs')
    .pane('w1:pB', 'w1:t2', 'bifrost')
    // tab Sản phẩm
    .pane('w1:p5', 'w1:t3', 'dev-log')
    .pane('w1:pA', 'w1:t3', 'QA')
    .pane('w1:pS', 'w1:t3', null)
    .pane('w1:pX', 'w1:t3', 'Trưởng nhóm')
    // tab Điều phối
    .pane('w1:p7', 'w1:t5', 'office-log')
    .pane('w1:p8', 'w1:t5', 'Điều phối')
    // tab Bench của Tom
    .pane('w1:pQ', 'w1:t7', 'claude')
    .pane('w1:pT', 'w1:t7', 'bench');
  const { h, saved, cleanup } = setup(
    fake,
    {
      workspaceId: 'w1',
      officeTabId: 'w1:t1',
      serverPaneId: 'w1:p1',
      serviceTabId: 'w1:t2',
      servicePanes: { bifrost: 'w1:p4' },
      tabs: { dev: 'w1:t3', office: 'w1:t5' },
      tabPanes: { dev: ['w1:p5', 'w1:p8', 'w1:pA', 'w1:pQ', 'w1:pS', 'w1:pT'], office: ['w1:p7', 'w1:p8'] },
      panes: { orchestrator: 'w1:p8', 'backend-dev': 'w1:p8', 'qa-tester': 'w1:pA', 'senior-swe': 'w1:pQ', 'dev-lead': 'w1:pS' },
    },
    { services: [{ label: 'bifrost', command: 'npx -y @maximhq/bifrost' }] },
  );
  const agents = [
    agent('orchestrator', 'Điều phối', 'office'),
    agent('backend-dev', 'Backend', 'dev'),
    agent('qa-tester', 'QA', 'dev'),
    agent('senior-swe', 'Senior SE', 'dev'),
    agent('dev-lead', 'Trưởng nhóm', 'dev'),
  ];
  try {
    const notes = await h.up([DEV], { agents });
    const s = saved();
    // không dựng lại văn phòng, không chạy serve/bifrost vào pane khác
    assert.deepEqual(fake.calls.filter((c) => c[0] === 'workspace' && c[1] === 'create'), []);
    assert.deepEqual(fake.calls.filter((c) => c[1] === 'run'), []);
    assert.equal(s.serverPaneId, 'w1:p2');
    assert.deepEqual(s.servicePanes, { bifrost: 'w1:pB' });
    // pane agent: chỉ giữ pane đúng nhãn trong tab của phòng, tìm lại dev-lead theo nhãn
    assert.deepEqual(s.panes, { orchestrator: 'w1:p8', 'qa-tester': 'w1:pA', 'dev-lead': 'w1:pX' });
    assert.ok(notes.some((n) => n.includes('backend-dev') && n.includes('senior-swe')), notes.join('\n'));
    // tabPanes chỉ còn pane trong đúng tab của phòng
    for (const [d, tab] of Object.entries(s.tabs as Record<string, string>))
      assert.ok(
        (s.tabPanes[d] as string[]).every((p) => fake.panes.get(p)?.tab_id === tab),
        `tabPanes.${d} còn pane ngoài tab ${tab}: ${s.tabPanes[d].join(', ')}`,
      );
    assert.equal(s.tabPanes.dev[0], 'w1:p5');
    assert.equal(s.tabPanes.office[0], 'w1:p7');
    // backend-dev lần sau được tách pane mới trong tab Sản phẩm, không nhận pane Điều phối
    const backend = await h.ensureAgentPane(agents[1], DEV);
    assert.equal(fake.panes.get(backend)?.tab_id, 'w1:t3');
    assert.equal(fake.panes.get(backend)?.label, 'Backend');
  } finally {
    cleanup();
  }
});

test('up: không biết danh sách agent → bỏ pane không nhãn, ngoài tab phòng ban hoặc bị hai agent cùng trỏ', async () => {
  const fake = new FakeHerdr()
    .workspace('w1', 'CCoding Office')
    .pane('w1:p1', 'w1:t1', 'server')
    .pane('w1:p5', 'w1:t3', 'dev-log')
    .pane('w1:pA', 'w1:t3', 'QA')
    .pane('w1:pS', 'w1:t3', null)
    .pane('w1:p8', 'w1:t3', 'Backend')
    .pane('w1:pQ', 'w1:t7', 'claude');
  const { h, saved, cleanup } = setup(fake, {
    workspaceId: 'w1',
    serverPaneId: 'w1:p1',
    tabs: { dev: 'w1:t3' },
    tabPanes: { dev: ['w1:p5'] },
    panes: { 'qa-tester': 'w1:pA', 'dev-lead': 'w1:pS', 'senior-swe': 'w1:pQ', orchestrator: 'w1:p8', 'backend-dev': 'w1:p8' },
  });
  try {
    await h.up([DEV]);
    assert.deepEqual(saved().panes, { 'qa-tester': 'w1:pA' });
  } finally {
    cleanup();
  }
});

test('up: pane server không còn (không pane nào mang nhãn server) → dựng lại văn phòng', async () => {
  const fake = new FakeHerdr().workspace('w1', 'CCoding Office').pane('w1:p1', 'w1:t1', 'claude');
  const { h, saved, cleanup } = setup(fake, { workspaceId: 'w1', serverPaneId: 'w1:p1' });
  try {
    const notes = await h.up([DEV], { startServer: false });
    assert.ok(notes[0].startsWith('Tạo workspace'), notes.join('\n'));
    const s = saved();
    assert.notEqual(s.workspaceId, 'w1');
    assert.equal(fake.panes.get(s.serverPaneId)?.label, 'server');
    assert.equal(fake.panes.get(s.tabPanes.dev[0])?.label, 'dev-log');
  } finally {
    cleanup();
  }
});

test('down: không đóng workspace khi id đã lưu nay là workspace khác', async () => {
  const fake = new FakeHerdr().workspace('w1', 'Tom · thử nghiệm').workspace('w2', 'CCoding Office');
  const { h, saved, cleanup } = setup(fake, { workspaceId: 'w1', serverPaneId: 'w1:p1' });
  try {
    await h.down();
    assert.equal(fake.workspaces.get('w1'), 'Tom · thử nghiệm');
    assert.equal(saved().workspaceId, undefined);
    // id đã lưu đúng là văn phòng thì đóng như trước
    const other = setup(fake, { workspaceId: 'w2' });
    await other.h.down();
    assert.ok(!fake.workspaces.has('w2'));
    other.cleanup();
  } finally {
    cleanup();
  }
});

test('upLogSpaces: nhận diện space log bằng nhãn — không dựng trùng, không đóng workspace khác', async () => {
  const groups: LogGroup[] = [{ id: 'dev', short: 'Sản phẩm', agents: [] }];
  const fake = new FakeHerdr()
    // bộ space log cũ được herdr khôi phục dưới id mới (shell rỗng)
    .workspace('wE', 'Log · Hệ thống')
    .pane('wE:p1', 'wE:t1', 'toàn hệ thống')
    .workspace('wF', 'Log · Nhiệm vụ')
    .pane('wF:p1', 'wF:t1', 'nhiệm vụ mới nhất')
    // id đã lưu cho space Phòng ban nay là workspace riêng của Tom
    .workspace('wD', 'Tom · thử nghiệm')
    .pane('wD:p1', 'wD:t1', 'claude');
  const { h, saved, write, cleanup } = setup(
    fake,
    {
      logSpaces: {
        system: { workspaceId: 'wB', label: 'Log · Hệ thống', tabs: { main: 'wB:t1' }, panes: { all: 'wB:p1' } },
        tasks: { workspaceId: 'wC', label: 'Log · Nhiệm vụ', tabs: { main: 'wC:t1' }, panes: { latest: 'wC:p1' } },
        departments: { workspaceId: 'wD', label: 'Log · Phòng ban', tabs: { main: 'wD:t1' }, panes: { dev: 'wD:p1' } },
      },
    },
    { logSpaces: { enabled: true, agents: false } },
  );
  try {
    await h.upLogSpaces(groups);
    for (const label of ['Log · Hệ thống', 'Log · Nhiệm vụ', 'Log · Phòng ban']) assert.equal(fake.withLabel(label).length, 1, `${label}: ${fake.withLabel(label).join(', ')}`);
    assert.ok(!fake.workspaces.has('wE') && !fake.workspaces.has('wF'), 'bản khôi phục cũ chưa được đóng');
    assert.equal(fake.workspaces.get('wD'), 'Tom · thử nghiệm', 'đóng nhầm workspace của người dùng');
    const s = saved();
    for (const sp of Object.values(s.logSpaces) as Array<{ workspaceId: string; label: string }>) assert.equal(fake.workspaces.get(sp.workspaceId), sp.label);

    // gọi lại: giữ nguyên
    const created = fake.calls.filter((c) => c[0] === 'workspace' && c[1] === 'create').length;
    const again = await h.upLogSpaces(groups);
    assert.ok(again.every((n) => n.includes('đã có')), again.join('\n'));
    assert.equal(fake.calls.filter((c) => c[0] === 'workspace' && c[1] === 'create').length, created);

    // --rebuild và đóng space log: chỉ đóng workspace mang nhãn space log
    const st = saved();
    st.logSpaces.tasks.workspaceId = 'wD';
    write(st);
    await h.upLogSpaces(groups, { rebuild: true });
    assert.equal(fake.workspaces.get('wD'), 'Tom · thử nghiệm');
    for (const label of ['Log · Hệ thống', 'Log · Nhiệm vụ', 'Log · Phòng ban']) assert.equal(fake.withLabel(label).length, 1);
    const st2 = saved();
    st2.logSpaces.system.workspaceId = 'wD';
    write(st2);
    assert.equal(await h.downLogSpaces(), 3);
    assert.deepEqual([...fake.workspaces.keys()], ['wD']);
  } finally {
    cleanup();
  }
});

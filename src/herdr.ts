import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { quickRun, resolveCommand, runProcess } from './runtimes/spawn.js';
import { readJsonFile, writeJsonAtomic } from './util/fsx.js';
import type { Config } from './config.js';
import type { AgentDef, DepartmentDef, Usage } from './types.js';
import { totalTokens } from './types.js';

interface HerdrState {
  session: string;
  workspaceId?: string;
  officeTabId?: string;
  serverPaneId?: string;
  tabs: Record<string, string>; // dept -> tab id
  tabPanes: Record<string, string[]>; // dept -> pane ids (theo thứ tự tạo)
  panes: Record<string, string>; // agent -> pane id
  serviceTabId?: string;
  servicePanes?: Record<string, string>; // nhãn dịch vụ -> pane id
  /** Các space log riêng (mỗi space là một workspace herdr trên cột space). */
  logSpaces?: Record<string, LogSpace>;
}

interface LogSpace {
  workspaceId: string;
  label: string;
  tabs: Record<string, string>; // khóa tab -> tab id
  panes: Record<string, string>; // khóa pane (vd. "all", "dev/backend-dev") -> pane id
}

/** Một pane theo `herdr pane list` (chỉ các trường CCoding dùng). */
interface PaneInfo {
  pane_id: string;
  label?: string | null;
  tab_id?: string;
  workspace_id?: string;
}

type PaneMap = Map<string, PaneInfo>;

/** Nhóm agent theo phòng ban để dựng space "Log · Agent" (gồm cả văn phòng điều phối). */
export interface LogGroup {
  id: string;
  short: string;
  agents: AgentDef[];
}

interface LogPaneSpec {
  key: string;
  label: string;
  command: string;
}

interface LogSpaceSpec {
  key: string;
  label: string;
  cwd: string;
  tabs: Array<{ key: string; label: string; panes: LogPaneSpec[] }>;
}

/**
 * Tích hợp herdr (agent multiplexer chạy trong terminal):
 *  - `ccoding herdr up` dựng workspace "CCoding Office": server, log, token, mỗi phòng ban một tab.
 *  - Runner "herdr": mỗi agent có pane riêng; lượt làm việc chạy thật trong pane đó và
 *    báo trạng thái (working/idle) + số token lên sidebar của herdr.
 *  - Tách (ctrl+b q) thì mọi thứ vẫn chạy nền; gõ `herdr --session ccoding` để vào lại.
 */
export class Herdr {
  private stateFile: string;
  state: HerdrState;

  constructor(private config: Config) {
    this.stateFile = path.join(config.dataDir, 'herdr.json');
    this.state = readJsonFile<HerdrState>(this.stateFile, { session: config.herdr.session, tabs: {}, tabPanes: {}, panes: {} });
    this.state.tabs ??= {};
    this.state.tabPanes ??= {};
    this.state.panes ??= {};
  }

  bin(): string {
    if (this.config.herdr.bin) return this.config.herdr.bin;
    if (process.env.HERDR_BIN_PATH) return process.env.HERDR_BIN_PATH;
    if (resolveCommand('herdr')) return 'herdr';
    const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
    const candidates = [
      path.join(home, '.herdr', 'packages', 'standalone', 'current', 'herdr.exe'),
      path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Herdr', 'bin', 'herdr.exe'),
      path.join(home, '.local', 'bin', 'herdr'),
    ];
    return candidates.find((c) => c && fs.existsSync(c)) ?? 'herdr';
  }

  /** Đang chạy bên trong một pane của herdr? */
  insideHerdr(): boolean {
    return process.env.HERDR_ENV === '1' && !!process.env.HERDR_SOCKET_PATH;
  }

  private sessionArgs(): string[] {
    return this.insideHerdr() ? [] : ['--session', this.state.session];
  }

  reload(): void {
    const s = readJsonFile<HerdrState | null>(this.stateFile, null);
    if (s) this.state = { ...s, tabs: s.tabs ?? {}, tabPanes: s.tabPanes ?? {}, panes: s.panes ?? {} };
  }

  private save(): void {
    writeJsonAtomic(this.stateFile, this.state);
  }

  async exec<T = any>(args: string[], timeoutMs = 20000): Promise<T> {
    const r = await runProcess({ cmd: this.bin(), args: [...this.sessionArgs(), ...args], cwd: this.config.root, timeoutMs });
    if (r.code !== 0) throw new Error(`herdr ${args.slice(0, 2).join(' ')}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    const out = r.stdout.trim();
    if (!out) return {} as T;
    try {
      return JSON.parse(out) as T;
    } catch {
      return { text: out } as T;
    }
  }

  async version(): Promise<string | undefined> {
    const r = await quickRun(this.bin(), ['--version']);
    return r.ok ? r.out : undefined;
  }

  async serverRunning(): Promise<boolean> {
    const r = await quickRun(this.bin(), [...this.sessionArgs(), 'status', 'server']);
    return /status:\s*running/i.test(r.out);
  }

  async ensureServer(): Promise<void> {
    if (await this.serverRunning()) return;
    const child = spawn(this.bin(), [...this.sessionArgs(), 'server'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: this.config.root,
    });
    child.unref();
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (await this.serverRunning()) return;
    }
    throw new Error('Không khởi động được herdr server');
  }

  /** Các pane của một workspace theo id, kèm nhãn và tab — một lượt gọi thay cho `pane get` từng pane. */
  private async listPanes(workspaceId = this.state.workspaceId): Promise<PaneMap> {
    if (!workspaceId) return new Map();
    const r = await this.exec(['pane', 'list', '--workspace', workspaceId], 8000);
    return new Map(((r?.result?.panes ?? []) as PaneInfo[]).map((p) => [p.pane_id, p]));
  }

  /** Nhãn các workspace đang mở, theo id. */
  private async workspaceLabels(): Promise<Map<string, string>> {
    const r = await this.exec(['workspace', 'list'], 8000);
    return new Map(((r?.result?.workspaces ?? []) as Array<{ workspace_id: string; label: string }>).map((w) => [w.workspace_id, w.label]));
  }

  /**
   * Pane mang nhãn `label` (và nằm trong tab `tabId` nếu có): ưu tiên id đã lưu, không thì tìm theo nhãn.
   * Không tin id đã lưu vì herdr đánh số lại pane khi khôi phục phiên (dừng rồi bật lại, 01/01/2027), nên id cũ có thể
   * đang là pane khác. Pane không nhãn (vừa tách, chưa kịp đặt tên) không bao giờ khớp.
   */
  private static pick(list: PaneMap, id: string | undefined, label: string, tabId?: string): string | undefined {
    const ok = (p?: PaneInfo) => !!p?.label && p.label === label && (!tabId || p.tab_id === tabId);
    if (id && ok(list.get(id))) return id;
    for (const p of list.values()) if (ok(p)) return p.pane_id;
    return undefined;
  }

  /**
   * Đối chiếu tab của phòng với `pane list`. Tab được nhận diện bằng pane log `<phòng>-log`, vì id tab cũng có thể đổi
   * khi herdr khôi phục phiên. Danh sách pane của phòng chỉ giữ pane còn sống trong đúng tab đó. Trả về id tab; nếu
   * không còn pane log của phòng thì gỡ tham chiếu và trả về undefined.
   */
  private syncDept(dept: string, list: PaneMap): string | undefined {
    const label = `${dept}-log`;
    const known = this.state.tabPanes[dept] ?? [];
    const log = Herdr.pick(list, known[0], label, this.state.tabs[dept]) ?? Herdr.pick(list, undefined, label);
    if (!log) {
      delete this.state.tabs[dept];
      delete this.state.tabPanes[dept];
      return undefined;
    }
    const tab = list.get(log)!.tab_id!;
    this.state.tabs[dept] = tab;
    // trước đây danh sách còn giữ pane nằm ở tab khác, nên pane agent mới bị tách ra ở đó (Senior SE, TP Sản phẩm trong tab Bench)
    this.state.tabPanes[dept] = [...new Set([log, ...known.filter((p) => list.get(p)?.tab_id === tab)])];
    return tab;
  }

  /** Gắn pane cho agent. Id có thể trùng id cũ mà state còn giữ ở agent hoặc phòng khác, nên gỡ các tham chiếu đó. */
  private claim(agentId: string, dept: string, paneId: string): void {
    for (const [id, p] of Object.entries(this.state.panes)) if (p === paneId && id !== agentId) delete this.state.panes[id];
    for (const [d, list] of Object.entries(this.state.tabPanes)) if (d !== dept) this.state.tabPanes[d] = list.filter((p) => p !== paneId);
    const panes = (this.state.tabPanes[dept] ??= []);
    if (!panes.includes(paneId)) panes.push(paneId);
    this.state.panes[agentId] = paneId;
  }

  private cli(args: string): string {
    const js = path.join(this.config.root, 'dist', 'cli.js');
    return `node "${js}" ${args}`;
  }

  /**
   * Dựng bố cục văn phòng trong herdr. Idempotent: gọi lại sẽ chỉ bổ sung phần thiếu. Trước hết đối chiếu bố cục đã lưu
   * với `herdr pane list` (nhãn + tab) và bỏ tham chiếu lệch, vì herdr đánh số lại pane khi khôi phục phiên.
   * `agents` (nếu có) để kiểm đúng nhãn pane của từng agent.
   */
  async up(departments: DepartmentDef[], opts: { startServer?: boolean; agents?: AgentDef[] } = {}): Promise<string[]> {
    const notes: string[] = [];
    let startServer = false;
    this.reload();
    await this.ensureServer();
    const root = this.config.root;
    // workspace đã đóng thì danh sách rỗng và văn phòng được dựng lại
    let list: PaneMap = await this.listPanes().catch(() => new Map());
    // tìm pane server theo nhãn: id cũ có thể đã là pane khác, và `herdr up` sẽ chạy `serve` vào pane này
    const serverPane = Herdr.pick(list, this.state.serverPaneId, 'server');
    if (!this.state.workspaceId || !serverPane) {
      const ws = await this.exec(['workspace', 'create', '--label', this.config.herdr.workspaceLabel, '--cwd', root, '--no-focus']);
      this.state.workspaceId = ws.result.workspace.workspace_id;
      this.state.officeTabId = ws.result.tab.tab_id;
      this.state.serverPaneId = ws.result.root_pane.pane_id;
      this.state.tabs = {};
      this.state.tabPanes = {};
      this.state.panes = {};
      this.state.servicePanes = {};
      this.state.serviceTabId = undefined;
      await this.exec(['tab', 'rename', this.state.officeTabId!, 'Văn phòng']);
      await this.exec(['pane', 'rename', this.state.serverPaneId!, 'server']);
      startServer = opts.startServer !== false;
      const logs = await this.exec(['pane', 'split', this.state.serverPaneId!, '--direction', 'right', '--cwd', root, '--no-focus']);
      const logsPane = logs.result.pane.pane_id;
      await this.exec(['pane', 'rename', logsPane, 'logs']);
      await this.exec(['pane', 'run', logsPane, this.cli('logs -f')]);
      const tok = await this.exec(['pane', 'split', logsPane, '--direction', 'down', '--cwd', root, '--no-focus']);
      const tokPane = tok.result.pane.pane_id;
      await this.exec(['pane', 'rename', tokPane, 'tokens']);
      await this.exec(['pane', 'run', tokPane, this.cli('usage --watch')]);
      notes.push(`Tạo workspace ${this.state.workspaceId}: server + logs + tokens`);
      list = new Map();
    } else {
      this.state.serverPaneId = serverPane;
      notes.push(`Workspace ${this.state.workspaceId} đã tồn tại`);
    }
    // dịch vụ chạy kèm (Bifrost, Ollama…) — chạy trước server để runtime sẵn sàng. Pane dịch vụ mang nhãn của dịch vụ.
    const services = (this.config.herdr.services ?? []).filter((x) => x.enabled !== false && x.command);
    const svcPanes = (this.state.servicePanes ??= {});
    for (const [label, id] of Object.entries(svcPanes)) {
      const p = Herdr.pick(list, id, label);
      if (p) svcPanes[label] = p;
      else delete svcPanes[label];
    }
    for (const svc of services) {
      if (svcPanes[svc.label]) continue;
      let pane: string;
      const last = Object.values(svcPanes).at(-1);
      if (!last) {
        const t = await this.exec(['tab', 'create', '--workspace', this.state.workspaceId!, '--label', 'Dịch vụ', '--cwd', svc.cwd ?? root, '--no-focus']);
        this.state.serviceTabId = t.result.tab.tab_id;
        pane = t.result.root_pane.pane_id;
      } else {
        const sp = await this.exec(['pane', 'split', last, '--direction', 'down', '--cwd', svc.cwd ?? root, '--no-focus']);
        pane = sp.result.pane.pane_id;
      }
      svcPanes[svc.label] = pane;
      await this.exec(['pane', 'rename', pane, svc.label]);
      await this.exec(['pane', 'run', pane, svc.command]);
      notes.push(`Dịch vụ ${svc.label}: ${svc.command}`);
    }
    for (const d of departments) {
      if (this.syncDept(d.id, list)) continue;
      await this.ensureDeptTab(d, list);
      notes.push(`Tab phòng ${d.short}`);
    }
    // phòng không có trong danh sách (văn phòng điều phối: tab tạo khi điều phối viên/CTO nhận việc) — chỉ đối chiếu
    const others = new Set([...Object.keys(this.state.tabs), ...Object.keys(this.state.tabPanes)].filter((d) => !departments.some((x) => x.id === d)));
    for (const d of others) this.syncDept(d, list);
    const { dropped, moved } = this.syncAgentPanes(list, opts.agents);
    if (moved.length) notes.push(`Nhận lại pane theo nhãn cho ${moved.length} agent: ${moved.join(', ')}`);
    if (dropped.length) notes.push(`Bỏ tham chiếu pane lệch của ${dropped.length} agent: ${dropped.join(', ')}`);
    this.save();
    // chạy server sau cùng để nó đọc được bố cục đã lưu
    if (startServer) await this.exec(['pane', 'run', this.state.serverPaneId!, this.cli('serve')]);
    return notes;
  }

  /** Tab của phòng (dựng mới nếu không còn pane log của phòng). `list` được cập nhật thêm pane vừa tạo. */
  private async ensureDeptTab(d: DepartmentDef, list: PaneMap): Promise<string> {
    const existing = this.syncDept(d.id, list);
    if (existing) return existing;
    if (!this.state.workspaceId) throw new Error('Chưa có workspace herdr — chạy `ccoding herdr up` trước');
    const t = await this.exec(['tab', 'create', '--workspace', this.state.workspaceId, '--label', d.short, '--cwd', this.config.root, '--no-focus']);
    const tabId = t.result.tab.tab_id;
    const rootPane = t.result.root_pane.pane_id;
    this.state.tabs[d.id] = tabId;
    this.state.tabPanes[d.id] = [rootPane];
    await this.exec(['pane', 'rename', rootPane, `${d.id}-log`]);
    list.set(rootPane, { pane_id: rootPane, label: `${d.id}-log`, tab_id: tabId, workspace_id: this.state.workspaceId });
    await this.exec(['pane', 'run', rootPane, this.cli(`logs -f --dept ${d.id}`)]);
    this.save();
    return tabId;
  }

  /**
   * Đối chiếu pane của các agent với `pane list`. Agent có trong `agents`: giữ pane khi đúng nhãn và nằm trong tab của
   * phòng, tìm lại theo nhãn nếu herdr đã đánh số lại. Agent không rõ: giữ khi pane có nhãn, nằm trong một tab phòng ban
   * và không bị agent khác cùng trỏ tới. Còn lại thì bỏ; lần gọi ensureAgentPane sau sẽ tách pane mới.
   */
  private syncAgentPanes(list: PaneMap, agents: AgentDef[] = []): { dropped: string[]; moved: string[] } {
    const defs = new Map(agents.map((a) => [a.id, a]));
    const deptTabs = new Set(Object.values(this.state.tabs));
    const before = { ...this.state.panes };
    const owners = new Map<string, number>();
    for (const p of Object.values(before)) owners.set(p, (owners.get(p) ?? 0) + 1);
    for (const [id, cur] of Object.entries(before)) {
      if (this.state.panes[id] !== cur) continue; // agent khác vừa nhận pane này theo nhãn
      const a = defs.get(id);
      if (a) {
        const tab = this.state.tabs[a.department];
        const p = tab ? Herdr.pick(list, cur, a.short || a.id, tab) : undefined;
        if (p) {
          this.claim(id, a.department, p);
          continue;
        }
      } else {
        const info = list.get(cur);
        if (info?.label && deptTabs.has(info.tab_id ?? '') && owners.get(cur) === 1) continue;
      }
      delete this.state.panes[id];
    }
    const ids = Object.keys(before);
    return {
      dropped: ids.filter((id) => !this.state.panes[id]),
      moved: ids.filter((id) => this.state.panes[id] && this.state.panes[id] !== before[id]),
    };
  }

  /**
   * Chia một pane thành n ô gần đều (chia đôi đệ quy, xen kẽ phải/xuống) — tránh các cột hẹp
   * khi split liên tiếp cùng một hướng. Trả về pane id theo thứ tự cột.
   */
  private async tile(root: string, n: number, cwd: string, depth = 0): Promise<string[]> {
    if (n <= 1) return [root];
    const first = Math.ceil(n / 2);
    const sp = await this.exec(['pane', 'split', root, '--direction', depth % 2 === 0 ? 'right' : 'down', '--cwd', cwd, '--no-focus']);
    const other = sp.result.pane.pane_id as string;
    return [...(await this.tile(root, first, cwd, depth + 1)), ...(await this.tile(other, n - first, cwd, depth + 1))];
  }

  /** Bố cục các space log (không gọi herdr — để kiểm thử và để `herdr status` hiển thị). */
  logSpaceSpecs(groups: LogGroup[]): LogSpaceSpec[] {
    const d = this.config.dataDir;
    const logs = path.join(d, 'logs');
    const specs: LogSpaceSpec[] = [
      {
        key: 'system',
        label: 'Log · Hệ thống',
        cwd: logs,
        tabs: [
          {
            key: 'main',
            label: 'Hệ thống',
            panes: [
              { key: 'all', label: 'toàn hệ thống', command: this.cli('logs -f -n 80') },
              { key: 'warn', label: 'cảnh báo · lỗi', command: this.cli('logs -f --level warn+ -n 40') },
              { key: 'files', label: 'thư mục log', command: this.cli('logs ls') },
            ],
          },
        ],
      },
      {
        key: 'tasks',
        label: 'Log · Nhiệm vụ',
        cwd: path.join(d, 'runs'),
        tabs: [
          {
            key: 'main',
            label: 'Nhiệm vụ',
            panes: [
              { key: 'latest', label: 'nhiệm vụ mới nhất', command: this.cli('logs -f --task latest -n 60') },
              { key: 'list', label: 'danh sách', command: this.cli('status --watch') },
              { key: 'tokens', label: 'token nhiệm vụ', command: this.cli('usage --watch --task latest') },
            ],
          },
        ],
      },
      {
        key: 'departments',
        label: 'Log · Phòng ban',
        cwd: path.join(logs, 'departments'),
        tabs: [{ key: 'main', label: 'Phòng ban', panes: groups.map((g) => ({ key: g.id, label: g.short, command: this.cli(`logs -f --dept ${g.id} -n 40`) })) }],
      },
    ];
    if (this.config.herdr.logSpaces?.agents !== false)
      specs.push({
        key: 'agents',
        label: 'Log · Agent',
        cwd: path.join(logs, 'agents'),
        tabs: groups
          .filter((g) => g.agents.length)
          .map((g) => ({ key: g.id, label: g.short, panes: g.agents.map((a) => ({ key: `${g.id}/${a.id}`, label: a.short || a.id, command: this.cli(`logs -f --agent ${a.id} -n 30`) })) })),
      });
    return specs.filter((s) => s.tabs.some((t) => t.panes.length));
  }

  /**
   * Dựng các space log trên cột space của herdr: Log · Hệ thống / Nhiệm vụ / Phòng ban / Agent.
   * Idempotent: space còn sống thì giữ nguyên; `rebuild` đóng và dựng lại (khi thêm agent/phòng ban).
   */
  async upLogSpaces(groups: LogGroup[], opts: { rebuild?: boolean } = {}): Promise<string[]> {
    const notes: string[] = [];
    if (this.config.herdr.logSpaces?.enabled === false) return notes;
    this.reload();
    await this.ensureServer();
    const spaces = (this.state.logSpaces ??= {});
    // id workspace/pane đã lưu có thể đã đổi (herdr khôi phục phiên) → nhận diện space log bằng nhãn
    const wsLabels = await this.workspaceLabels();
    for (const spec of this.logSpaceSpecs(groups)) {
      const have = spaces[spec.key];
      if (have && !opts.rebuild && (await this.logSpaceIntact(have, spec, wsLabels))) {
        notes.push(`${spec.label}: đã có (workspace ${have.workspaceId})`);
        continue;
      }
      // đóng mọi bản mang nhãn này, kể cả bản herdr khôi phục dưới id mới (chỉ còn shell rỗng), thay vì để trùng;
      // không đóng theo id đã lưu khi nhãn không khớp, vì id đó có thể đã là workspace khác
      for (const [id, label] of [...wsLabels]) {
        if (label !== spec.label) continue;
        await this.exec(['workspace', 'close', id]).catch(() => undefined);
        wsLabels.delete(id);
      }
      fs.mkdirSync(spec.cwd, { recursive: true });
      const tabs = spec.tabs.filter((t) => t.panes.length);
      const ws = await this.exec(['workspace', 'create', '--label', spec.label, '--cwd', spec.cwd, '--no-focus']);
      const rec: LogSpace = { workspaceId: ws.result.workspace.workspace_id, label: spec.label, tabs: {}, panes: {} };
      spaces[spec.key] = rec;
      for (const [i, t] of tabs.entries()) {
        let tabId: string;
        let root: string;
        if (i === 0) {
          tabId = ws.result.tab.tab_id;
          root = ws.result.root_pane.pane_id;
          await this.exec(['tab', 'rename', tabId, t.label]);
        } else {
          const tc = await this.exec(['tab', 'create', '--workspace', rec.workspaceId, '--label', t.label, '--cwd', spec.cwd, '--no-focus']);
          tabId = tc.result.tab.tab_id;
          root = tc.result.root_pane.pane_id;
        }
        rec.tabs[t.key] = tabId;
        const ids = await this.tile(root, t.panes.length, spec.cwd);
        for (const [j, p] of t.panes.entries()) {
          rec.panes[p.key] = ids[j];
          await this.exec(['pane', 'rename', ids[j], p.label]);
          await this.exec(['pane', 'run', ids[j], p.command]);
        }
      }
      this.save();
      const paneCount = Object.keys(rec.panes).length;
      notes.push(`${spec.label}: ${tabs.length > 1 ? `${tabs.length} tab · ` : ''}${paneCount} pane (workspace ${rec.workspaceId})`);
    }
    this.save();
    return notes;
  }

  /** Space log còn nguyên: workspace đã lưu vẫn mang đúng nhãn, mọi pane đã lưu còn trong đó với đúng nhãn. */
  private async logSpaceIntact(have: LogSpace, spec: LogSpaceSpec, wsLabels: Map<string, string>): Promise<boolean> {
    if (wsLabels.get(have.workspaceId) !== spec.label) return false;
    const list: PaneMap = await this.listPanes(have.workspaceId).catch(() => new Map());
    const want = new Map(spec.tabs.flatMap((t) => t.panes.map((p) => [p.key, p.label] as const)));
    const recorded = Object.entries(have.panes);
    return (
      recorded.length > 0 &&
      recorded.every(([key, id]) => {
        const p = list.get(id);
        return !!p?.label && p.label === (want.get(key) ?? p.label);
      })
    );
  }

  /** Đóng các space log. Chỉ đóng workspace mang nhãn space log (cả bản trùng), không đóng theo id đã lưu. */
  async downLogSpaces(): Promise<number> {
    this.reload();
    let n = 0;
    const labels = new Set(Object.values(this.state.logSpaces ?? {}).map((s) => s.label));
    if (labels.size) {
      // herdr server đã tắt thì không còn gì để đóng
      for (const [id, label] of await this.workspaceLabels().catch(() => new Map<string, string>())) {
        if (!labels.has(label)) continue;
        await this.exec(['workspace', 'close', id]).catch(() => undefined);
        n++;
      }
    }
    this.state.logSpaces = {};
    this.save();
    return n;
  }

  /** Mỗi agent một pane trong tab phòng ban của mình (tạo khi cần). */
  async ensureAgentPane(agent: AgentDef, dept: DepartmentDef): Promise<string> {
    this.reload();
    const before = JSON.stringify(this.state);
    const label = agent.short || agent.id;
    const list = await this.listPanes();
    const tab = await this.ensureDeptTab(dept, list);
    // Chỉ dùng lại pane mang đúng nhãn của agent và nằm trong tab của phòng. Id đã lưu có thể đang là pane khác: herdr
    // dùng lại id sau khi pane đóng (điều phối và Backend cùng trỏ w1:p8, 01/11) và đánh số lại pane khi khôi phục phiên
    // (01/01/2027: dev-lead trỏ sang pane mới không liên quan, senior-swe sang pane claude ở tab khác). Pane không nhãn là
    // pane vừa tách chưa kịp đặt tên, trước đây vẫn được nhận nên agent-exec có thể chạy nhầm pane.
    let paneId = Herdr.pick(list, this.state.panes[agent.id], label, tab);
    if (!paneId) {
      // syncDept chỉ để lại pane còn sống trong đúng tab của phòng (pane log đứng đầu) → pane mới luôn được tách trong tab đó.
      // Trước đây split vào pane đã đóng thì báo "pane_not_found" (29/10), split vào pane ở tab khác thì pane agent nằm sai tab.
      const panes = this.state.tabPanes[dept.id]!;
      const target = panes[panes.length - 1];
      const direction = panes.length % 2 === 1 ? 'right' : 'down';
      const sp = await this.exec(['pane', 'split', target, '--direction', direction, '--cwd', this.config.root, '--no-focus']);
      paneId = sp.result.pane.pane_id as string;
      await this.exec(['pane', 'rename', paneId, label]);
    }
    this.claim(agent.id, dept.id, paneId);
    if (JSON.stringify(this.state) !== before) this.save();
    return paneId;
  }

  /** Chạy một lượt làm việc của agent trong pane của nó, chờ file kết quả. */
  async runJob(paneId: string, jobFile: string, resultFile: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    fs.rmSync(resultFile, { force: true });
    await this.exec(['pane', 'run', paneId, this.cli(`agent-exec --job "${jobFile}"`)]);
    const deadline = Date.now() + timeoutMs + 30000;
    while (!fs.existsSync(resultFile)) {
      if (signal?.aborted) {
        await this.exec(['pane', 'send-keys', paneId, 'ctrl+c']).catch(() => undefined);
        throw new Error('Đã hủy');
      }
      if (Date.now() > deadline) {
        await this.exec(['pane', 'send-keys', paneId, 'ctrl+c']).catch(() => undefined);
        throw new Error('Hết thời gian chờ pane herdr');
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  async reportAgent(paneId: string, agent: AgentDef, state: 'idle' | 'working' | 'blocked', message?: string): Promise<void> {
    const args = ['pane', 'report-agent', paneId, '--source', 'ccoding', '--agent', agent.id, '--state', state];
    if (message) args.push('--message', message.slice(0, 120));
    await this.exec(args, 8000).catch(() => undefined);
  }

  async reportTokens(paneId: string, agent: AgentDef, title: string, u: Usage): Promise<void> {
    await this.exec(
      [
        'pane', 'report-metadata', paneId, '--source', 'ccoding', '--agent', agent.id,
        '--title', title.slice(0, 80), '--display-agent', agent.short || agent.name,
        '--token', `in=${u.input}`, '--token', `out=${u.output}`, '--token', `total=${totalTokens(u)}`,
      ],
      8000,
    ).catch(() => undefined);
  }

  async notify(title: string, body: string): Promise<void> {
    if (!this.config.herdr.notify) return;
    await this.exec(['notification', 'show', title.slice(0, 80), '--body', body.slice(0, 200), '--sound', 'done'], 8000).catch(() => undefined);
  }

  async listAgents(): Promise<any> {
    return this.exec(['agent', 'list']);
  }

  async down(): Promise<void> {
    await this.downLogSpaces();
    // chỉ đóng khi workspace đã lưu vẫn là văn phòng: id có thể đã là workspace khác sau khi herdr khôi phục phiên
    const ws = this.state.workspaceId;
    const labels = ws ? await this.workspaceLabels().catch(() => new Map<string, string>()) : new Map<string, string>();
    if (ws && labels.get(ws) === this.config.herdr.workspaceLabel) await this.exec(['workspace', 'close', ws]).catch(() => undefined);
    this.state = { session: this.state.session, tabs: {}, tabPanes: {}, panes: {} };
    this.save();
  }
}

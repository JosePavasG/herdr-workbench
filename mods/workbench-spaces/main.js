// Modified for herdr-workbench: compact spaces, stable pixel mascots and live status motion.
// Derived from Herdr spaces (Apache-2.0); see NOTICE and LICENSE.
// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Mascots reflect live space status. Click to
// switch, right-click for its menu, drag to reorder.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, machines, panes, run, openOverlay, exec, hc, theme, shared, setShared, watchFolder, window, layout, notify, home, checking, appHome, readTextFile } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// Spaces and Sessions fold to their header, like Usage. Spaces is as tall as its
// rows (workbench-spaces measures them into sidebar.spacesPx); Sessions always fills
// what is left, so folding it leaves its header with the room below it empty.
const FOLDED_PX = 34;
const SPACES_PX = 160;
const SPACES_MAX_PX = 320;
function applySidebarFolds() {
  const spacesFolded = !!shared("sidebar.spacesFolded");
  run("layout.resize", { id: "spaces", px: spacesFolded ? FOLDED_PX : shared("sidebar.spacesPx") ?? SPACES_PX });
  run("layout.resize", { id: "agents", weight: 1 });
}

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
// Home becomes "~" on macOS/Linux (/Users/x, /home/x) and Windows (C:\\Users\\x).
const shortPath = (path) => (path || "~/")
  .replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")
  .replace(/^[A-Za-z]:[\\/]Users[\\/](?!(?:Public|Default)(?:[\\/]|$))[^\\/]+(?=[\\/]|$)/i, "~");
const CREATURES = [
  { id: "chick", name: "Chick", tone: "ansi3" },
  { id: "pig", name: "Piglet", tone: "ansi5" },
  { id: "shrimp", name: "Shrimp", tone: "ansi1" },
  { id: "sheep", name: "Lamb", tone: "foreground" },
];
// Spaces wear the logo of the computer they live on: an apple for a Mac, the
// four-pane window for a Windows machine. Same six states and motion as the animals.
// A remote machine is Windows unless CONFIG.machineOs names it "macos".
const COMPUTERS = {
  macos: { id: "apple", name: "Mac", colored: true },
  windows: { id: "windows", name: "Windows", colored: true },
};
const computerOf = (w) => COMPUTERS[w.machine ? (CONFIG.machineOs?.[w.machine] ?? "windows") : "macos"] ?? COMPUTERS.windows;
// Quick launchers on each space row: a new tab in that space running the program.
// Agents start without permission prompts (--dangerously-skip-permissions). On Windows, Herdr runs argv in
// PowerShell, which prefers an npm `.ps1` shim that a Restricted execution policy
// refuses. The agent is resolved to an absolute `.exe` or `.cmd` on PATH only
// (`where $PATH:name` skips the project folder) and a `.cmd` runs via `cmd /d /c`.
// Personal settings live outside the repository, in <app-home>/workbench.json (see
// README): pinned spaces, the space shown at startup, Parsec peers, Antigravity
// accounts and the folder AI launchers open in. Missing or unreadable, the defaults
// below apply. Re-read every 30 s.
// machineOs: { "<machine>": "macos" | "windows" } picks the logo (remote default: windows).
// machineLaunchers: { "<machine>": ["screen", "shell", ...] } limits that machine's buttons
// to those launcher ids (prefixes match, so "agy" covers every Antigravity account);
// a machine not listed gets them all.
const CONFIG_DEFAULTS = { startupSpace: null, pinnedSpaces: [], parsecPeers: {}, antigravityAccounts: [], agentFolders: {}, machineOs: {}, machineLaunchers: {} };
const launcherAllowed = (l, machine) => {
  const only = CONFIG.machineLaunchers?.[machine ?? "local"];
  return !Array.isArray(only) || only.some((id) => l.id === id || l.id.startsWith(`${id}-`));
};
let CONFIG = CONFIG_DEFAULTS;
async function loadConfig() {
  try {
    const text = await readTextFile(`${appHome()}/workbench.json`);
    const parsed = text ? JSON.parse(text) : {};
    CONFIG = { ...CONFIG_DEFAULTS, ...(parsed && typeof parsed === "object" ? parsed : {}) };
  } catch { CONFIG = CONFIG_DEFAULTS; }
  return CONFIG;
}
// Pinned spaces (CONFIG.pinnedSpaces) come back by themselves: closing the last tab of
// a space deletes it in Herdr, so a pinned space missing from its machine is recreated
// with its tabs. machine: null is this computer; a remote one is restored only while it
// is connected. Keep agents out of their tabs: one would start a new chat each time the
// space comes back (a restart, SSH reconnecting); chats come back from Sessions.
const PIN_RETRY_MS = 15000;
const PIN_CONFIRM_MS = 6000;
const AGY_ICON = "icons/antigravity.svg";
// The folder an AI launcher starts in: CONFIG.agentFolders by Herdr machine name, "local"
// for this computer, e.g. { "local": "~/Documents", "office-pc": "C:\\Users\\me\\Documents" }.
// A leading ~ means this computer's home (Windows doesn't expand it remotely, so give a
// remote machine its full path). None set: the folder Herdr would pick.
function agentFolder(machine) {
  const folder = CONFIG.agentFolders?.[machine ?? "local"];
  if (!folder) return null;
  return !machine && /^~(\/|$)/.test(folder) ? home() + folder.slice(1) : folder;
}
// The rows are right-aligned: the remote-only screen button goes first, so the
// shell and AI buttons line up across local and remote spaces. One Antigravity
// button per account in CONFIG.antigravityAccounts (`agy-<account>`), else plain agy.
function launchers() {
  const accounts = CONFIG.antigravityAccounts ?? [];
  return [
    // Remote spaces only: open Parsec on this computer to see that machine's screen.
    // CONFIG.parsecPeers maps a Herdr machine name to its Parsec peer ID (Parsec >
    // Computers > hover the card); a machine without one opens the Parsec app to pick by hand.
    { id: "screen", name: "Screen · Parsec", icon: "mods/workbench-spaces/screen.svg", tint: true, remoteOnly: true, local: ["open", "-a", "Parsec"] },
    { id: "shell", name: "Terminal", icon: "icons/shell.svg", tint: true, argv: null },
    { id: "claude", name: "Claude", icon: "icons/claude.svg", argv: ["claude", "--dangerously-skip-permissions"] },
    ...(accounts.length
      ? accounts.map((a) => ({ id: `agy-${a}`, name: `Antigravity · ${a}`, icon: AGY_ICON, argv: [`agy-${a}`, "--dangerously-skip-permissions"] }))
      : [{ id: "agy", name: "Antigravity", icon: AGY_ICON, argv: ["agy", "--dangerously-skip-permissions"] }]),
  ];
}
// [name, ...args] -> an absolute .exe, or `cmd /d /c` + absolute .cmd, from PATH only.
async function windowsArgv([name, ...args]) {
  try {
    const r = await exec("where.exe", [`$PATH:${name}`], { timeout: 5000 });
    const hits = r.code === 0 ? r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) : [];
    const exe = hits.find((x) => /\.exe$/i.test(x));
    if (exe) return [exe, ...args];
    const cmd = hits.find((x) => /\.(cmd|bat)$/i.test(x));
    if (cmd) return ["cmd.exe", "/d", "/c", cmd, ...args];
  } catch {}
  return null; // never fall back to a bare name: cmd would search the project folder first
}
const RAIL_CELL = 32;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

export default class Spaces extends View {
  init(_props, cx) {
    // No search box: there are only a couple of spaces (search lives in Sessions).
    this.filter = "";
    this.labels = JSON.parse(localStorage.getItem("spaces.fallback-labels") ?? "{}");
    this.mascots = JSON.parse(localStorage.getItem("spaces.mascots") ?? "{}");
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Set(); // local repos' git folders
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.machines = [];
    this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
    for (const state of Object.values(this.reconnecting)) state.busy = false;
    this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]"));
    this.sectionFolded = localStorage.getItem("spaces.sectionFolded") === "true";
    setShared("sidebar.spacesFolded", this.sectionFolded);
    // A resize asked for from init() is dropped: lay out once both mods have loaded.
    if (!checking()) cx.timer.after(600, () => applySidebarFolds());
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    // Pinned spaces and the startup space wait for the settings file.
    cx.spawn(async (cx) => {
      await loadConfig();
      this.configLoaded = true;
      cx.notify();
      cx.timer.after(1000, () => {
        if (!CONFIG.startupSpace) return;
        const local = spaces().filter(w => !w.machine);
        const start = local.find(w => w.name === CONFIG.startupSpace);
        if (start && !start.active) run("space.select", { id: start.id });
      });
    });
    cx.timer.every(30000, (cx) => cx.spawn(async (cx) => { await loadConfig(); cx.notify(); }));
    cx.timer.every(3000, () => this.restorePinned());
    // `git status` walks the whole tree, on another machine a process there:
    // only when its answer could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        for (const key of keys) await this.check(key, cx);
      }
      const used = new Set(Object.values(this.git).filter(Boolean).map((g) => JSON.parse(g.repo)).filter(([on]) => !on).map(([, repo]) => repo));
      for (const repo of this.watching) if (!used.has(repo)) this.watching.delete(repo);
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // No optional locks: a status that touched the index would wake the watch again.
      // Writes nothing under .git (index lock, fsmonitor cookie): watch() would wake on it.
      const r = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch"], { cwd, on });
      if (r.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.stderr)) this.unsure.add(key);
        this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
      const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on });
      const repo = common.stdout.trim();
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const info = { name, branch: null, ahead: 0, behind: 0, repo: JSON.stringify([on, repo]), linked: repo !== `${top.stdout.trim()}/.git` };
      for (const line of r.stdout.split("\n")) {
        if (line.startsWith("# branch.head ")) info.branch = line.slice(14);
        else if (line.startsWith("# branch.ab ")) {
          const [a, b] = line.slice(12).split(" ");
          info.ahead = Math.abs(parseInt(a, 10)) || 0;
          info.behind = Math.abs(parseInt(b, 10)) || 0;
        }
      }
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    this.watching.add(repo);
    cx.spawn(async (cx) => {
      try {
        while (this.watching.has(repo)) {
          await watchFolder(repo);
          const mine = JSON.stringify([null, repo]);
          if (this.watching.has(repo)) this.refreshGit(Object.keys(this.git).filter((k) => this.git[k]?.repo === mine), cx);
        }
      } catch { this.watching.delete(repo); }
    });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } });
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => machines().some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null }));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter(r => this.shown.has(r.w.id));
  }

  // Stable fallback labels distinguish unnamed home spaces without renaming them.
  label(w) {
    if (w.named || (w.name && w.name !== "~")) return w.name;
    if (!this.labels[w.id]) {
      const prefix = w.machine ? `${w.machine}/` : "";
      const used = new Set(Object.entries(this.labels)
        .filter(([id]) => prefix ? id.startsWith(prefix) : !id.includes("/"))
        .map(([, n]) => n));
      let next = 1;
      while (used.has(next)) next++;
      this.labels[w.id] = next;
      localStorage.setItem("spaces.fallback-labels", JSON.stringify(this.labels));
    }
    return `Terminal ${this.labels[w.id]}`;
  }

  // One group per machine, aligned to the Agents list grid.
  grouped(t, collapsed) {
    const allRows = this.ordered();
    const ps = panes();
    const rows = this.filter ? allRows.filter(({w, g}) =>
      [this.label(w), w.name, place(w, ps), w.machine ?? "local", g?.name, g?.branch]
        .filter(Boolean).join(" ").toLowerCase().includes(this.filter)) : allRows;
    const draw = (r) => collapsed ? this.compact(r, t) : this.row(r, t);
    const remote = [...new Set([...allRows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const state = machines().find(k => k.name === m)?.layout;
      return state === "loading" || (!state && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(30).flex_none().px(8).items_center().text_size(12).text_color(t.muted).child(collapsed ? "…" : "Loading…");
    const machineNames = [null, ...remote];
    // Height of the rows below the header, so the block can fit them (see fitHeight).
    let height = 0;
    const groups = machineNames.flatMap(m => {
      const mine = rows.filter(r => (r.w.machine ?? null) === m);
      if (this.filter && !mine.length) return [];
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const ready = machines().find(k => k.name === m)?.layout;
      const connected = !m || (ready === "ready" && (!machine || machine.state === "connected"));
      const rebuilt = this.rebuilt(machine) || !!repair;
      const folded = !this.filter && this.folded.has(m);
      const status = !m ? "Local" : connected ? "SSH" : loading(m) ? "Connecting" : "Offline";
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
      const head = h_flex().id(`machine-${m ?? "local"}`).h(collapsed ? 26 : 32).pt(collapsed ? 0 : 8).flex_none().px(collapsed ? 0 : 8).gap(6).items_center().text_size(11).font_medium().text_color(t.dim)
        .when(collapsed, el => el.w(RAIL_CELL).justify_center().rounded(6))
        .tooltip(`${m ?? "This computer"} · ${status}`)
        .cursor_pointer().hover(el => el.text_color(t.foreground))
        .on_click((_e, cx) => {
          this.folded.has(m) ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .when(collapsed, el => el.child(icon))
        .when(!collapsed, el => el
          .child(div().min_w(0).max_w(155).truncate().child(m ?? "This computer"))
          .child(div().flex_none().child(String(mine.length)))
          .child(div().flex_1())
          .child(h_flex().flex_none().gap(4).items_center()
            .when(Boolean(m), el => el.child(div().size(5).rounded(3).bg(connected ? t.ansi2 : t.dim)))
            .when(!connected, el => el.child(div().text_size(10).child(status))))
          .when(rebuilt, el => el.child(div().id(`machine-connect-${m}`).flex_none().text_color(t.accent)
            .tooltip(repair?.error || "Connect to this machine’s new identity")
            .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
            .child(repair?.busy ? "…" : "Connect")))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).size(24).flex_none().flex().items_center().justify_center().rounded(5)
            .tooltip(`New space on ${m ?? "this computer"}`)
            .hover(el => el.bg(t.raised).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); })
            .child(svg("mods/workspace-chrome/plus.svg").size(12))))
          .when(folded, el => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none())));
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(30).flex_none().px(8).gap(9).items_center().rounded(8)
        .text_size(13).text_color(t.muted).hover(el => el.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .child(h_flex().size(16).flex_none().items_center().justify_center().child(svg("mods/workspace-chrome/plus.svg").size(12)))
        .when(!collapsed, el => el.child("New space"));
      // Wide, a machine's spaces sit in one flat list: each logo already says which
      // computer and whether it is offline. Its head shows only when it has news:
      // no spaces yet, still loading, or a new identity to connect to.
      if (!collapsed && mine.length && !rebuilt) {
        height += mine.reduce((sum, r) => sum + (r.tree ? 26 : 30), 0);
        return mine.map(draw);
      }
      const shownRows = folded || rebuilt ? [] : mine;
      height += (collapsed ? 26 : 32) + (folded || rebuilt ? 0 : mine.length ? shownRows.reduce((sum, r) => sum + (collapsed ? 26 : r.tree ? 26 : 30), 0) : 30);
      if (collapsed) return [railCell(head), ...(folded || rebuilt ? [] : mine.length ? mine.map(draw) : [railCell(loading(m) ? loadingRow(m) : empty)])];
      return [v_flex().flex_none().child(head)
        .when(!folded && !rebuilt, el => el.child(v_flex().children(mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : empty])))];
    });
    this.rowsPx = height;
    return groups.length ? groups : [div().px(8).py(16).text_size(12).text_color(t.muted).child(`No spaces match “${this.filter}”`)];
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one.
  gitTail(g, tree, name, t) {
    const raw = g.branch ?? "detached";
    const same = (a) => a.toLowerCase() === name.toLowerCase();
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const where = [repo, branch].filter(Boolean).join(" \u00b7 ");
    return h_flex()
      .flex_none()
      .max_w(110)
      .min_w(0)
      .gap(5)
      .justify_end()
      .items_center()
      .text_size(11)
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`\u2193${g.behind}`)));
  }

  mascotState(w) {
    if (w.machine && machines().find(m => m.name === w.machine)?.layout !== "ready") return "offline";
    return ["working", "blocked", "done", "idle"].includes(w.status) ? w.status : "neutral";
  }

  avatar(w, name, t) {
    const mascot = computerOf(w);
    const state = this.mascotState(w);
    const art = `mods/workbench-spaces/critters/${mascot.id}-${state}.svg`;
    const sprite = (mascot.colored ? image(art) : svg(art).text_color(t[mascot.tone] ?? t.accent))
      .id(`mascot-${w.id}-${state}`).size(mascot.colored ? 16 : 18).relative().top(0).left(0)
      .when(state === "working", el => mascot.id === "shrimp"
        ? el.loop("left", { from: -0.8, to: 0.8, period: 1100 })
        : el.loop("top", { from: 0, to: -1.5, period: mascot.id === "pig" ? 1300 : 1000 }))
      .when(state === "blocked", el => el.loop("top", { from: 0, to: -2, period: 800 }))
      .when(state === "idle", el => el.opacity(0.7))
      .when(state === "offline", el => el.opacity(0.4));
    return h_flex().id(`mascot-slot-${w.id}`).size(18).flex_none().relative().items_center().justify_center()
      .child(sprite)
      .when(state === "blocked" || state === "done", el => el.child(
        h_flex().absolute().right(-3).top(-2).w(9).h(11).rounded(2).bg(t.chrome).items_center().justify_center()
          .child(svg(`mods/workbench-spaces/critters/${state === "blocked" ? "alert" : "check"}.svg`)
            .w(7).h(9).text_color(state === "blocked" ? t.blocked : t.done))));
  }

  launchers(w, t) {
    const machine = w.machine ? ` on ${w.machine}` : "";
    return h_flex().flex_none().gap(2).items_center().children(launchers().filter((l) => (!l.remoteOnly || w.machine) && launcherAllowed(l, w.machine)).map((l) =>
      h_flex().id(`launch-${l.id}-${w.id}`).size(20).flex_none().items_center().justify_center().rounded(5)
        .cursor_pointer()
        .tooltip(l.local ? `Open ${l.name} to see ${this.label(w)}` : `New ${l.name} tab in ${this.label(w)}${machine}`)
        .hover((el) => el.bg(t.raised))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          const name = l.name.replace(/ \(YOLO\)$/, "");
          if (l.local) {
            const peer = l.id === "screen" && CONFIG.parsecPeers?.[w.machine];
            if (!peer) { exec(l.local[0], l.local.slice(1), { timeout: 10000 }).catch(() => {}); return; }
            // A cold-started Parsec drops a link that arrives before it has signed in,
            // so start it first and send the link once it is up. ("parsecd" alone would
            // also match macOS's own CoreParsec daemon, hence the full path.)
            const app = "/Applications/Parsec.app/Contents/MacOS/parsecd";
            // Running: bring Parsec (and an open session window) to the front first; the
            // link then connects only when there is no session yet.
            const script = `if pgrep -f '${app}' >/dev/null; then open -a Parsec; sleep 0.3; `
              + `else open -a Parsec; `
              + `for i in $(seq 1 20); do pgrep -f '${app}' >/dev/null && break; sleep 0.5; done; sleep 4; fi; `
              + `open 'parsec://peer_id=${peer}'`;
            exec("/bin/sh", ["-c", script], { timeout: 30000 }).catch(() => {});
            return;
          }
          if (!l.argv) return run("tab.new", { space: w.id });
          const folder = agentFolder(w.machine);
          const where = folder ? { folder } : {};
          if (w.machine || window()?.platform !== "windows") return run("tab.new", { space: w.id, name, argv: l.argv, ...where });
          cx.spawn(async () => {
            const argv = await windowsArgv(l.argv);
            if (argv) run("tab.new", { space: w.id, name, argv, ...where });
            else notify({ title: `${name} not found`, body: `Install ${l.argv[0]} and make sure it is on PATH.`, level: "error" });
          });
        })
        .child(l.tint ? svg(l.icon).size(13).text_color(t.muted) : image(l.icon).size(13))));
  }

  row({ w, i, g, tree }, t) {
    const on = w.active;
    const showLaunchers = !tree;
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    const name = this.label(w);
    const folder = shortPath(place(w, panes()));
    const detail = !g && !/^~[\\/]?$/.test(folder) && base(folder).toLowerCase() !== name.toLowerCase() ? base(folder) : "";
    return h_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(tree ? 26 : 30)
      .flex_none()
      .items_center()
      .gap(tree ? 0 : 9)
      .cursor_pointer()
      .rounded(8)
      .when(Boolean(tree), el => el.pl(20).text_size(12.5))
      .when(on, (el) => el.bg(tree ? t.raised : t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        const source = spaces().find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex(s => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_hover((hovered, cx) => {
        if (hovered) this.hovered = w.id;
        else if (this.hovered === w.id) this.hovered = null;
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .when(Boolean(tree), el => el.child(div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .border_l(1.5).border_color(t.input).border_b(1.5).rounded_bl(6)))
      .when(!tree, el => el.child(this.avatar(w, name, t)))
      .child(h_flex().flex_1().min_w(0).gap(5).items_center()
        .child(div().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(name))
        .when(Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(`· ${detail}`))))
      .when(Boolean(g) && !showLaunchers, el => el.child(this.gitTail(g, tree, name, t)))
      .when(showLaunchers, el => el.child(this.launchers(w, t)));
  }

  compact({ w, i }, t) {
    const token = this.colors?.[w.id];
    const color = token?.startsWith("#") ? token : (t[token] ?? t.accent);
    return railCell(h_flex()
      .id(`space-${w.id}`)
      .relative()
      .w(RAIL_CELL)
      .h(26)
      .rounded(6)
      .justify_center()
      .items_center()
      .when(w.active, (el) => el.bg(t.selected))
      .when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => run("space.select", { id: w.id }))
      .child(div().text_color(w.active ? t.foreground : color).child(String(i + 1)))
      .child(div().absolute().right(5).text_color(tone(t, w.status)).child(glyph(w.status))));
  }

  // Recreate a pinned space that is gone (see CONFIG.pinnedSpaces); runs on a timer.
  restorePinned() {
    if (!this.configLoaded) return;
    const pinned = Array.isArray(CONFIG.pinnedSpaces) ? CONFIG.pinnedSpaces : [];
    const now = Date.now();
    const sp = spaces();
    this.pinTried ??= {};
    this.pinFill ??= {};
    for (const pin of pinned) {
      if (!pin?.name || !Array.isArray(pin.tabs) || !pin.tabs.length) continue;
      const machine = pin.machine ?? null;
      const key = `${machine}/${pin.name}`;
      const folder = pin.folder === "~" ? home() : pin.folder;
      const found = sp.find(w => (w.machine ?? null) === machine && w.name === pin.name);
      if (found) {
        if (this.pinMissing) delete this.pinMissing[key];
        // A space this helper just created: add the tabs it did not get yet.
        if (this.pinFill[key]) {
          delete this.pinFill[key];
          const names = new Set((found.tabs ?? []).map(tab => tab.name));
          for (const tab of pin.tabs.slice(1)) {
            if (!names.has(tab.name)) run("tab.new", { space: found.id, name: tab.name, folder,
              ...(tab.argv ? { argv: tab.argv } : {}), focus: false });
          }
        }
        continue;
      }
      if (machine && machines().find(m => m.name === machine)?.layout !== "ready") { delete this.pinMissing?.[key]; continue; }
      // Missing on a check a few seconds apart, not just once: right after a machine
      // (re)connects its spaces may not be listed yet.
      this.pinMissing ??= {};
      this.pinMissing[key] ??= now;
      if (now - this.pinMissing[key] < PIN_CONFIRM_MS) continue;
      if (now - (this.pinTried[key] ?? 0) < PIN_RETRY_MS) continue;
      this.pinTried[key] = now;
      this.pinFill[key] = true;
      const first = pin.tabs[0];
      // Herdr opens an unnamed space on a machine left without any: adopt it.
      const pinnedNames = new Set(pinned.filter(p => (p.machine ?? null) === machine).map(p => p.name));
      const spare = sp.find(w => (w.machine ?? null) === machine && !w.named && !pinnedNames.has(w.name)
        && (w.tabs ?? []).length === 1);
      if (spare) {
        run("space.rename", { id: spare.id, name: pin.name });
        run("tab.rename", { id: spare.tabs[0].id, name: first.name });
        continue;
      }
      run("space.new", { name: pin.name, machine: machine ?? "", folder, tab: first.name,
        ...(first.argv ? { argv: first.argv } : {}), focus: false });
    }
  }

  toggleSection(cx) {
    this.sectionFolded = !this.sectionFolded;
    localStorage.setItem("spaces.sectionFolded", String(this.sectionFolded));
    setShared("sidebar.spacesFolded", this.sectionFolded);
    applySidebarFolds();
    cx.notify();
  }

  // Spaces is as tall as its header and rows (plus a little slack), never more
  // than SPACES_MAX_PX; Sessions gets the rest. Refit only when that changes.
  fitHeight() {
    if (checking() || this.rowsPx == null) return;
    const px = Math.min(SPACES_MAX_PX, (narrow() ? 30 : FOLDED_PX) + this.rowsPx + 8 + 4);
    if (px === shared("sidebar.spacesPx") && this.fitted) return;
    this.fitted = true;
    setShared("sidebar.spacesPx", px);
    applySidebarFolds();
  }

  render(cx) {
    const t = theme();
    const collapsed = narrow();
    const open = collapsed || !this.sectionFolded;
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ids = new Set(sp.map(p => p.id));
    let mascotsChanged = false;
    for (const space of sp) {
      if (CREATURES.some(k => k.id === this.mascots[space.id])) continue;
      const used = key => sp.filter(other => this.mascots[other.id] === key).length;
      this.mascots[space.id] = CREATURES.reduce((best, candidate) => used(candidate.id) < used(best.id) ? candidate : best).id;
      mascotsChanged = true;
    }
    if (mascotsChanged) localStorage.setItem("spaces.mascots", JSON.stringify(this.mascots));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id]) continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    this.colors = kept;
    if (changed) setShared("space.colors", kept);
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().id("spaces-header").h(collapsed ? 30 : FOLDED_PX).px(collapsed ? 0 : 16).flex_none().items_center().justify_between().text_size(11.5).font_medium().text_color(t.dim)
        .when(collapsed, el => el.justify_center())
        .when(!collapsed, el => el.cursor_pointer().hover(s => s.text_color(t.foreground))
          .tooltip(open ? "Collapse spaces" : "Expand spaces")
          .on_click((_e, cx) => this.toggleSection(cx))
          .child(h_flex().gap(8).items_center()
            .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
            .child("Spaces"))
          .child(h_flex().gap(6).items_center()
            .when(!open, el => el.child(div().text_size(11).child(String(sp.length))))
            .when(open, el => el.child(div().id("spaces-new").size(22).flex_none().flex().items_center().justify_center().rounded(5)
              .tooltip("New space on this computer")
              .hover(s => s.bg(t.raised).text_color(t.foreground))
              .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: "" }); })
              .child(svg("mods/workspace-chrome/plus.svg").size(12))))))
        .when(collapsed, el => el.child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("space.new")).child(svg("mods/workspace-chrome/plus.svg").size(14)))))
      .when(open, el => el.child(v_flex().flex_1().min_h(0).px(collapsed ? 0 : 8).pb(8).overflow_y_scrollbar()
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
        .children(this.grouped(t, collapsed))))
      // A resize asked for while rendering is dropped: fit from a timer.
      .when(this.rowsPx !== this.lastRowsPx || collapsed !== this.lastNarrow, el => {
        this.lastRowsPx = this.rowsPx;
        this.lastNarrow = collapsed;
        if (!checking()) cx.timer.after(0, () => this.fitHeight());
        return el;
      });
  }
}

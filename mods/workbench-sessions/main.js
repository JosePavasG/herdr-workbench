// Adapted from the Herdr Agents mod: task titles, active descendants and a history of closed chats.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, checking, notify, hc, readTextFile, home, machines, appHome } from "herdr";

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
function applySidebarFolds() {
  const spacesFolded = !!shared("sidebar.spacesFolded");
  run("layout.resize", { id: "spaces", px: spacesFolded ? FOLDED_PX : shared("sidebar.spacesPx") ?? SPACES_PX });
  run("layout.resize", { id: "agents", weight: 1 });
}

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

// Names a launcher gives new tabs: they stand in until the agent sets its own title,
// so they count as automatic, like an unnamed tab. "PowerShell" is the usual first
// tab of a pinned Windows space. A Serial Console tab falls back to a shell when the
// console closes, so an agent started there follows its title too.
const isLauncherName = (name) => /^(Terminal|PowerShell|Claude|Antigravity( · [\w.-]+)?|Serial Console)$/.test(name ?? "");

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named || isLauncherName(tab.name)) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

// Filter by AI account. Antigravity keeps one signed-in account per computer at a
// time (scripts/agy-profiles swap them), so an Antigravity session's account is
// the one active on its machine: ~/.agy-profiles/active.
// Antigravity accounts come from <app-home>/workbench.json (antigravityAccounts),
// shared with workbench-spaces and workbench-usage; none means plain "agy".
const CONFIG_DEFAULTS = { antigravityAccounts: [] };
let CONFIG = CONFIG_DEFAULTS;
async function loadConfig() {
  try {
    const text = await readTextFile(`${appHome()}/workbench.json`);
    const parsed = text ? JSON.parse(text) : {};
    CONFIG = { ...CONFIG_DEFAULTS, ...(parsed && typeof parsed === "object" ? parsed : {}) };
  } catch { CONFIG = CONFIG_DEFAULTS; }
}
const agyAccounts = () => (Array.isArray(CONFIG.antigravityAccounts) ? CONFIG.antigravityAccounts : []);
function accounts() {
  const agy = agyAccounts();
  return [
    { id: "all", label: "All sessions", icon: "mods/workspace-chrome/layers.svg" },
    { id: "claude", label: "Claude", icon: "icons/claude.svg" },
    ...(agy.length
      ? agy.map((a) => ({ id: `agy-${a}`, label: `Antigravity · ${a}`, icon: "icons/antigravity.svg" }))
      : [{ id: "agy", label: "Antigravity", icon: "icons/antigravity.svg" }]),
  ];
}
const isAntigravity = (program) => /antigravity|agy/i.test(`${program?.key ?? ""} ${program?.name ?? ""}`);
const machineOf = (address) => (address.includes("/") ? address.split("/")[0] : null);

// Sessions is a history: a Claude or Antigravity chat whose tab closes (the tab's X,
// End session, /exit) stays in its space's group, dimmed, until removed; a click
// resumes it in a new tab of that space, on its machine. While it runs, its chat id
// comes from the agent's own records:
// - Claude: ~/.claude/sessions/<pid>.json (sessionId), resumed with `claude --resume`.
// - Antigravity: ~/.gemini/antigravity-cli/cache/last_conversations.json (the last
//   chat per folder), resumed with `agy-<account> --conversation`, the account that
//   was active on that machine (see accounts()).
const CLOSED_MAX = 50;
const TRACK_MS = 5000;
const LOOKUP_MS = 60000;
// A chat reopened from the history stays there, hidden, until its new tab is seen
// running it (then the live row takes over); if that never happens, it shows again.
const REOPEN_HIDE_MS = 30000;

// Claude keeps its own name for a conversation (`/rename`, listed by `claude --resume`).
const isClaude = (program) => program?.key === "claude";

// Renaming a Claude session goes through Claude, so the tab, Sessions and
// `claude --resume` always agree: `/rename` sets Claude's title, and the tab is
// left unnamed so it follows that title. Other programs rename just the tab.
// target: { address, tab, title, claude }.
// Ending an agent asks first. A Claude stays in Sessions' history to resume.
function confirmEnd(title, claude, command) {
  openOverlay({ mod: "confirm", kind: "dialog", width: 400, height: 180, props: {
    title: `End “${title || "session"}”?`,
    detail: claude ? "It stops. The chat stays in Sessions: click it there to resume it." : "The agent stops and its tab closes.",
    command,
  } });
}

function renameSession(target) {
  if (!target.claude && !target.agy) return run("tab.rename", { id: target.tab });
  openOverlay({ mod: "workbench-sessions", kind: "dialog", width: 380, height: 200, props: { renamePrompt: target } });
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.renamePrompt) return this.initRename(cx);
    if (props()?.sortMenu || props()?.rowMenu || props()?.accountMenu || props()?.closedMenu) return;
    this.folded = new Set();
    this.expandedIdle = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    this.sectionFolded = localStorage.getItem("agents.sectionFolded") === "true";
    this.filter = "";
    this.search = InputState.new({ placeholder: "Search sessions…" });
    this.search.on("change", (_e, cx) => { this.filter = this.search.value().trim().toLowerCase(); cx.notify(); });
    this.agyActive = {}; // machine ("" = this one) -> active Antigravity account
    if (!checking()) {
      cx.spawn(async (cx) => { await loadConfig(); cx.notify(); });
      cx.timer.every(30000, (cx) => cx.spawn(async (cx) => { await loadConfig(); cx.notify(); }));
    }
    try { this.known = JSON.parse(localStorage.getItem("claude.known") ?? "{}") ?? {}; } catch { this.known = {}; }
    try { this.closed = JSON.parse(localStorage.getItem("claude.closed") ?? "[]") ?? []; } catch { this.closed = []; }
    this.checking = new Set();
    if (!checking()) cx.timer.every(TRACK_MS, (cx) => this.trackClaude(cx));
    if (!checking()) {
      this.readAccounts(cx);
      cx.timer.every(30000, (cx) => this.readAccounts(cx));
    }
    setShared("sidebar.agentsFolded", this.sectionFolded);
    if (!checking()) cx.timer.after(700, () => applySidebarFolds());
    cx.timer.every(30000, (cx) => cx.notify());
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort sessions"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  readAccounts(cx) {
    const remote = machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name);
    cx.spawn(async (cx) => {
      const next = {};
      for (const m of ["", ...remote]) {
        try {
          // On another machine a relative path starts in its home folder.
          const text = await readTextFile(m ? ".agy-profiles/active" : `${home()}/.agy-profiles/active`, m ? { on: m } : undefined);
          if (text) next[m] = text.trim();
        } catch {}
      }
      this.agyActive = next;
      cx.notify();
    });
  }

  saveClaude() {
    localStorage.setItem("claude.known", JSON.stringify(this.known));
    localStorage.setItem("claude.closed", JSON.stringify(this.closed));
  }

  // Remembers each running Claude's session; one that is gone for good moves to Closed.
  trackClaude(cx) {
    const live = agents().filter((a) => (isClaude(a.program) || isAntigravity(a.program)) && a.pane);
    const now = Date.now();
    for (const a of live) {
      const k = this.known[a.address] ?? (this.known[a.address] = { machine: machineOf(a.address), kind: isClaude(a.program) ? "claude" : "agy" });
      if (k.kind === "agy" && agyAccounts().length) k.account = this.agyActive[k.machine ?? ""] ?? k.account;
      k.space = a.space;
      k.spaceName = a.space_name;
      const name = clean(a.title);
      const tail = a.address.split("/").pop();
      if (name && name !== a.program?.name && name !== "Claude Code" && name !== tail && name !== a.address) k.name = name;
      // Antigravity sets no title: a tab name someone gave (not a launcher's) is its name.
      else if (a.tab_name && !isLauncherName(a.tab_name) && !/^\d+$/.test(a.tab_name)) k.name = a.tab_name;
      // Antigravity names its chat only after the first message: look often.
      if (!this.checking.has(a.address) && now - (k.looked ?? 0) > (k.kind === "agy" ? TRACK_MS : LOOKUP_MS)) this.lookupClaude(a.address, cx);
    }
    const ids = new Set(live.map((a) => a.address));
    for (const addr of Object.keys(this.known)) {
      if (!ids.has(addr) && !this.checking.has(addr)) this.confirmGone(addr, cx);
    }
  }

  async lookupClaude(addr, cx) {
    this.checking.add(addr);
    try {
      const r = await hc(["get", addr]);
      const term = r.code === 0 ? JSON.parse(r.stdout) : null;
      const pid = term?.foreground?.pid;
      const k = this.known[addr];
      if (k?.kind === "agy" && term) {
        const cwd = term.foreground?.cwd ?? term.cwd;
        const path = ".gemini/antigravity-cli/cache/last_conversations.json";
        const text = await readTextFile(k.machine ? path : `${home()}/${path}`, k.machine ? { on: k.machine } : undefined);
        const mapped = text ? JSON.parse(text)?.[cwd] ?? null : null;
        // The folder's entry still names the previous chat until this one sends its
        // first message: remember it, and take only a chat that differs from it.
        if (k.before === undefined) k.before = mapped;
        // A resumed chat names its id on the command line: agy's own argv on macOS,
        // inside PowerShell's -Command string on Windows.
        const command = JSON.stringify([term.foreground?.argv ?? [], term.argv ?? []]);
        const resumed = command.match(/--(?:conversation|resume)\W+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1] ?? null;
        const id = mapped && mapped !== k.before ? mapped : resumed;
        if (id) {
          k.id = id;
          this.closed = this.closed.filter((c) => c.id !== id);
          k.cwd = cwd;
          k.looked = Date.now();
          this.saveClaude();
        }
      } else if (pid && k) {
        const path = k.machine ? `.claude/sessions/${pid}.json` : `${home()}/.claude/sessions/${pid}.json`;
        const text = await readTextFile(path, k.machine ? { on: k.machine } : undefined);
        const info = text ? JSON.parse(text) : null;
        if (info?.sessionId) {
          k.id = info.sessionId;
          this.closed = this.closed.filter((c) => c.id !== info.sessionId);
          k.cwd = info.cwd ?? k.cwd;
          if (info.name) k.name = info.name;
          // Not before Claude has written it (a trust dialog first): try again next tick.
          k.looked = Date.now();
          this.saveClaude();
        }
      }
    } catch {}
    this.checking.delete(addr);
  }

  // Gone from the list is not enough (a machine away, the app starting): only a
  // terminal hc no longer has, or one that finished, counts as closed.
  async confirmGone(addr, cx) {
    this.checking.add(addr);
    try {
      const r = await hc(["get", addr]);
      let gone = false;
      if (r.code === 0) gone = JSON.parse(r.stdout)?.state !== "live";
      else gone = /not_found/.test(r.stdout + r.stderr);
      if (gone) {
        const k = this.known[addr];
        delete this.known[addr];
        if (k?.id) {
          const kind = k.kind ?? "claude";
          const fallback = kind === "claude" ? "Claude" : `Antigravity${k.account ? ` · ${k.account}` : ""}`;
          this.closed = [{ id: k.id, kind, account: k.account, name: k.name || fallback, cwd: k.cwd, machine: k.machine, space: k.space, spaceName: k.spaceName, at: Date.now() },
            ...this.closed.filter((c) => c.id !== k.id)].slice(0, CLOSED_MAX);
        }
        this.saveClaude();
        cx.notify();
      }
    } catch {}
    this.checking.delete(addr);
  }

  reopen(c, cx) {
    const sameMachine = (s) => (s.machine ?? null) === (c.machine ?? null);
    const space = spaces().find((s) => s.id === c.space) ?? spaces().find((s) => sameMachine(s) && s.name === c.spaceName) ?? spaces().find(sameMachine);
    if (!space) {
      notify({ title: "Can't reopen the session", body: c.machine ? `${c.machine} has no open space (is it connected?).` : "No space to open it in.", level: "error" });
      return;
    }
    const agy = c.kind === "agy";
    const argv = agy
      ? [c.account ? `agy-${c.account}` : "agy", "--dangerously-skip-permissions", "--conversation", c.id]
      : ["claude", "--dangerously-skip-permissions", "--resume", c.id];
    // Claude retitles its tab itself; Antigravity's tab keeps the chat's name.
    const custom = agy && c.name && !c.name.startsWith("Antigravity");
    const name = custom ? c.name : agy ? (c.account ? `Antigravity · ${c.account}` : "Antigravity") : "Claude";
    run("tab.new", { space: space.id, name, argv, ...(c.cwd ? { folder: c.cwd } : {}) });
    c.reopened = Date.now();
    this.saveClaude();
    cx.notify();
  }

  forget(c, cx) {
    this.closed = this.closed.filter((x) => x.id !== c.id);
    this.saveClaude();
    cx.notify();
  }

  // History rows to show: closed chats matching the account filter and search.
  closedShown(account) {
    const accountOf = (c) => (c.kind === "agy" ? `agy-${c.account}` : "claude");
    const now = Date.now();
    const where = shared("agents.machine") ?? "all";
    return this.closed.filter((c) => !(c.reopened && now - c.reopened < REOPEN_HIDE_MS))
      .filter((c) => where === "all" || (c.machine ?? "") === where)
      .filter((c) => account === "all" || accountOf(c) === account).filter((c) => !this.filter
      || [c.name, c.spaceName, c.machine ?? "This computer"].filter(Boolean).join(" ").toLowerCase().includes(this.filter));
  }

  closedRow(c, t, now) {
    return h_flex().id(`closed-${c.id}`).px(8).h(44).flex_none().rounded(8).items_center().gap(9)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_hover((on, cx) => { if (on) this.hoveredClosed = c.id; else if (this.hoveredClosed === c.id) this.hoveredClosed = null; cx.notify(); })
      .on_click((_e, cx) => this.reopen(c, cx))
      .on_mouse_down("right", () => openOverlay({ mod: "workbench-sessions", kind: "popup", width: 210, height: 100, props: { closedMenu: c } }))
      .child(image(c.kind === "agy" ? "icons/antigravity.svg" : "icons/claude.svg").size(16).flex_none().opacity(0.4))
      .child(v_flex().flex_1().min_w(0).tooltip(`Closed · click to resume “${c.name}”`)
        .child(div().truncate().text_color(t.dim).child(c.name))
        .child(div().truncate().text_size(10.5).text_color(t.dim)
          .child([c.kind === "agy" && c.account ? c.account : null, c.machine ?? "This computer", `closed ${duration(now - c.at)} ago`].filter(Boolean).join(" · "))))
      .when(this.hoveredClosed === c.id, (el) => el.child(div().id(`forget-${c.id}`).flex_none().p(2).rounded(4).text_color(t.dim)
        .hover((s) => s.bg(t.raised).text_color(t.foreground))
        .tooltip("Remove from history")
        .on_click((_e, cx) => { cx.stop_propagation(); this.forget(c, cx); })
        .child(svg("mods/workspace-chrome/x.svg").size(12))));
  }

  closedMenu(t, c) {
    const items = [
      ["Resume", "terminal", () => setShared("agents.resume", c.id)],
      ["Remove from history", "x", () => setShared("agents.forget", c.id), true],
    ];
    return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
      .children(items.map(([label, icon, action, danger]) => h_flex().id(`cm-${label}`).h(31).px(8).gap(9).rounded(7).items_center()
        .text_color(danger ? t.ansi1 : t.foreground).hover((el) => el.bg(t.hover))
        .on_click(() => { closeOverlay(props().overlay); action(); })
        .child(svg(`mods/workspace-chrome/${icon}.svg`).size(14).flex_none().text_color(danger ? t.ansi1 : t.muted))
        .child(div().flex_1().child(label))));
  }

  accountOf(a) {
    if (isClaude(a.program)) return "claude";
    if (isAntigravity(a.program)) {
      const active = this.agyActive[machineOf(a.address) ?? ""];
      return active && agyAccounts().length ? `agy-${active}` : "agy";
    }
    return null;
  }

  // The funnel's menu: which AI account, and which computer.
  accountMenu(t) {
    const account = shared("agents.account") ?? "all";
    const where = shared("agents.machine") ?? "all";
    const computers = [
      { id: "all", label: "All computers", icon: "mods/workspace-chrome/layers.svg" },
      { id: "", label: "This computer", icon: "mods/workspace-chrome/monitor.svg" },
      ...machines().filter((m) => m.name).map((m) => ({ id: m.name, label: m.name, icon: "mods/workspace-chrome/server.svg" })),
    ];
    const title = (text) => div().px(8).pt(6).pb(4).text_size(11).text_color(t.dim).child(text);
    const item = (x, on, key) => h_flex()
      .id(`${key}-${x.id || "local"}`)
      .h(31)
      .px(8)
      .gap(9)
      .rounded(7)
      .items_center()
      .text_color(t.foreground)
      .hover((el) => el.bg(t.hover))
      .on_click(() => {
        setShared(key, x.id);
        closeOverlay(props().overlay);
      })
      .child(x.icon.startsWith("icons/") ? image(x.icon).size(14).flex_none() : svg(x.icon).size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().child(x.label))
      .when(x.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)));
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(title("Account"))
      .children(accounts().map((x) => item(x, account, "agents.account")))
      .child(div().mx(8).my(4).h(1).bg(t.border))
      .child(title("Computer"))
      .children(computers.map((x) => item(x, where, "agents.machine")));
  }

  initRename(cx) {
    const m = props().renamePrompt;
    this.renameText = m.title ?? "";
    this.input = InputState.new({ value: this.renameText });
    if (this.renameText) this.input.set_selected_range({ start: 0, end: this.renameText.length });
    this.input.on("change", (_e, cx) => { this.renameText = this.input.value(); cx.notify(); });
    this.input.on("submit", () => this.submitRename());
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  submitRename() {
    const m = props().renamePrompt;
    const name = this.renameText.trim().replace(/\s+/g, " ");
    closeOverlay(props().overlay);
    if (!name || name === m.title) return;
    // A busy agent would take the text as a message: only rename it between turns.
    const status = agents().find((x) => x.address === m.address)?.status;
    if (status === "working" || status === "blocked") {
      notify({ title: `${m.agy ? "Antigravity" : "Claude"} is busy`, body: "Rename the session when it finishes its turn.", level: "warning" });
      return;
    }
    (async () => {
      try {
        const r = await hc(["send", m.address, `/rename ${name}`]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || "").trim() || `hc exited ${r.code}`);
        // Unnamed (an empty name), the tab shows Claude's title again.
        // Claude shows its name as the terminal title, so the tab goes unnamed to follow
        // it; Antigravity doesn't set a title, so its tab takes the name itself.
        if (m.tab) run("tab.rename", { id: m.tab, name: m.agy ? name : "" });
      } catch (e) {
        notify({ title: "Couldn't rename the session", body: String(e?.message ?? e).slice(0, 200), level: "error" });
      }
    })();
  }

  renamePrompt(t) {
    const m = props().renamePrompt;
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    return v_flex().id("rename-session").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); } })
      .w_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().child("Rename session"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().pt(16).pb(7).text_size(11.5).text_color(t.dim).child("Name"))
      .child(Input.new(this.input).h(36).px(10).rounded(9).border_1().border_color(t.accent).bg(t.background).text_size(12.8).text_color(t.foreground))
      .child(div().pt(6).text_size(11.5).text_color(t.dim).child(m.agy ? "Also the chat's name in Antigravity." : "Also the name in claude --resume."))
      .child(h_flex().pt(20).gap(8).justify_end()
        .child(button("rs-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
        .child(button("rs-save", "Save", true, () => this.submitRename())));
  }

  // Right-click or double-click on a session: the same kind of menu Spaces has.
  openRowMenu(a, name) {
    const target = { address: a.address, pane: a.pane, tab: a.tab, pinned: Boolean(a.pinned), title: name, claude: isClaude(a.program), agy: isAntigravity(a.program) };
    openOverlay({ mod: "workbench-sessions", kind: "popup", width: 200, height: 180, props: { rowMenu: target } });
  }

  rowMenu(t, m) {
    // Closing the tab asks first when it is the session's only pane; a split closes just its pane.
    const alone = panes().filter((p) => p.tab === m.tab).length <= 1;
    const items = [
      ["Open", "terminal", () => run("pane.focus", { pane: m.pane })],
      ...(m.tab ? [["Rename", "square-pen", () => renameSession(m)]] : []),
      [m.pinned ? "Unpin" : "Pin to the top", m.pinned ? "pin-off" : "pin", () => run("terminal.pin", { terminal: m.address, pinned: !m.pinned })],
      ["End session", "x", () => confirmEnd(m.title, m.claude || m.agy, alone && m.tab ? { name: "tab.close", args: { id: m.tab, confirmed: true } } : { name: "pane.close", args: { pane: m.pane } }), true],
    ];
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .children(items.map(([label, icon, action, danger]) => h_flex()
        .id(`row-${label}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(danger ? t.blocked : t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          closeOverlay(props().overlay);
          action();
        })
        .child(svg(`mods/workspace-chrome/${icon}.svg`).size(14).flex_none().text_color(danger ? t.blocked : t.muted))
        .child(div().flex_1().child(label))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Keep the original sibling order and draw connectors against the visible tree.
  tree(children, addr, visible = null, lead = []) {
    const kids = (children.get(addr) ?? []).filter(k => !visible || visible.has(k.address));
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(children, k.address, visible, [...lead, last ? "" : "│"]),
      ];
    });
  }

  childRows(t, addr, children, subs, shown, compact) {
    if (!subs.length) return [];
    const visible = new Set();
    // Walk leaves first so an idle ancestor of a busy child stays in context.
    for (let i = subs.length - 1; i >= 0; i--) {
      const k = subs[i].t;
      if (kidStatus(k, this.listed) !== "idle" || k.address === shown || visible.has(k.address)) {
        visible.add(k.address);
        if (k.parent !== addr) visible.add(k.parent);
      }
    }
    const hidden = subs.length - visible.size;
    const expanded = this.expandedIdle.has(addr);
    const rows = hidden && !expanded ? this.tree(children, addr, visible) : subs;
    const result = rows.map(s => this.subRow(t, s, shown, compact));
    if (hidden) {
      result.push(h_flex().id(`idle-${addr}`).h(25).pl(31).gap(6).items_center()
        .flex_none().rounded(6).text_size(11.5).text_color(t.muted).cursor_pointer()
        .hover(el => el.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          if (expanded) this.expandedIdle.delete(addr);
          else this.expandedIdle.add(addr);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${expanded ? "down" : "right"}.svg`).size(10))
        .child(`${expanded ? "Hide" : "Show"} ${hidden} idle`));
    }
    return result;
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  toggleSection(cx) {
    this.sectionFolded = !this.sectionFolded;
    localStorage.setItem("agents.sectionFolded", String(this.sectionFolded));
    setShared("sidebar.agentsFolded", this.sectionFolded);
    applySidebarFolds();
    cx.notify();
  }

  render(cx) {
    const t = theme();
    if (props()?.renamePrompt) return this.renamePrompt(t);
    if (props()?.sortMenu) return this.sortMenu(t);
    if (props()?.accountMenu) return this.accountMenu(t);
    if (props()?.closedMenu) return this.closedMenu(t, props().closedMenu);
    // The history menu (another instance) asks this one to resume or forget.
    for (const [key, act] of [["agents.resume", "reopen"], ["agents.forget", "forget"]]) {
      const id = shared(key);
      if (!id) continue;
      setShared(key, null);
      const c = this.closed.find((x) => x.id === id);
      if (c) cx.timer.after(0, (cx) => this[act](c, cx));
    }
    if (props()?.rowMenu) return this.rowMenu(t, props().rowMenu);
    const collapsed = narrow();
    const open = collapsed || !this.sectionFolded;
    const sort = sortOf();
    let list = agents();
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    const all = terminals();
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const children = new Map();
    const terminalNames = new Map();
    for (const k of all) {
      if (k.name) terminalNames.set(k.address, k.name);
      if (k.state !== "live" || !k.parent) continue;
      if (!children.has(k.parent)) children.set(k.parent, []);
      children.get(k.parent).push(k);
    }
    const trees = new Map(list.map(a => [a.address, this.tree(children, a.address)]));
    const nested = new Set(collapsed ? [] : list.flatMap(a => trees.get(a.address).map(s => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    // Account filter, then search: the session's title and names, its space and machine.
    const account = shared("agents.account") ?? "all";
    const where = shared("agents.machine") ?? "all";
    if (account !== "all") list = list.filter((a) => this.accountOf(a) === account);
    if (where !== "all") list = list.filter((a) => (machineOf(a.address) ?? "") === where);
    if (this.filter) list = list.filter((a) => [a.title, a.tab_name, a.pane_name, terminalNames.get(a.address), a.space_name, a.program?.name,
      a.address.includes("/") ? a.address.split("/")[0] : "This computer"].filter(Boolean).join(" ").toLowerCase().includes(this.filter));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...trees.get(a.address).map((s) => RANK[kidStatus(s.t, this.listed)] ?? 0))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : trees.get(a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...this.childRows(t, a.address, children, subs, shown, byPriority)];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const leads = leadPanes(panes());
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .px(8)
          .flex_none()
          .items_center()
          .gap(4)
          .hover((s) => s.bg(t.hover))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      const name = terminalNames.get(a.address) || more || a.program?.name || a.space_name || a.address;
      const context = [];
      if ((byPriority || isPinned) && a.space_name && a.space_name !== "~" && a.space_name !== name) context.push(a.space_name);
      // Which Antigravity account, as the closed rows say it.
      const acct = this.accountOf(a);
      if (acct?.startsWith("agy-")) context.push(acct.slice(4));
      context.push(machine || "This computer");
      if (when) context.push(duration(now - when));
      return h_flex()
        .id(`ag-${a.address}`)
        .px(8)
        .h(44)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .on_mouse_down("left", (e) => { if (e.click_count === 2) this.openRowMenu(a, name); })
        .on_mouse_down("right", () => this.openRowMenu(a, name))
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(v_flex().id(`task-${a.address}`).flex_1().min_w(0).tooltip(name)
          .child(div().truncate().font_medium().text_color(idle ? t.muted : t.foreground).child(name))
          .child(div().truncate().text_size(10.5).text_color(t.dim).child(context.join(" · "))))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin))
        .child(this.status(t, a, byPriority && !isPinned));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }
    // History: grouped by space, each closed chat goes after its space's live ones;
    // sorted by priority, they share a "Closed" section at the end.
    for (const c of this.closedShown(account)) {
      const id = byPriority ? "closed" : `sp-${c.space}`;
      let g = groups.find((x) => x.id === id) ?? (!byPriority && groups.find((x) => x.id.startsWith("sp-") && x.label === c.spaceName));
      if (!g) groups.push(g = { id, label: byPriority ? "Closed" : c.spaceName || "", status: null, members: [] });
      (g.closed ??= []).push(c);
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length + (g.closed?.length ?? 0)))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : [...g.members.flatMap(withKids), ...(g.closed ?? []).map((c) => this.closedRow(c, t, now))])]);

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .id("ag-header")
            .px(16)
            .h(FOLDED_PX)
            .flex_none()
            .items_center()
            .justify_between()
            .text_color(t.dim)
            .cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .tooltip(open ? "Collapse sessions" : "Expand sessions")
            .on_click((_e, cx) => this.toggleSection(cx))
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .text_size(11.5)
                .font_medium()
                .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
                .child("Sessions"),
            )
            .when(!open && list.length > 0, (el) => el.child(div().text_size(11).child(String(list.length))))
            .when(open, (el) => el.child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "workbench-sessions", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }); })
                .tooltip(`Sort sessions: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            )),
        ),
      )
      .when(open && !collapsed, (el) => el.child(h_flex().mx(8).mt(5).mb(4).h(28).flex_none().px(8).gap(9).items_center()
        .rounded(8).border_1().border_color(t.border).bg(t.chrome)
        .child(svg("mods/workspace-chrome/search.svg").size(13).text_color(t.dim))
        .child(Input.new(this.search).flex_1().h_full().text_size(12.5).text_color(t.foreground))
        .child(h_flex().id("ag-account").size(22).flex_none().mr(-4).items_center().justify_center().rounded(5)
          .text_color(account === "all" && where === "all" ? t.dim : t.accent)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(`Filter: ${accounts().find((x) => x.id === account)?.label ?? "All sessions"} · ${where === "all" ? "all computers" : where || "this computer"}`)
          .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "workbench-sessions", kind: "popup", width: 220, height: 330, props: { accountMenu: true } }); })
          .child(svg("mods/workbench-sessions/filter.svg").size(13)))))
      .when(open && !collapsed && list.length === 0 && !this.closedShown(account).length && (Boolean(this.filter) || account !== "all" || where !== "all"), (el) =>
        el.child(div().px(16).py(12).text_size(12).text_color(t.muted).child(this.filter ? `No sessions match “${this.filter}”` : "No sessions for this filter")))
      .when(open && list.length === 0 && !this.closed.length && !collapsed && !this.filter && account === "all" && where === "all", (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No sessions yet. Agent sessions show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .when(open, (el) => el.child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows)))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}

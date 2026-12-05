import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { appHome, nextCommand, spaces, panes, agents, run, openOverlay, theme, window, shared, layout, settings, focused, hc, readTextFile, checking, home } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// Names a launcher gives new tabs: they stand in until the agent sets its own title,
// so they count as automatic, like an unnamed tab. "PowerShell" is the usual first
// tab of a pinned Windows space. A Serial Console tab falls back to a shell when the
// console closes, so an agent started there follows its title too.
const isLauncherName = (name) => /^(Terminal|PowerShell|Claude|Antigravity( · [\w.-]+)?|Serial Console)$/.test(name ?? "");

// A tab Herdr or a launcher named (unnamed, after its program, or a launcher name)
// follows its agent's live title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named || isLauncherName(tab.name)) && telling ? live : base;
}

// A Claude tab is renamed and handled through workbench-sessions' dialog and menu, so the
// name goes to Claude (`/rename`) and matches Sessions and `claude --resume`.
const DRAWINGS_POLL_MS = 2500;
// A run started this recently opens the Drawings panel.
const DRAWINGS_FRESH_S = 20;
const isClaude = (program) => program?.key === "claude";
const isAntigravity = (program) => /antigravity|agy/i.test(`${program?.key ?? ""} ${program?.name ?? ""}`);
function claudeTarget(c, lead, name) {
  const a = agents().find((x) => x.address === lead.terminal);
  return { address: lead.terminal, pane: lead.pane, tab: c.id, pinned: Boolean(a?.pinned), title: name, claude: isClaude(lead.program), agy: isAntigravity(lead.program) };
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    cx.spawn(async cx => {
      for (;;) {
        if (await nextCommand() === "serial") {
          this.openSerial();
          cx.notify();
        }
      }
    });
    // Watched here, in a block that's always running: the Drawings panel itself only
    // starts once it's first shown.
    this.drawingRuns = new Set();
    if (!checking()) cx.timer.every(DRAWINGS_POLL_MS, cx => this.watchDrawings(cx));
  }

  // Opens the Drawings panel when a technical-drawings run starts on this computer,
  // once per run. The skill lists the folders it reports in; terminals' drawings/
  // folders are checked too.
  watchDrawings(cx) {
    if (this.drawingsBusy) return;
    this.drawingsBusy = true;
    cx.spawn(async () => {
      let runs = [];
      try { runs = JSON.parse(await readTextFile(`${home()}/.cache/technical-drawings/runs.json`) ?? "{}").runs ?? []; } catch {}
      const local = panes().filter(p => p.terminal && !p.terminal.includes("/") && p.cwd).map(p => `${p.cwd}/drawings`);
      const folders = [...new Set([...runs.map(r => r.dir), ...local])].slice(0, 12);
      for (const folder of folders) {
        try {
          const data = JSON.parse(await readTextFile(`${folder}/progress.json`) ?? "null");
          const key = `${folder}|${data?.run}`;
          if (!data?.run || this.drawingRuns.has(key)) continue;
          this.drawingRuns.add(key);
          if (Date.now() / 1000 - (data.started ?? 0) > DRAWINGS_FRESH_S) continue;
          run("layout.select", { stack: "panel-body", child: "drawings" });
          run("layout.show", { id: "panel" });
          break;
        } catch {}
      }
      this.drawingsBusy = false;
    });
  }

  // The focused terminal when the shown tab is a Serial Console, else null.
  serialTerminal() {
    const f = focused();
    if (!f?.terminal) return null;
    const tab = spaces().flatMap(space => space.tabs ?? []).find(item => item.id === f.tab);
    if (tab?.name !== "Serial Console") return null;
    // After the console closes the tab is a shell: Ctrl+A, Ctrl+Q would go to whatever
    // runs there (an agent started in it), so only the console itself gets the button.
    const program = panes().find(p => p.terminal === f.terminal)?.program;
    return program?.agent || program?.shell ? null : f.terminal;
  }

  openSerial() {
    const allSpaces = spaces();
    const active = allSpaces.find(space => space.active);
    const local = active?.machine ? allSpaces.find(space => !space.machine) : active;
    if (active?.machine && !local) return;
    // macOS and Linux: the Serial tab (workbench-serial). Windows keeps the terminal console.
    if (window()?.platform !== "windows") {
      run("tab.new", { name: "Serial", space: local?.id, mod: "workbench-serial" });
      return;
    }
    const python = ["python", "-X", "utf8"];
    run("tab.new", {
      name: "Serial Console",
      space: local?.id,
      argv: [...python, "-B", `${appHome()}/mods/workbench-new-menu/serial_console.py`],
    });
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const item = (c, i) => {
      const lead = panes().find(p => p.tab === c.id && p.program?.agent) ?? panes().find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) {
          if (isClaude(program) || isAntigravity(program)) openOverlay({ mod: "workbench-sessions", kind: "dialog", width: 380, height: 200, props: { renamePrompt: claudeTarget(c, lead, name) } });
          else run("tab.rename", { id: c.id });
        } })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          if (isClaude(program) || isAntigravity(program)) openOverlay({ mod: "workbench-sessions", kind: "popup", width: 200, height: 180, props: { rowMenu: claudeTarget(c, lead, name) } });
          else openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } });
        })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => {
          cx.stop_propagation();
          // An agent's tab asks first; its chat can be found again with --resume.
          if (!program?.agent) return run("tab.close", { id: c.id });
          openOverlay({ mod: "confirm", kind: "dialog", width: 400, height: 180, props: {
            title: `End “${name}”?`,
            detail: isClaude(program) || isAntigravity(program) ? "It stops and its tab closes. Find the chat again with --resume." : "The agent stops and its tab closes.",
            command: { name: "tab.close", args: { id: c.id, confirmed: true } },
          } });
        }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    // Herdr lists its own panels; Drawings (workbench-drawings) is always offered too.
    const enabled = [...new Set([...(shared("workspace.panels") ?? ["files", "changes"]), "drawings"])];
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(14)).child(label);
    };
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => this.wheel(e))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item)))
      .child(button("tab-new", "+", () => run("mod.open", { name: "workbench-new-menu" })))
      .when(!space?.machine || spaces().some(s => !s.machine), el => el.child(
        h_flex().id("serial-console").h(26).px(8).gap(5).flex_none().items_center().rounded(6)
          .text_size(12).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stop).on_click(() => this.openSerial())
          .child(svg("mods/workbench-new-menu/serial.svg").size(14)).child("Serial")))
      .when(this.serialTerminal() !== null, el => el.child(
        h_flex().id("serial-disconnect").h(26).px(8).gap(5).flex_none().items_center().rounded(6)
          .text_size(12).bg(t.selected).text_color(t.foreground).hover(s => s.bg(t.hover))
          .tooltip("Disconnect the serial port and go back to the port settings")
          .on_mouse_down("left", stop)
          .on_click(() => { const term = this.serialTerminal(); if (term) hc(["keys", term, "ctrl+a", "ctrl+q"]); })
          .child("Disconnect")))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
      .when(enabled.includes("drawings"), el => el.child(panelButton("drawings", "Drawings", "mods/workbench-drawings/drawings.svg")))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}

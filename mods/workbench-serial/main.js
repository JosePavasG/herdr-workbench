// Serial: a serial monitor for electronics in its own tab.
// serial_bridge.py (pyserial) holds the port in its own process and talks to this tab
// through files in data/workbench-serial/<session>/, so a recording keeps going while
// the tab or the window is closed; reopening Serial offers to attach to it.
// Features people ask for most in serial monitors: ports listed with their chip name and
// hot-plug refresh, auto-reconnect when a board resets or is unplugged, DTR/RTS control
// that doesn't reset the board on connect, a reset button, timestamps, hex view and hex
// send, filter, error/warning highlight, pause without losing data, send history, line
// ending choice, and long unattended recordings to a timestamped log file.
// Two modes. Terminal (the default, like Pymakr): click the log and type; every key goes
// to the device as you press it and the device's echo shows it, with the prompt and the
// cursor on the last line, colours, and the time of each line. ⌘V pastes (a block of
// several lines goes through MicroPython's paste mode). Lines: a send box, Enter sends
// the whole line with the chosen ending.
// Keys (Lines mode): Enter sends, Up/Down walk the send history, Escape returns to the send box.
// Ctrl+C, Ctrl+D, Ctrl+A, Ctrl+B and Ctrl+E send that control byte, as in a terminal
// (MicroPython: interrupt, soft reset, raw REPL, normal REPL, paste mode).
// Commands (keys.json or herdr-app do): workbench-serial.connect, .disconnect, .toggle,
// .record, .clear, .pause, .reset.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, v_virtual_list, VirtualListScrollHandle, Scrollbar, Popover } from "gpui-base";
import { theme, settings, nextCommand, exec, readTextFile, watchFolder, appHome, home, props, checking, window } from "herdr";

const PY = "/usr/bin/python3";
const BAUDS = [300, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 74880, 115200, 230400, 250000, 460800, 500000, 921600, 1000000, 2000000];
const OPTIONS = {
  bytesize: [8, 7, 6, 5],
  parity: ["None", "Even", "Odd", "Mark", "Space"],
  stopbits: [1, 2],
  flow: ["None", "RTS/CTS", "XON/XOFF"],
};
const ENDINGS = ["LF", "CR", "CRLF", "None"];
const LOG_FOLDER = "~/Documents/Herdr Serial Logs";
const HISTORY_MAX = 50;
// Control keys sent as one byte, and what MicroPython does with each.
const CTRL_KEYS = {
  c: "Ctrl+C: stop the running program (MicroPython: back to the >>> prompt)",
  d: "Ctrl+D: soft reset (MicroPython: restarts main.py; in paste mode, runs the pasted code)",
  a: "Ctrl+A: raw REPL",
  b: "Ctrl+B: normal REPL",
  e: "Ctrl+E: paste mode (paste a block, then Ctrl+D)",
};
// What a terminal sends for the keys that don't type a character.
const TERM_KEYS = {
  enter: "\r", backspace: "\x7f", tab: "\t", escape: "\x1b", delete: "\x1b[3~",
  up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D", home: "\x1b[H", end: "\x1b[F",
  pageup: "\x1b[5~", pagedown: "\x1b[6~", space: " ",
};
const TAIL_MAX = 1500; // lines the view keeps (the bridge keeps the same number)
const ROW_H = 19;
// The tab touches its session's "alive" file this often; the bridge ends a session
// left without a tab (unless it records).
const ALIVE_MS = 5000;
// A session whose "alive" was touched this recently has a tab showing it.
const ALIVE_FRESH_S = 12;
const ERROR_RE = /\b(error|err|fail(ed|ure)?|fatal|panic|exception|abort(ed)?|guru meditation|brownout)\b/i;
const WARN_RE = /\b(warn(ing)?|timeout|retry(ing)?)\b/i;

const shortPort = (device) => (device ?? "").replace(/^\/dev\/(cu\.|tty\.)?/, "");
function bytes(n) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} kB` : `${(n / 1048576).toFixed(1)} MB`;
}
function since(t) {
  const s = Math.max(0, Math.round(Date.now() / 1000 - t));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
function stamp(t) {
  const d = new Date(t * 1000);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

export default class Serial extends View {
  init(_props, cx) {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem("prefs") ?? "{}") ?? {}; } catch {}
    this.prefs = {
      port: null, baud: 115200, bytesize: 8, parity: "None", stopbits: 1, flow: "None",
      mode: "terminal", ending: "LF", autoscroll: true, timestamps: true, hex: false, sendHex: false, folder: LOG_FOLDER, history: [],
      ...saved,
    };
    this.ports = [];
    this.pyserial = true;
    this.state = null;
    this.lines = [];
    this.sel = null;       // selected range of line numbers {a, b}
    this.anchor = null;    // line pressed, until the button is released
    this.dragY = null;     // pointer height in the log while dragging a selection
    this.dragH = 0;
    this.copied = false;
    this.picker = null; // "port" | "baud" | "advanced"
    this.paused = false;
    this.frozen = null; // lines kept on screen while paused
    this.filter = "";
    this.histIndex = -1;
    this.cmdSeq = 0;
    this.orphans = [];
    this.handle = cx.focus_handle();
    this.term = cx.focus_handle();  // the log in Terminal mode: keys typed there go to the device
    this.typed = "";
    this.scroll = VirtualListScrollHandle.new();
    this.follow = true; // keep the newest line on screen until the user scrolls up

    this.input = InputState.new({ placeholder: "Send to the device…  (Enter)" });
    this.input.on("submit", (_e, cx) => this.send(cx));
    this.input.on("change", (_e, cx) => { this.draft = this.input.value(); cx.notify(); });
    this.draft = "";
    this.search = InputState.new({ placeholder: "Filter" });
    this.search.on("change", (_e, cx) => { this.filter = this.search.value().trim().toLowerCase(); cx.notify(); });
    this.baudInput = InputState.new({ placeholder: "Custom baud" });
    this.baudInput.on("submit", (_e, cx) => {
      const v = parseInt(this.baudInput.value(), 10);
      if (v > 0) { this.setPref("baud", v); this.picker = null; cx.notify(); }
    });

    if (checking()) return;
    this.base = `${appHome()}/data/workbench-serial`;
    this.session = props()?.session ?? null;
    cx.timer.every(2000, (cx) => { if (!this.state?.connected) this.refreshPorts(cx); });
    cx.timer.every(ALIVE_MS, () => { if (this.dir) exec("touch", [`${this.dir}/alive`]).catch(() => {}); });
    cx.timer.every(500, (cx) => { this.read(cx); });
    cx.timer.every(60, (cx) => this.dragScroll(cx));
    this.start(cx);
  }

  setPref(key, value) {
    this.prefs[key] = value;
    try { localStorage.setItem("prefs", JSON.stringify(this.prefs)); } catch {}
  }

  get dir() { return this.session ? `${this.base}/${this.session}` : null; }

  async start(cx) {
    await exec("mkdir", ["-p", this.base]).catch(() => {});
    // Drop the folders of sessions that ended (their bridge stopped); recordings live elsewhere.
    await exec("sh", ["-c", 'for d in "$1"/*/; do [ -f "$d/state.json" ] && grep -q "\"running\": false" "$d/state.json" && rm -rf "$d"; done; true', "sh", this.base]).catch(() => {});
    this.findOrphans(cx);
    this.refreshPorts(cx);
    if (this.session) this.watch(cx);
    // Commands for keys.json ("cmd-shift-s": "workbench-serial:connect") and herdr-app do.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        const active = this.bridgeAlive() && (this.state?.connected || this.state?.reconnecting);
        if (c === "focus") this.input.focus();
        else if (c === "connect") await this.connect(cx);
        else if (c === "disconnect") await this.disconnect(cx);
        else if (c === "toggle") active ? await this.disconnect(cx) : await this.connect(cx);
        else if (c === "record" && this.state?.running) await this.toggleRecord(cx);
        else if (c === "clear") { await this.command("clear"); this.lines = []; }
        else if (c === "pause") this.togglePause(cx);
        else if (c === "autoscroll") this.toggleAutoscroll(cx);
        else if (c === "reset") await this.command("reset");
        cx.notify();
      }
    });
  }

  // Sessions still running without a tab (a recording left going): offered to attach.
  async findOrphans(cx) {
    const script = 'for d in "$1"/*/; do [ -f "$d/state.json" ] || continue; a=0; [ -f "$d/alive" ] && a=$(stat -f %m "$d/alive" 2>/dev/null || stat -c %Y "$d/alive"); printf "%s\\t%s\\n" "$(basename "$d")" "$a"; done';
    const r = await exec("sh", ["-c", script, "sh", this.base]).catch(() => null);
    const found = [];
    let lastIsBusy = false;
    for (const row of (r?.stdout ?? "").split("\n").filter(Boolean)) {
      const [id, alive] = row.split("\t");
      // A session another open tab keeps alive is that tab's: never taken, not even the
      // last one used ("lastSession" is shared by every Serial tab, so it may be another
      // tab's). Its tab touches "alive" every few seconds; one gone quiet has no tab.
      if (id === this.session) continue;
      if (Date.now() / 1000 - Number(alive) < ALIVE_FRESH_S) {
        if (id === this.prefs.lastSession) lastIsBusy = true;
        continue;
      }
      try {
        const st = JSON.parse(await readTextFile(`${this.base}/${id}/state.json`) ?? "null");
        if (st?.running && Date.now() / 1000 - st.updated < 10) found.push({ id, state: st });
      } catch {}
    }
    // The last session used, with no tab left (this tab reloaded or Herdr restarted): take
    // it back silently. Right after a reload the old copy's "alive" is still fresh, so look
    // again once it would have gone stale; if another tab still keeps it, it stays there.
    const mine = found.find((o) => o.id === this.prefs.lastSession);
    if (mine && !this.session) { this.attach(mine.id, cx); return; }
    if (lastIsBusy && !this.session && !this.recheckedOrphans) {
      this.recheckedOrphans = true;
      cx.timer.after((ALIVE_FRESH_S + 1) * 1000, (cx) => { if (!this.session) this.findOrphans(cx); });
    }
    this.orphans = found;
    cx.notify();
  }

  async refreshPorts(cx) {
    const r = await exec(PY, [`${appHome()}/mods/workbench-serial/serial_bridge.py`, "--list"]).catch(() => null);
    try {
      const d = JSON.parse(r?.stdout || "{}");
      this.pyserial = d.pyserial !== false;
      this.ports = d.ports ?? [];
      // The saved port when it's plugged in, else the first one there is.
      if (this.ports.length && !this.ports.some((x) => x.device === this.prefs.port) && !this.state?.connected && !this.state?.reconnecting) this.setPref("port", this.ports[0].device);
    } catch { this.pyserial = Boolean(r && r.code === 0); }
    cx.notify();
  }

  // Starts a bridge for this tab (its own session folder) if none is running.
  // Closing the tab ends its session, so the port is free at once for another tab or
  // program. A recording keeps going: the bridge stays, and a Serial tab offers to open it.
  async close(_cx) {
    if (this.dir && this.bridgeAlive() && !this.state?.record) await this.command("quit");
  }

  // Makes this tab's session folder, and returns a function that starts its bridge if none
  // is running. The caller writes its first command in between: a new bridge reads the
  // commands already waiting when it starts, so that command can't be missed.
  async prepareBridge() {
    if (this.bridgeAlive()) return () => {};
    this.session = this.session ?? `s${Date.now().toString(36)}`;
    this.setPref("lastSession", this.session);
    const dir = this.dir;
    await exec("sh", ["-c", 'mkdir -p "$1/cmd" && touch "$1/alive"', "sh", dir]);
    // Not awaited: the bridge is started in the background, with no tie to this tab
    // (stdin from /dev/null), so nothing here waits on it.
    return () => exec("sh", ["-c", 'nohup "$0" "$1" --dir "$2" </dev/null >"$2/bridge.log" 2>&1 &', PY, `${appHome()}/mods/workbench-serial/serial_bridge.py`, dir]).catch(() => {});
  }

  async command(op, args = {}) {
    if (!this.dir) return;
    this.cmdSeq += 1;
    const name = `${Date.now()}-${String(this.cmdSeq).padStart(5, "0")}.json`;
    const path = `${this.dir}/cmd/${name}`;
    await exec("sh", ["-c", 'printf "%s" "$1" > "$2.tmp" && mv "$2.tmp" "$2"', "sh", JSON.stringify({ op, ...args }), path]).catch(() => {});
  }

  watch(cx) {
    if (this.watching === this.dir) return;
    this.watching = this.dir;
    const dir = this.dir;
    cx.spawn(async (cx) => {
      while (this.watching === dir) {
        const w = watchFolder(dir);
        this.watchHandle = w;
        await w;
        await this.read(cx);
      }
    });
  }

  async read(cx) {
    if (!this.dir || this.reading) return;
    this.reading = true;
    try {
      const st = JSON.parse(await readTextFile(`${this.dir}/state.json`) ?? "null");
      if (st) this.state = st;
      if (st && (st.connected || st.reconnecting)) this.connecting = false;
      // live.jsonl only grows: read the lines after the ones already read. When the bridge
      // rewrites it (gen changes: cut back, or Clear), start again from its first line.
      if (st && (st.gen !== this.liveGen || st.seq !== this.liveSeq)) {
        const fresh = st.gen !== this.liveGen;
        const from = fresh ? 1 : this.liveRead + 1;
        const r = await exec("tail", ["-n", `+${from}`, `${this.dir}/live.jsonl`]).catch(() => null);
        if (r?.code === 0) {
          const text = r.stdout, end = text.lastIndexOf("\n");  // a line still being written waits
          const rows = end < 0 ? [] : text.slice(0, end).split("\n");
          const parsed = [];
          for (const row of rows) { try { parsed.push(JSON.parse(row)); } catch {} }
          this.liveRead = (fresh ? 0 : this.liveRead) + rows.length;
          this.liveGen = st.gen;
          this.liveSeq = !text || text.endsWith("\n") ? st.seq : null;  // partial: read again
          const all = fresh ? parsed : this.lines.concat(parsed);
          this.lines = all.length > TAIL_MAX ? all.slice(all.length - TAIL_MAX) : all;
          if (this.prefs.autoscroll && this.follow && !this.paused) this.scroll.scroll_to_bottom();
        }
      }
    } catch {}
    this.reading = false;
    cx.notify();
  }

  async connect(cx) {
    if (!this.prefs.port) { this.picker = "port"; cx.notify(); return; }
    if (this.connecting) return;
    this.picker = null;
    // Starting the bridge and opening the port takes about a second: show it at once,
    // and ignore more clicks until the bridge answers (or 5 s pass).
    this.connecting = true;
    cx.timer.after(5000, (cx) => { if (this.connecting) { this.connecting = false; cx.notify(); } });
    cx.notify();
    const start = await this.prepareBridge();
    this.watch(cx);
    const p = this.prefs;
    await this.command("connect", {
      port: p.port, baud: p.baud, bytesize: p.bytesize, parity: p.parity, stopbits: p.stopbits, flow: p.flow,
      dtr: this.state?.settings?.port ? this.state.dtr : true, rts: this.state?.settings?.port ? this.state.rts : true,
    });
    start();
    if (this.prefs.mode === "terminal") this.term.focus();
    cx.notify();
  }

  // Whether the bridge behind this.state is still running. A bridge that ended (its tab
  // closed, or it was stopped) leaves its last state behind, possibly "connected" or
  // "waiting to reconnect": believing it made the first click of Connect a "Stop waiting"
  // sent to nobody, so a second click was needed.
  bridgeAlive() {
    const st = this.state;
    return Boolean(st?.running) && Date.now() / 1000 - (st.updated ?? 0) < 10;
  }

  async disconnect(cx) {
    await this.command("disconnect");
    cx.notify();
  }

  attach(id, cx) {
    this.session = id;
    this.liveGen = undefined;  // read its live.jsonl from the start
    this.setPref("lastSession", id);
    this.orphans = this.orphans.filter((o) => o.id !== id);
    exec("touch", [`${this.dir}/alive`]).catch(() => {});
    this.watch(cx);
    this.read(cx);
  }

  send(cx) {
    const text = this.input.value();
    // Nothing typed, nothing sent (not even the line ending).
    if (!text.trim() || !this.state?.connected) return;
    this.command("send", { text, ending: this.prefs.ending, hex: this.prefs.sendHex });
    if (text) {
      const h = [text, ...this.prefs.history.filter((x) => x !== text)].slice(0, HISTORY_MAX);
      this.setPref("history", h);
    }
    this.histIndex = -1;
    this.input.set_value("");
    this.draft = "";
    cx.notify();
  }

  // Terminal mode: a key as the bytes a terminal sends for it (xterm/VT100, like Pymakr).
  // Keys pressed together are sent in one write.
  termKey(e, cx) {
    const m = e.modifiers ?? {};
    const k = e.keystroke;
    if (k === "cmd-c" && this.sel) { this.copySelection(cx); cx.stop_propagation(); return; }
    if (k === "cmd-v") { this.paste(cx); cx.stop_propagation(); return; }
    if (m.platform) return;                            // other ⌘ shortcuts belong to Herdr
    const data = m.control && /^[a-z]$/.test(e.key)
      ? String.fromCharCode(e.key.charCodeAt(0) - 96)  // Ctrl+C is 0x03, as in any terminal
      : TERM_KEYS[e.key] ?? (e.key_char && !m.control ? e.key_char : null);
    if (data === null) return;
    this.type(data, cx);
    cx.stop_propagation();
  }

  type(data, cx) {
    if (!this.state?.connected) return;
    if (this.sel) this.clearSelection(cx);
    if (!this.follow) this.jumpToLatest(cx);
    this.typed += data;
    if (this.typedTimer) return;
    this.typedTimer = true;
    cx.timer.after(8, () => {
      this.typedTimer = false;
      const out = this.typed;
      this.typed = "";
      if (out) this.command("write", { data: out });
    });
  }

  // One line goes in as typed; several lines use MicroPython's paste mode (Ctrl+E, the
  // text, Ctrl+D), so indentation survives and the block runs once, as in Pymakr.
  paste(cx) {
    const text = (cx.read_from_clipboard() ?? "").replace(/\r\n?/g, "\n");
    if (!text) return;
    const block = text.replace(/\n+$/, "");
    // Lines are sent with CR, as a terminal sends Enter (MicroPython then echoes "=== ").
    if (block.includes("\n")) this.type("\x05" + block.replace(/\n/g, "\r") + "\x04", cx);
    else this.type(block, cx);
  }

  sendCtrl(key, cx) {
    if (!this.state?.connected) return;
    this.command("ctrl", { key });
    cx?.notify();
  }

  key(e, cx) {
    const h = this.prefs.history;
    const ctrl = /^ctrl-([a-z])$/.exec(e.keystroke);
    if (ctrl && CTRL_KEYS[ctrl[1]] && this.state?.connected) {
      this.sendCtrl(ctrl[1], cx);
    } else if (this.sel && e.keystroke === "cmd-c") {
      this.copySelection(cx);
    } else if (this.sel && e.key === "escape") {
      this.clearSelection(cx);
      this.input.focus();
    } else if (e.key === "up" && h.length) {
      this.histIndex = Math.min(h.length - 1, this.histIndex + 1);
      this.input.set_value(h[this.histIndex]);
    } else if (e.key === "down" && this.histIndex >= 0) {
      this.histIndex -= 1;
      this.input.set_value(this.histIndex >= 0 ? h[this.histIndex] : "");
    } else if (e.key === "escape") {
      this.picker = null;
      this.input.focus();
    } else return;
    cx.stop_propagation();
    cx.notify();
  }

  // Starting records to the log folder; stopping asks where to keep the file (a native
  // Save panel), moves it there, and offers to delete it when the panel is cancelled.
  async toggleRecord(cx) {
    const path = this.state?.record;
    if (!path) {
      await this.command("record", { on: true, folder: this.prefs.folder });
      return;
    }
    await this.command("record", { on: false });
    const name = path.split("/").pop();
    const folder = path.slice(0, path.length - name.length - 1);
    const script = [
      "on run argv",
      "  set f to POSIX file (item 2 of argv) as alias",
      '  tell application (path to frontmost application as text) to set p to choose file name with prompt "Save the serial recording" default name (item 1 of argv) default location f',
      "  return POSIX path of p",
      "end run",
    ].join("\n");
    const r = await exec("osascript", ["-e", script, name, folder], { timeout: 600000 }).catch(() => null);
    const dest = r?.code === 0 ? r.stdout.trim() : "";
    if (dest && dest !== path) {
      const mv = await exec("mv", ["-f", path, dest]).catch(() => null);
      this.notice = mv?.code === 0
        ? { text: `Saved to ${dest.replace(home(), "~")}`, path: dest }
        : { text: `Couldn't move it; it's still in ${folder.replace(home(), "~")}`, path, error: true };
    } else if (dest) {
      this.notice = { text: `Saved to ${dest.replace(home(), "~")}`, path: dest };
    } else {
      this.notice = { text: `Not moved: kept in ${folder.replace(home(), "~")}`, path, offerDelete: true };
    }
    const shown = this.notice;
    cx.timer.after(15000, (cx) => { if (this.notice === shown) { this.notice = null; cx.notify(); } });
    cx.notify();
  }

  // Line selection: press on a line and drag to pick a range (Shift+click extends it).
  // Rows are matched by their line number, so new data doesn't move the selection.
  // The scroll handle measures in its own units, which differ from the pointer's when the
  // interface is zoomed (measured: 1.11x). Convert with the viewport, and take the row
  // height from the content, rather than assuming ROW_H in pointer pixels.
  scrollGeometry(boxHeight) {
    const count = this.shown().length, view = this.scroll.viewport_size().height, content = this.scroll.content_size().height;
    const k = boxHeight > 0 && view > 0 ? view / boxHeight : 1;
    const row = count > 0 && content > 0 ? content / count : ROW_H;
    return { k, row, top: this.scroll.offset().y };
  }

  rowAt(e) {
    const y = e.local_position?.y;
    const lines = this.shown();
    if (y === undefined || !lines.length) return null;
    const g = this.scrollGeometry(e.bounds?.height ?? 0);
    const i = Math.floor((y * g.k + g.top) / g.row);
    return lines[Math.max(0, Math.min(lines.length - 1, i))].n;
  }

  // A plain click selects nothing and keeps following; a selection starts when the pointer
  // is dragged (even along a single line), on a double-click (one line) or a Shift+click.
  selectDown(e, cx) {
    if (e.bounds && e.local_position && e.local_position.x > e.bounds.width - 14) return;  // the scrollbar
    const n = this.rowAt(e);
    if (n === null) return;
    if (e.modifiers?.shift && this.sel) this.select({ a: this.sel.a, b: n }, cx);
    else if (e.click_count === 2) this.select({ a: n, b: n }, cx);
    else {
      this.anchor = n;  // a drag from here may become a selection
      this.pressAt = e.position;
      if (this.sel) this.clearSelection(cx);
    }
  }

  selectMove(e, cx) {
    if (this.anchor === null) return;
    if (e.pressed_button !== "left") { this.anchor = null; this.dragY = null; return; }  // released outside the window
    this.dragY = e.local_position?.y ?? null;
    this.dragH = e.bounds?.height ?? 0;
    const n = this.rowAt(e);
    if (n === null) return;
    const moved = this.pressAt && e.position && Math.hypot(e.position.x - this.pressAt.x, e.position.y - this.pressAt.y) > 4;
    if (!this.sel && (n !== this.anchor || moved)) this.select({ a: this.anchor, b: n }, cx);
    else if (this.sel && n !== this.sel.b) { this.sel = { a: this.sel.a, b: n }; cx.notify(); }
  }

  // While a selection is dragged to the log's top or bottom edge (or past it), scroll and
  // keep extending it, faster the further the pointer goes.
  dragScroll(cx) {
    if (this.anchor === null || !this.sel || this.dragY === null || !this.dragH) return;
    const lines = this.shown(), g = this.scrollGeometry(this.dragH), edge = g.row / g.k;
    const over = this.dragY < edge ? this.dragY - edge : this.dragY > this.dragH - edge ? this.dragY - (this.dragH - edge) : 0;
    if (!over || !lines.length) return;
    const step = Math.sign(over) * (1 + Math.floor(Math.abs(over) / 30));
    const top = Math.floor(g.top / g.row), rows = Math.floor(this.dragH * g.k / g.row);
    const target = Math.max(0, Math.min(lines.length - 1, (step > 0 ? top + rows - 1 : top) + step));
    this.scroll.scroll_to_item(target);
    this.sel = { a: this.sel.a, b: lines[target].n };
    cx.notify();
  }

  select(range, cx) {
    this.sel = range;
    this.copied = false;
    this.handle.focus();  // so Cmd+C reaches the log rather than the send box
    cx.notify();
  }

  // Selecting doesn't touch autoscroll: rows are matched by line number, so the selection
  // stays on its lines while new ones keep arriving.
  clearSelection(cx) {
    this.sel = null;
    cx.notify();
  }

  selectedLines() {
    if (!this.sel) return [];
    const lo = Math.min(this.sel.a, this.sel.b), hi = Math.max(this.sel.a, this.sel.b);
    return this.shown().filter((l) => l.n >= lo && l.n <= hi);
  }

  // Copies the selected lines as shown: with the time and the raw bytes when those are on.
  copySelection(cx) {
    const p = this.prefs;
    const text = this.selectedLines().map((l) => {
      const body = p.hex && l.k !== "sys" ? (l.h || "") : (l.s || "");
      return (p.timestamps ? stamp(l.t) + "  " : "") + (l.k === "tx" ? "→ " : "") + body;
    }).join("\n");
    if (!text) return;
    cx.write_to_clipboard(text);
    this.copied = true;
    const sel = this.sel;
    cx.timer.after(1500, (cx) => { if (this.sel === sel) { this.copied = false; cx.notify(); } });
    cx.notify();
  }

  // Wheel or trackpad: scrolling up stops following; scrolling back to the end resumes.
  wheel(e, cx) {
    const dy = e.delta_lines ? e.delta_lines.y : e.delta?.y ?? 0;
    if (dy > 0 && this.follow) { this.follow = false; cx.notify(); return; }
    if (dy < 0 && !this.follow) {
      cx.timer.after(60, (cx) => {
        const off = this.scroll.offset().y, view = this.scroll.viewport_size().height, size = this.scroll.content_size().height;
        if (this.prefs.autoscroll && off + view >= size - ROW_H) { this.follow = true; cx.notify(); }
      });
    }
  }

  jumpToLatest(cx) {
    this.follow = true;
    this.scroll.scroll_to_bottom();
    cx.notify();
  }

  // Like the Arduino IDE's Autoscroll box: off, new lines arrive without moving the view.
  toggleAutoscroll(cx) {
    this.setPref("autoscroll", !this.prefs.autoscroll);
    if (this.prefs.autoscroll) this.jumpToLatest(cx);
    else { this.follow = false; cx.notify(); }
  }

  togglePause(cx) {
    this.paused = !this.paused;
    this.frozen = this.paused ? this.lines : null;
    cx.notify();
  }

  shown() {
    const lines = this.paused ? this.frozen ?? [] : this.lines;
    if (!this.filter) return lines;
    return lines.filter((l) => l.s.toLowerCase().includes(this.filter) || (this.prefs.hex && (l.h ?? "").includes(this.filter)));
  }

  render() {
    const t = theme();
    const st = this.state;
    const p = this.prefs;
    const live = this.bridgeAlive();
    const connected = live && Boolean(st?.connected);
    const trying = live && Boolean(st?.reconnecting);
    const active = connected || trying;
    const recording = Boolean(st?.record);
    const font = settings();
    const mono = font?.font_family ?? "Menlo";
    const lines = this.shown();
    const portInfo = this.ports.find((x) => x.device === p.port);

    const chip = (id, label, on, action, tip, opts = {}) => h_flex().id(id).h(26).px(9).gap(5).items_center().rounded(7).flex_none()
      .when(Boolean(opts.w), (el) => el.w(opts.w).justify_center().overflow_hidden())
      .text_size(11.5).cursor_pointer().border_1()
      .border_color(on ? (opts.color ?? t.accent) : t.border).bg(on ? (opts.color ?? t.accent) + "22" : t.chrome)
      .text_color(on ? t.foreground : t.muted).hover((s) => s.text_color(t.foreground).bg(t.raised))
      .when(Boolean(tip), (el) => el.tooltip(tip)).on_click(action).child(label);
    // A field opens its options in a floating popover anchored under it (nothing moves).
    const field = (id, label, value, picker, w) => {
      const open = this.picker === picker;
      const trigger = h_flex().id(`${id}-trigger`).w(w).h(30).px(10).gap(6).items_center().rounded(8).flex_none()
        .border_1().border_color(open ? t.accent : t.border).bg(t.background).cursor_pointer()
        .hover((s) => s.border_color(t.accent))
        .when(Boolean(label), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(label)))
        .child(div().flex_1().min_w(0).text_size(12).font_medium().text_color(value ? t.foreground : t.dim).truncate().child(value || "Choose"))
        .child(div().text_size(9).text_color(t.dim).child(open ? "▲" : "▼"));
      return Popover.new(id).anchor("top_left").trigger(trigger).open(open)
        .on_open_change((o, cx) => { this.picker = o ? picker : this.picker === picker ? null : this.picker; cx.notify(); })
        .when(open, (el) => el.content(pickerContent(picker)));
    };
    const segmented = (id, values, value, set) => h_flex().id(id).gap(2).p(2).rounded(7).bg(t.chrome).border_1().border_color(t.border)
      .children(values.map((v, i) => div().id(`${id}-${i}`).px(8).h(22).rounded(5).flex().items_center().text_size(11).cursor_pointer()
        .bg(v === value ? t.selected : t.chrome).text_color(v === value ? t.foreground : t.dim)
        .on_click((_e, cx) => { set(v); cx.notify(); }).child(String(v))));

    // Status: connected · time · counters, or reconnecting, or the error.
    const status = connected
      ? `Connected ${since(st.connected_at)} · RX ${bytes(st.rx)} · TX ${bytes(st.tx)}`
      : trying ? `Not connected, waiting for ${shortPort(st.settings?.port)}` : st?.error ? st.error : "Disconnected";
    const statusColor = connected ? t.done : trying ? t.blocked : st?.error ? t.ansi1 : t.dim;

    // The floating card each field opens.
    const card = (w) => v_flex().id("picker-card").w(w).mt(4).p(8).gap(5).rounded(10).border_1().border_color(t.border)
      .bg(t.raised).shadow_lg().text_color(t.foreground);
    const pickerContent = (kind) => {
    if (kind === "port") {
      return card(560)
        .child(h_flex().gap(8).items_center()
          .child(div().text_size(11).text_color(t.dim).child(this.ports.length ? "Ports on this computer (refreshes when you plug a device)" : "No serial ports found. Plug a device; the list refreshes by itself."))
          .child(div().flex_1())
          .child(chip("rescan", "Rescan", false, (_e, cx) => this.refreshPorts(cx))))
        .children(this.ports.map((x, i) => h_flex().id(`port-${i}`).h(34).px(10).gap(10).items_center().rounded(7).cursor_pointer()
          .bg(x.device === p.port ? t.selected : t.raised).hover((s) => s.bg(t.selected))
          .on_click((_e, cx) => { this.setPref("port", x.device); this.picker = null; cx.notify(); })
          .child(div().w(190).flex_none().truncate().font_family(mono).text_size(12).text_color(t.foreground).child(shortPort(x.device)))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child([x.description, x.manufacturer].filter(Boolean).join(" · ") || "Serial port"))
          .when(Boolean(x.vid), (el) => el.child(div().text_size(10.5).font_family(mono).text_color(t.dim).child(`${x.vid}:${x.pid}`)))));
    } else if (kind === "baud") {
      return card(520)
        .child(h_flex().gap(4).flex_wrap()
          .children(BAUDS.map((b) => chip(`baud-${b}`, String(b), b === p.baud, (_e, cx) => { this.setPref("baud", b); this.picker = null; cx.notify(); }))))
        .child(h_flex().gap(6).items_center()
          .child(div().text_size(11).text_color(t.dim).child("Other"))
          .child(Input.new(this.baudInput).w(140).h(26).px(8).rounded(6).border_1().border_color(t.border).bg(t.background).text_size(12).text_color(t.foreground)));
    } else if (kind === "advanced") {
      const row = (label, el) => h_flex().gap(8).items_center().child(div().w(70).text_size(11).text_color(t.dim).child(label)).child(el);
      return card(380)
        .child(row("Data bits", segmented("bits", OPTIONS.bytesize, p.bytesize, (v) => this.setPref("bytesize", v))))
        .child(row("Parity", segmented("parity", OPTIONS.parity, p.parity, (v) => this.setPref("parity", v))))
        .child(row("Stop bits", segmented("stop", OPTIONS.stopbits, p.stopbits, (v) => this.setPref("stopbits", v))))
        .child(row("Flow", segmented("flow", OPTIONS.flow, p.flow, (v) => this.setPref("flow", v))))
        .child(div().text_size(10.5).text_color(t.dim).child(active ? "Changes apply on the next Connect." : "Most boards use 8N1 without flow control."));
    }
      return div();
    };

    const toolbar = h_flex().px(12).py(8).gap(8).items_center().flex_none().border_b_1().border_color(t.border)
      .child(field("pick-port", "Port", portInfo ? `${shortPort(p.port)}${portInfo.description ? " · " + portInfo.description : ""}` : shortPort(p.port), "port", 300))
      .child(field("pick-baud", "Baud", String(p.baud), "baud", 130))
      .child(field("pick-advanced", "", `${p.bytesize}${p.parity[0]}${p.stopbits}${p.flow !== "None" ? " · " + p.flow : ""}`, "advanced", 120))
      .child(h_flex().id("connect").w(104).h(30).justify_center().items_center().rounded(8).flex_none().cursor_pointer().text_size(12).font_semibold()
        .bg(active ? t.raised : t.accent).text_color(active ? t.foreground : t.background)
        .hover((s) => s.opacity(0.9))
        .tooltip(active ? "Close the port" : "Open the port")
        .when(this.connecting && !active, (el) => el.opacity(0.6))
        .on_click((_e, cx) => { active ? this.disconnect(cx) : this.connect(cx); })
        .child(this.connecting && !active ? "Connecting…" : trying && !connected ? "Stop waiting" : active ? "Disconnect" : "Connect"))
      .child(div().flex_1().min_w(0))
      .child(h_flex().w(340).flex_none().gap(6).items_center().justify_end()
        .child(div().size(8).rounded(4).flex_none().bg(statusColor))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(connected ? t.foreground : statusColor).tooltip(status).child(status)));

    // Second row: view options, board signals and recording.
    const tools = h_flex().px(12).py(6).gap(6).items_center().flex_none().border_b_1().border_color(t.border)
      .child(div().id("mode-wrap").flex_none().tooltip("Terminal: click the log and type, like Pymakr (keys go to the board as you press them). Lines: type a whole line in the send box")
        .child(segmented("mode", ["Terminal", "Lines"], p.mode === "terminal" ? "Terminal" : "Lines", (v) => {
          this.setPref("mode", v === "Terminal" ? "terminal" : "lines");
          if (v === "Terminal") this.term.focus(); else this.input.focus();
        })))
      .child(div().w(1).h(18).bg(t.border).mx(2))
      .child(chip("t-time", "Time", p.timestamps, (_e, cx) => { this.setPref("timestamps", !p.timestamps); cx.notify(); }, "Show the time each line arrived"))
      .child(chip("t-hex", "Hex", p.hex, (_e, cx) => { this.setPref("hex", !p.hex); cx.notify(); }, "Show the raw bytes"))
      .child(chip("t-pause", this.paused ? "Paused" : "Pause", this.paused, (_e, cx) => this.togglePause(cx), "Freeze the view; data keeps arriving and recording", { color: t.blocked, w: 72 }))
      .child(chip("t-auto", "Autoscroll", p.autoscroll, (_e, cx) => this.toggleAutoscroll(cx), p.autoscroll ? "On: the view follows new lines. Click to keep it still" : "Off: new lines arrive without moving the view. Click to follow them"))
      .child(chip("t-clear", "Clear", false, (_e, cx) => { this.command("clear"); this.lines = []; this.sel = null; this.frozen = this.paused ? [] : null; cx.notify(); }, "Clear the view (not the recording)"))
      .child(h_flex().h(26).w(170).px(8).gap(6).items_center().rounded(7).border_1().border_color(this.filter ? t.accent : t.border).bg(t.background)
        .child(div().text_size(11).text_color(t.dim).child("⌕"))
        .child(Input.new(this.search).flex_1().h_full().text_size(11.5).text_color(t.foreground)))
      .child(div().w(1).h(18).bg(t.border).mx(2))
      .child(chip("t-dtr", "DTR", Boolean(st?.dtr), (_e, cx) => { this.command("signals", { dtr: !st?.dtr, rts: Boolean(st?.rts) }); cx.notify(); }, "Data Terminal Ready. On by default like the Arduino IDE: boards with native USB (Pico, Leonardo, ESP32-S3) only send while it's on"))
      .child(chip("t-rts", "RTS", Boolean(st?.rts), (_e, cx) => { this.command("signals", { dtr: Boolean(st?.dtr), rts: !st?.rts }); cx.notify(); }, "Request To Send. On by default; with DTR off it holds an ESP32 in reset"))
      .child(chip("t-reset", "Reset board", false, (_e, cx) => { this.command("reset"); cx.notify(); }, "Pulse RTS like the ESP32/Arduino auto-reset circuit"))
      .child(div().flex_1())
      .child(chip("t-rec", recording ? `● Recording · ${bytes(st.record_bytes ?? 0)}` : "● Record", recording, (_e, cx) => {
        if (!this.dir || !st?.running) return;
        this.toggleRecord(cx);
      }, recording ? `Saving to ${st.record}\nKeeps going if you close this tab. Click to stop.` : `Off: nothing is saved to disk. Click to save everything received to a log file in ${p.folder}`, { color: t.ansi1, w: 230 }))
      .child(chip("t-folder", "Logs", false, () => exec("sh", ["-c", 'mkdir -p "$1" && open "$1"', "sh", p.folder.replace(/^~/, home())]).catch(() => {}), "Open the log folder"));

    // The log: one row per line, the newest at the bottom.
    // Colours the device sent (ANSI): the theme's palette for a0..a15, true colour as sent.
    const ansiColor = (fg) => !fg ? null : fg[0] === "#" ? fg : t[`ansi${fg.slice(1)}`] ?? null;
    const rowColor = (l) => l.k === "tx" ? t.accent : l.k === "sys" ? t.dim : ERROR_RE.test(l.s) ? t.ansi1 : WARN_RE.test(l.s) ? t.blocked : t.foreground;
    const selLo = this.sel ? Math.min(this.sel.a, this.sel.b) : Infinity, selHi = this.sel ? Math.max(this.sel.a, this.sel.b) : -Infinity;
    // The line still arriving (a prompt, the text being typed): the bridge's "cur". In
    // Terminal mode it is always there, with the cursor; in Lines mode only when it has text.
    const term = p.mode === "terminal";
    const curLine = st?.cur && (term ? connected : st.cur.s) && !this.paused && !this.filter
      ? { ...st.cur, n: (lines[lines.length - 1]?.n ?? 0) + 0.5, k: "rx", cur: true } : null;
    const rows = curLine ? lines.concat([curLine]) : lines;
    const typing = term && this.term.is_focused();
    // A run of text in the device's colours. bg paints a badge (" OK " on green).
    const run = (text, fg, bold, dim, bg, l, grow) => div().flex_none()
      .when(grow, (el) => el.flex_1().min_w(0).truncate())
      .text_color(ansiColor(fg) ?? rowColor(l)).when(Boolean(bg), (el) => el.bg(ansiColor(bg)))
      .when(bold, (el) => el.font_bold()).when(dim, (el) => el.opacity(0.6))
      .child(text);
    // Splits the colour runs at the cursor column: before, the character under it, after.
    const atCursor = (l) => {
      const segs = l.c ?? [[l.s, "", false, false, ""]];
      const before = [], after = [];
      let under = null, pos = 0;
      for (const [text, fg, bold, dim, bg] of segs) {
        const lo = pos, hi = pos + text.length;
        pos = hi;
        if (hi <= l.x) { before.push([text, fg, bold, dim, bg]); continue; }
        if (lo > l.x) { after.push([text, fg, bold, dim, bg]); continue; }
        if (l.x > lo) before.push([text.slice(0, l.x - lo), fg, bold, dim, bg]);
        under = [text[l.x - lo], fg, bold];
        if (l.x + 1 < hi) after.push([text.slice(l.x - lo + 1), fg, bold, dim, bg]);
      }
      if (l.x > pos) before.push([" ".repeat(l.x - pos), "", false, false, ""]);
      return { before, under, after };
    };
    const body = (l) => {
      if (p.hex && l.k !== "sys") return div().flex_1().min_w(0).truncate().text_color(rowColor(l)).child(l.h || "");
      if (l.cur && term) {
        const { before, under, after } = atCursor(l);
        const cursor = div().flex_none().rounded(1)
          .when(typing, (el) => el.bg(t.foreground).text_color(t.background))
          .when(!typing, (el) => el.border_1().border_color(t.dim).text_color(rowColor(l)))
          .child(under?.[0] && under[0] !== " " ? under[0] : "\u00a0");
        return h_flex().flex_1().min_w(0).overflow_hidden()
          .children(before.map(([x, fg, bo, di, bg]) => run(x.replace(/ /g, "\u00a0"), fg, bo, di, bg, l, false)))
          .child(cursor)
          .children(after.map(([x, fg, bo, di, bg], j) => run(x, fg, bo, di, bg, l, j === after.length - 1)));
      }
      if (l.c) return h_flex().flex_1().min_w(0).overflow_hidden()
        .children(l.c.map(([x, fg, bo, di, bg], j) => run(x, fg, bo, di, bg, l, j === l.c.length - 1)));
      return div().flex_1().min_w(0).truncate().text_color(rowColor(l)).child(l.s || " ");
    };
    const log = rows.length || (term && connected)
      ? div().id("serial-log-area").relative().flex_1().min_h(0).cursor_text()
        .when(term, (el) => el.track_focus(this.term).on_key_down((e, cx) => this.termKey(e, cx)))
        .on_scroll_wheel((e, cx) => this.wheel(e, cx))
        .on_mouse_down("left", (e, cx) => { if (term) this.term.focus(); this.selectDown(e, cx); })
        .on_window_mouse_move((e, cx) => this.selectMove(e, cx))
        .on_window_mouse_up("left", () => { this.anchor = null; this.dragY = null; })
        .child(v_virtual_list("serial-log", rows.length, ROW_H, (i) => rows[i].cur ? "cur" : String(rows[i].n), (range) => {
          const out = [];
          for (let i = range.start; i < range.end; i++) {
            const l = rows[i];
            out.push(h_flex().id(l.cur ? "l-cur" : `l-${l.n}`).w_full().px(12).h(ROW_H).gap(10).items_center().font_family(mono).text_size(12)
              .when(l.k === "rx" && !l.cur && ERROR_RE.test(l.s), (el) => el.bg(t.ansi1 + "14"))
              .when(l.n >= selLo && l.n <= selHi, (el) => el.bg(t.selected))
              .when(p.timestamps, (el) => el.child(div().flex_none().w(100).text_color(t.dim).child(l.cur && !l.s ? "" : stamp(l.t))))
              .child(div().flex_none().w(12).text_color(l.k === "tx" ? t.accent : t.dim).child(l.k === "tx" ? "→" : l.k === "sys" ? "•" : ""))
              .child(body(l)));
          }
          return out;
        }).track_scroll(this.scroll).size_full())
        .child(Scrollbar.vertical("serial-log").absolute().inset_0())
      : null;

    const empty = v_flex().flex_1().min_h(0).items_center().justify_center().gap(6).text_color(t.dim)
      .child(div().text_size(13).text_color(t.muted).child(!this.pyserial ? "pyserial is missing" : trying ? `${shortPort(st?.settings?.port)} isn't connected` : connected ? "Waiting for data…" : this.ports.length ? "Choose a port and Connect" : "Plug in a board"))
      .child(div().text_size(11.5).child(!this.pyserial ? `Install it: ${PY} -m pip install --user pyserial` : trying ? "Plug the board back in and it reconnects by itself. Disconnect to stop waiting." : connected ? "Lines appear here as the device sends them." : "Ports refresh by themselves. Most boards use 115200 baud."));

    const canSend = connected && this.draft.trim().length > 0;
    const sendBar = h_flex().px(12).py(8).gap(8).items_center().flex_none().border_t_1().border_color(t.border)
      .child(h_flex().flex_1().h(32).px(10).items_center().rounded(8).border_1().border_color(connected ? t.accent : t.border).bg(t.background)
        .child(Input.new(this.input).flex_1().h_full().font_family(mono).text_size(12.5).text_color(t.foreground)))
      .child(chip("ctrl-c", "Ctrl+C", false, (_e, cx) => this.sendCtrl("c", cx), CTRL_KEYS.c))
      .child(chip("ctrl-d", "Ctrl+D", false, (_e, cx) => this.sendCtrl("d", cx), CTRL_KEYS.d))
      .child(div().id("ending-wrap").flex_none().tooltip("Added after each line you send. Most boards (MicroPython, Arduino) expect LF").child(segmented("ending", ENDINGS, p.ending, (v) => this.setPref("ending", v))))
      .child(chip("send-hex", "Hex", p.sendHex, (_e, cx) => { this.setPref("sendHex", !p.sendHex); cx.notify(); }, "Send hex bytes, e.g. 01 03 00 00 00 0A"))
      .child(h_flex().id("send").h(32).px(14).items_center().rounded(8).text_size(12).font_semibold()
        .bg(canSend ? t.accent : t.raised).text_color(canSend ? t.background : t.dim)
        .when(canSend, (el) => el.cursor_pointer().on_click((_e, cx) => this.send(cx)))
        .tooltip(!connected ? "Connect first" : canSend ? "Send (Enter)" : "Type something to send")
        .child("Send"));

    // Terminal mode: no send box; this strip says where the keys go and offers the keys
    // a person reaches for in a MicroPython REPL.
    const termBar = h_flex().px(12).h(40).gap(8).items_center().flex_none().border_t_1().border_color(t.border)
      .child(div().size(8).rounded(4).flex_none().bg(typing && connected ? t.done : t.dim))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(typing && connected ? t.foreground : t.muted)
        .child(!connected ? "Connect to type to the board" : typing ? "Typing to the board · ⌘V pastes (several lines use paste mode) · Tab completes in MicroPython" : "Click the terminal to type to the board"))
      .child(chip("ctrl-c", "Ctrl+C", false, (_e, cx) => { this.sendCtrl("c", cx); this.term.focus(); }, CTRL_KEYS.c))
      .child(chip("ctrl-d", "Ctrl+D", false, (_e, cx) => { this.sendCtrl("d", cx); this.term.focus(); }, CTRL_KEYS.d))
      .child(chip("ctrl-e", "Paste mode", false, (_e, cx) => { this.sendCtrl("e", cx); this.term.focus(); }, CTRL_KEYS.e));

    // Status bar: a fixed strip under the log for the view state, the selection and notices.
    // It's always there at the same height, so nothing covers the log or moves it.
    const link = (id, label, color, action, tip) => div().id(id).flex_none().text_color(color).cursor_pointer()
      .hover((s) => s.underline()).when(Boolean(tip), (el) => el.tooltip(tip)).on_click(action).child(label);
    const sep = () => div().w(1).h(14).flex_none().bg(t.border);
    const plural = (k, word) => `${k} ${word}${k === 1 ? "" : "s"}`;
    const waiting = this.lines.length && this.frozen ? Math.max(0, (this.lines[this.lines.length - 1]?.n ?? 0) - (this.frozen[this.frozen.length - 1]?.n ?? 0)) : 0;
    const viewState = this.paused
      ? [div().flex_none().text_color(t.blocked).child(`Paused · ${waiting ? plural(waiting, "new line") : "nothing new yet"} · still recording`),
        link("resume", "Resume", t.accent, (_e, cx) => this.togglePause(cx))]
      : !p.autoscroll
        ? [div().flex_none().text_color(t.blocked).child("Autoscroll off"),
          link("latest", "↓ Latest", t.accent, (_e, cx) => { this.scroll.scroll_to_bottom(); cx.notify(); }, "Go to the last line (autoscroll stays off)")]
      : !this.follow && lines.length
        ? [div().flex_none().text_color(t.blocked).child("Scrolled up"),
          link("latest", "↓ Latest", t.accent, (_e, cx) => this.jumpToLatest(cx), "Follow new lines again")]
        : connected ? [div().flex_none().text_color(t.done).child("● Live")]
          : trying ? [div().flex_none().text_color(t.blocked).child("○ Board not connected, waiting for it")]
            : [div().flex_none().text_color(t.dim).child("○ Idle")];
    const picked = this.sel ? this.selectedLines().length : 0;
    const selection = picked
      ? [sep(), div().flex_none().text_color(this.copied ? t.done : t.foreground).child(this.copied ? `Copied ${plural(picked, "line")}` : `${plural(picked, "line")} selected`),
        link("sel-copy", "Copy", t.accent, (_e, cx) => this.copySelection(cx), "Copy to the clipboard (⌘C)"),
        link("sel-clear", "✕", t.dim, (_e, cx) => { this.clearSelection(cx); this.input.focus(); }, "Clear the selection (Esc)")]
      : [];
    const n = this.notice;
    const message = (text, color) => div().min_w(0).truncate().text_color(color).tooltip(text).child(text);
    const notices = this.orphans.length && !this.session
      ? [message(`${this.orphans.length === 1 ? "A session is" : `${this.orphans.length} sessions are`} running without a tab: ${this.orphans.map((o) => `${shortPort(o.state.settings?.port)}${o.state.record ? " (recording)" : ""}`).join(", ")}`, t.blocked),
        ...this.orphans.map((o) => link(`attach-${o.id}`, `Open ${shortPort(o.state.settings?.port)}`, t.accent, (_e, cx) => this.attach(o.id, cx)))]
      : n
        ? [message(n.text, n.error ? t.ansi1 : t.done),
          ...(n.path ? [link("notice-show", "Show in Finder", t.accent, () => exec("open", ["-R", n.path]).catch(() => {}))] : []),
          ...(n.offerDelete ? [link("notice-delete", "Delete", t.ansi1, (_e, cx) => {
            exec("rm", ["-f", n.path]).catch(() => {});
            this.notice = { text: "Recording deleted" }; cx.notify();
          }, "Delete this recording to free space")] : []),
          link("notice-close", "✕", t.dim, (_e, cx) => { this.notice = null; cx.notify(); }, "Dismiss")]
        : connected && p.ending === "None"
          ? [message("No line ending: most boards wait for Enter, choose LF to send it", t.blocked)]
          : [];
    const statusBar = h_flex().id("status-bar").h(30).flex_none().px(12).gap(10).items_center()
      .border_t_1().border_color(t.border).bg(t.chrome).text_size(11.5)
      .children(viewState).children(selection)
      .child(div().flex_1().min_w(8))
      .child(h_flex().min_w(0).flex_shrink(1).gap(10).items_center().justify_end().children(notices));

    return v_flex().id("serial").track_focus(this.handle).key_context("Serial")
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(12.5)
      .child(toolbar)
      .child(tools)
      .child(div().relative().flex_1().min_h(0).flex().flex_col().child(log ?? empty))
      .child(statusBar)
      .child(p.mode === "terminal" ? termBar : sendBar);
  }
}

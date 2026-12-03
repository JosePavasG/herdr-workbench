// Workbench usage: plan limits for Claude, Codex and Antigravity in the sidebar.
// Collapsed it is one line with each provider's tightest limit; expanded it lists
// every window (5-hour, weekly, per model) with what is left and when it resets.
// Data comes from usage.py next to this file (run with exec, about 3 s).

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, appHome, run, theme, window, checking, nextCommand, layout, settings } from "herdr";

const BLOCK_ID = "usage";
// Antigravity rows are "agy" or, one per account in workbench.json, "agy-<account>".
const ICONS = { claude: "icons/claude.svg", codex: "icons/codex.svg", agy: "icons/antigravity.svg" };
const HEADER_H = 34;
const PROVIDER_H = 24;
const LIMIT_H = 32;
const NOTE_H = 20;
// Space above every provider but the first, so each one reads as its own group.
const PROVIDER_GAP = 6;
// Limit rows and notes start under the provider's name: head padding + icon + gap.
const INDENT = 4 + 14 + 8;
const PAD_B = 8;
const FIT_SLACK = 4;
// Expanded, the panel grows with its rows up to this; past it the rows scroll,
// so Agents and the footer always keep their room. No scrollbar: the wheel scrolls.
const MAX_PX = 320;
// Room the rest of the sidebar keeps when space is short: the agents block's
// minimum plus the dividers and a margin. Fixed blocks are read from layout().
const AGENTS_MIN_PX = 90;
const SPARE_PX = 16;

// GPUI's window (the `window` import from "herdr" is Herdr's facts instead).
// Layout px are at zoom 1 and Herdr scales them by its zoom, so the drawable
// height is converted to layout px the same way.
const viewportHeight = () => {
  try {
    const height = globalThis.window?.viewport_size?.()?.height;
    return height ? height / (settings()?.zoom || 1) : null;
  } catch { return null; }
};

// Usage's ceiling: what the sidebar column has left after its other blocks.
function roomLeft(height) {
  const sidebar = findNode(layout(), "sidebar");
  if (!height || !sidebar) return MAX_PX;
  let fixed = AGENTS_MIN_PX + SPARE_PX;
  const walk = (node) => {
    for (const child of node?.children ?? []) {
      if (child.id === BLOCK_ID || child.id === "agents") continue;
      if (child.type === "block") fixed += child.size?.px ?? child.min ?? 0;
      else walk(child);
      fixed += child.hidden ? 0 : 3; // dividers
    }
  };
  walk(sidebar);
  return Math.max(HEADER_H, Math.min(MAX_PX, Math.floor(height - fixed)));
}
const REFRESH_ACTIVE_MS = 3 * 60 * 1000;
const REFRESH_IDLE_MS = 10 * 60 * 1000;

const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
  },
};

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar folds to a 44/76 px rail; the panel then shows one number.
const narrow = () => (findNode(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// A missing interpreter (as opposed to a helper that ran and failed) means
// "try the next name". 9009 is cmd's "not recognized"; the Store stub says so.
const MISSING = /not found|not recognized|cannot find|no such file|microsoft store|no python|9009/i;

function tightest(p) {
  return p.limits?.length ? p.limits.reduce((a, b) => (b.remaining < a.remaining ? b : a)) : null;
}

// The color moves with what is left: green while there is plenty, through yellow, to
// red (ansi1; the theme's "blocked" is sand) near the end. Stops are percent left;
// between two stops the color is blended.
const COLOR_STOPS = [[100, "ansi2"], [60, "ansi2"], [35, "ansi3"], [10, "ansi1"], [0, "ansi1"]];

function rgb(hex) {
  const h = String(hex ?? "").replace("#", "");
  if (!/^[0-9a-f]{6}/i.test(h)) return null;
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

function levelColor(t, remaining) {
  const r = Math.max(0, Math.min(100, remaining));
  for (let i = 0; i < COLOR_STOPS.length - 1; i++) {
    const [hi, from] = COLOR_STOPS[i];
    const [lo, to] = COLOR_STOPS[i + 1];
    if (r < lo) continue;
    const a = rgb(t[from]), b = rgb(t[to]);
    // A theme color that isn't plain hex: fall back to the nearer stop.
    if (!a || !b) return t[r - lo >= (hi - lo) / 2 ? from : to];
    const k = hi === lo ? 0 : (hi - r) / (hi - lo);
    return "#" + a.map((c, j) => Math.round(c + (b[j] - c) * k).toString(16).padStart(2, "0")).join("");
  }
  return t.ansi1;
}

function pct(remaining) {
  return `${Math.round(remaining)}%`;
}

// "2h 40m" inside a day, else the helper's local label ("Sun 02:59").
// Time left until the window resets, always relative ("3h 20m", "2d 5h"), so it
// can't be read as a clock time; the row's tooltip has the local day and time.
function resetText(l, now) {
  if (!l.resets_at) return "";
  const s = l.resets_at - now / 1000;
  if (s <= 0) return "now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

// Folded or collapsed, a provider shows its short window and its week, as
// "51 · 21%", each colored by what is left; one limit shows alone.
function limitNumbers(t, p) {
  const l = tightest(p);
  const shown = p.limits?.length > 1 ? p.limits.slice(0, 2) : l ? [l] : [];
  return shown.flatMap((x, i) => [
    ...(i ? [div().text_color(t.dim).child("·")] : []),
    div().text_color(levelColor(t, x.remaining)).child(i === shown.length - 1 ? pct(x.remaining) : String(Math.round(x.remaining))),
  ]);
}

function ago(ms) {
  const m = Math.floor(ms / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
}

export default class Usage extends View {
  init(_props, cx) {
    this.open = store.get("usage.open", false);
    this.folded = new Set(store.get("usage.folded", []));
    this.data = store.get("usage.data", null);
    this.loading = false;
    this.error = null;
    if (checking()) return;
    cx.timer.after(500, () => this.fit());
    this.refresh(cx);
    // Keys: bind "<key>": "workbench-usage.toggle" or "workbench-usage.refresh" in keys.json.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "toggle") this.toggle(cx);
        else if (c === "refresh") this.refresh(cx);
      }
    });
    cx.timer.every(60000, (cx) => this.tick(cx));
  }

  tick(cx) {
    if (narrow() !== this.wasNarrow) { this.wasNarrow = narrow(); this.fit(); }
    const age = Date.now() - (this.data?.fetched_at ?? 0) * 1000;
    const every = window().active ? REFRESH_ACTIVE_MS : REFRESH_IDLE_MS;
    if (age >= every) this.refresh(cx);
    else if (this.open) cx.notify(); // countdowns move once a minute
  }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await this.runHelper();
        this.data = JSON.parse(r.stdout);
        this.error = null;
        store.set("usage.data", this.data);
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.loading = false;
      this.fit();
      cx.notify();
    });
  }

  // Python 3 by its usual name per platform. On Windows `python3` is often the
  // Microsoft Store stub, so try `python`, then the `py -3` launcher, and keep
  // whichever answered.
  async runHelper() {
    const script = `${appHome()}/mods/workbench-usage/usage.py`;
    const candidates = window()?.platform === "windows"
      ? [["python", ["-X", "utf8"]], ["py", ["-3", "-X", "utf8"]]]
      : [["python3", []], ["python", []]];
    const order = this.python ? [this.python, ...candidates.filter((c) => c[0] !== this.python[0])] : candidates;
    let failure = "Python 3 not found";
    for (const [cmd, pre] of order) {
      let r;
      try {
        r = await exec(cmd, [...pre, "-I", script], { timeout: 60000 });
      } catch (e) {
        const message = String(e?.message ?? e);
        // A timeout means the interpreter ran: don't start a second collection.
        if (!MISSING.test(message)) throw new Error(message.slice(0, 200));
        failure = `${cmd}: ${message}`.slice(0, 200);
        continue;
      }
      if (r.code === 0 && r.stdout.trim().startsWith("{")) {
        this.python = [cmd, pre];
        return r;
      }
      const message = (r.stderr || r.stdout || `${cmd} exited ${r.code}`).trim().slice(0, 200);
      if (r.code !== 9009 && !MISSING.test(message)) throw new Error(message);
      failure = message;
    }
    throw new Error(failure);
  }

  toggle(cx) {
    this.open = !this.open;
    store.set("usage.open", this.open);
    this.fit();
    cx.notify();
  }

  fold(id, cx) {
    this.folded.has(id) ? this.folded.delete(id) : this.folded.add(id);
    store.set("usage.folded", [...this.folded]);
    this.fit();
    cx.notify();
  }

  // The block's height follows the content. Called after clicks and refreshes:
  // a resize asked for from render() or init() is dropped by the app.
  fit() {
    if (checking()) return;
    let px = HEADER_H;
    if (this.open && !narrow()) {
      const providers = this.data?.providers ?? [];
      px += PAD_B + (providers.length ? 0 : LIMIT_H);
      providers.forEach((p, i) => {
        px += PROVIDER_H + (i ? PROVIDER_GAP : 0);
        if (!this.folded.has(p.id)) px += p.limits.length * LIMIT_H + p.notes.length * NOTE_H;
      });
      if (this.error) px += NOTE_H;
    }
    this.wasNarrow = narrow();
    // A few px of slack so rounding at non-1 zoom can't leave content a hair taller
    // than the block. Only a block cut short by the room left can scroll.
    const room = roomLeft(this.viewport);
    this.fits = px + FIT_SLACK <= room;
    run("layout.resize", { id: BLOCK_ID, px: Math.min(px + FIT_SLACK, room) });
  }

  icon(id, size) {
    return image(ICONS[id] ?? (id.startsWith("agy-") ? ICONS.agy : "icons/agent.svg")).size(size).flex_none();
  }

  // Collapsed: each provider's icon and what is left. With a short window and a
  // weekly one (Claude), both show, "72 · 24%", each in its own color, so the
  // session isn't hidden behind the week; others show their tightest limit.
  chips(t) {
    const providers = this.data?.providers ?? [];
    if (!providers.length) return [div().text_size(11).text_color(t.dim).child(this.loading ? "Checking…" : "—")];
    return providers.map((p) => {
      const l = tightest(p);
      const shown = p.limits?.length > 1 ? p.limits.slice(0, 2) : l ? [l] : [];
      const tip = shown.length ? `${p.name}: ` + shown.map((x) => `${pct(x.remaining)} left of ${x.label}`).join(", ") : `${p.name}: ${p.error ?? "no data"}`;
      return h_flex().id(`chip-${p.id}`).flex_none().gap(4).items_center()
        .tooltip(tip)
        .child(this.icon(p.id, 12))
        .child(h_flex().gap(3).items_center().text_size(11.5).font_medium()
          .when(!shown.length, (el) => el.text_color(t.dim).child("!"))
          .children(limitNumbers(t, p)));
    });
  }

  // Rail (sidebar folded): the tightest limit across providers, detail in the tooltip.
  rail(t) {
    const all = (this.data?.providers ?? []).map((p) => [p, tightest(p)]).filter(([, l]) => l);
    const [p, l] = all.reduce((a, b) => (!a || b[1].remaining < a[1].remaining ? b : a), null) ?? [];
    return h_flex().id("usage-rail").h(HEADER_H).flex_none().justify_center().items_center()
      .tooltip(l ? `Usage: ${p.name} ${pct(l.remaining)} left of ${l.label}` : "Usage")
      .text_size(10.5).font_medium().text_color(l ? levelColor(t, l.remaining) : t.dim)
      .child(l ? pct(l.remaining) : "—");
  }

  header(t) {
    const now = Date.now();
    const updated = this.data ? ago(now - this.data.fetched_at * 1000) : "";
    return h_flex().id("usage-header").h(HEADER_H).flex_none().px(16).gap(8).items_center()
      .text_size(11.5).font_medium().text_color(t.dim).cursor_pointer()
      .tooltip(this.open ? "Collapse usage" : "Expand usage")
      .hover((el) => el.text_color(t.foreground))
      .on_click((_e, cx) => this.toggle(cx))
      .child(svg(`mods/workspace-chrome/chevron-${this.open ? "down" : "right"}.svg`).size(11).flex_none())
      .child(div().flex_none().child("Usage"))
      .child(div().flex_1())
      .when(!this.open, (el) => el.child(h_flex().flex_none().gap(10).items_center().children(this.chips(t))))
      .when(this.open, (el) => el
        .child(div().flex_none().text_size(10.5).child(this.loading ? "Updating…" : updated))
        .child(h_flex().id("usage-refresh").size(22).flex_none().items_center().justify_center().rounded(5)
          .tooltip("Refresh now")
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); this.refresh(cx); })
          .child(svg("mods/workbench-usage/refresh.svg").size(12).when(this.loading, (s) => s.spin(900)))));
  }

  // Label and percent on one line, the reset time beside the label, a bar below.
  limitRow(p, l, t, now) {
    const color = levelColor(t, l.remaining);
    const reset = resetText(l, now);
    return v_flex().id(`limit-${p.id}-${l.label}`).h(LIMIT_H).flex_none().pl(INDENT).pr(4).justify_center().gap(5)
      .tooltip(`${l.label}: ${pct(l.remaining)} left${l.resets_label ? ` · resets ${l.resets_label}` : ""}`)
      .child(h_flex().gap(6).items_center().text_size(11.5)
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(l.label))
        .when(Boolean(reset), (el) => el.child(h_flex().flex_none().gap(3).items_center().text_size(10.5).text_color(t.dim)
          .child(svg("mods/workspace-chrome/clock.svg").size(10).flex_none())
          .child(reset)))
        .child(div().w(32).flex_none().text_right().font_medium().text_color(color).child(pct(l.remaining))))
      .child(div().h(4).w_full().rounded(2).bg(t.raised)
        .child(div().h_full().rounded(2).bg(color).w(`${Math.max(2, l.remaining)}%`)));
  }

  provider(p, t, now, first) {
    const folded = this.folded.has(p.id);
    const l = tightest(p);
    const head = h_flex().id(`provider-${p.id}`).h(PROVIDER_H).flex_none().gap(8).items_center().rounded(6).px(4).cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .tooltip(folded ? `Show ${p.name} limits` : `Hide ${p.name} limits`)
      .on_click((_e, cx) => this.fold(p.id, cx))
      .child(this.icon(p.id, 14))
      .child(div().flex_none().text_size(12.5).text_color(t.foreground).child(p.name))
      .when(Boolean(p.plan), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(p.plan)))
      .when(!p.plan, (el) => el.child(div().flex_1()))
      .when(Boolean(p.error), (el) => el.child(div().flex_none().max_w(130).truncate().text_size(10.5).text_color(t.blocked).child(p.error)))
      .when(folded && Boolean(l), (el) => el.child(h_flex().flex_none().gap(3).items_center().text_size(11.5).font_medium().children(limitNumbers(t, p))))
      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(10).flex_none().text_color(t.dim));
    return v_flex().flex_none().when(!first, (el) => el.mt(PROVIDER_GAP))
      .child(head)
      .when(!folded, (el) => el
        .children(p.limits.map((x) => this.limitRow(p, x, t, now)))
        .children(p.notes.map((n, i) => h_flex().id(`note-${p.id}-${i}`).h(NOTE_H).flex_none().items_center().pl(INDENT).pr(4).text_size(10.5).text_color(t.dim)
          .tooltip(n).child(div().min_w(0).truncate().child(n)))));
  }

  render(cx) {
    const t = theme();
    // Measuring is legal here, resizing is not: refit from a timer whenever the
    // room left changes (window size, zoom, or a dragged Spaces divider).
    this.viewport = viewportHeight();
    const room = roomLeft(this.viewport);
    const own = findNode(layout(), BLOCK_ID)?.size?.px ?? 0;
    if (room !== this.room || own > room + 1) {
      this.room = room;
      if (!checking()) cx.timer.after(0, () => this.fit());
    }
    const now = Date.now();
    const providers = this.data?.providers ?? [];
    if (narrow()) return v_flex().size_full().bg(t.chrome).child(this.rail(t));
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(this.header(t))
      .when(this.open, (el) => el.child(v_flex().id("usage-list").flex_1().min_h(0).px(12).pb(PAD_B)
        .when(this.fits === false, (s) => s.overflow_y_scroll()).when(this.fits !== false, (s) => s.overflow_hidden())
        .when(!providers.length, (el) => el.child(div().h(LIMIT_H).px(4).text_size(11.5).text_color(t.dim)
          .child(this.loading ? "Checking usage…" : "No usage yet")))
        .children(providers.map((p, i) => this.provider(p, t, now, i === 0)))
        .when(Boolean(this.error), (el) => el.child(div().h(NOTE_H).px(4).truncate().text_size(10.5).text_color(t.blocked)
          .tooltip(this.error).child(`Couldn't update: ${this.error}`)))));
  }
}

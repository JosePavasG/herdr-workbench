// Drawings: what each Claude chat using the technical-drawings skill is doing, live
// (the skill: github.com/JosePavasG/technical-drawings). activity.py lists the running
// chats that used the skill, with their latest steps and the run each works on; chats
// that never used it don't appear. The run's progress.json (kept by the skill beside
// its PDFs) gives the stage, the rendered sheets and the review notes.
// The panel follows the chat you're looking at when it uses the skill, else the one
// that acted last; with several, a row of chips switches between them.
// Switching to a chat that doesn't use the skill hides the panel; coming back reopens it.
// Keys: Left/Right change sheet, Enter opens it in the default viewer.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, run, hc, theme, layout, readTextFile, exec, appHome, checking } from "herdr";

const POLL_MS = 1000;
// Herdr shows images only from its own folder: previews are copied here.
const CACHE = "data/workbench-drawings";
// After a click on a sheet, new renders don't move the selection for this long.
const MANUAL_MS = 20000;
// A run quiet for this long is shown as the last run, not as current.
const STALE_S = 600;
const A3 = 420 / 297;
const STAGES = {
  draft: ["Drafting", "working"],
  refine: ["Refining", "working"],
  review: ["Reviewing", "blocked"],
  done: ["Done", "done"],
  error: ["Error", "ansi1"],
};

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

function ago(seconds) {
  const s = Math.max(0, Math.round(Date.now() / 1000 - seconds));
  return s < 5 ? "now" : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
}

const base = (path) => path.split(/[\\/]/).pop();
// The work folder's name: the parent of an output folder such as drawings/ or draft/.
const workName = (dir) => {
  const parts = dir.split(/[\\/]/).filter(Boolean);
  return /^(drawings|draft|out|output|pdf)$/i.test(parts[parts.length - 1] ?? "") ? parts[parts.length - 2] ?? "" : parts.pop() ?? "";
};
// A terminal title without Claude's status glyph, to match a chat's name.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

// From Claude's screen: its status line ("✻ Cogitating… (2m 10s)") and its last
// message or tool call, above the prompt box.
function parseScreen(text) {
  const lines = (text ?? "").split("\n");
  let prompt = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^\s*❯/.test(lines[i])) { prompt = i; break; }
  if (prompt < 1) return null;
  let top = prompt - 1;
  while (top > 0 && !/^\s*─/.test(lines[top])) top--;
  const area = lines.slice(0, top > 0 ? top : prompt);
  let status = null, statusAt = area.length;
  for (let i = area.length - 1; i >= Math.max(0, area.length - 8); i--) {
    const m = area[i].match(/^\s*([✻✳✢✶✽✺·∗*])\s+(\S.*)$/u);
    if (m && (/…/.test(m[2]) || /\d+[smh]\b/.test(m[2]))) { status = m[2].trim(); statusAt = i; break; }
  }
  let message = null;
  for (let i = statusAt - 1; i >= Math.max(0, statusAt - 80); i--) {
    if (!/^\s*[⏺●•]\s/u.test(area[i])) continue;
    const parts = [area[i].replace(/^\s*[⏺●•]\s+/u, "")];
    for (let j = i + 1; j < statusAt && /^\s{2,}\S/.test(area[j]) && !/^\s*⎿/.test(area[j]); j++) parts.push(area[j].trim());
    message = parts.join(" ").replace(/\s+/g, " ").slice(0, 420);
    break;
  }
  return status || message ? { status, message } : null;
}

export default class Drawings extends View {
  init(_props, cx) {
    this.sessions = [];
    this.session = null; // the chat shown
    this.chosen = null; // a chat picked with the chips (its name)
    this.data = null; // its run's progress.json
    this.folder = null; // that run's folder
    this.lang = null;
    this.page = 1;
    this.picked = 0; // when a sheet was last chosen by hand
    this.cached = {}; // "<lang>-<page>" -> { mtime, src, path (relative to app home) }
    this.lastMtime = 0;
    this.handle = cx.focus_handle();
    if (checking()) return;
    // Start from an empty cache: copies from earlier sessions are never shown again.
    const dir = `${appHome()}/${CACHE}`;
    exec("sh", ["-c", 'rm -rf "$1" && mkdir -p "$1"', "sh", dir]).catch(() => {}).finally(() => { this.ready = true; });
    cx.timer.every(POLL_MS, (cx) => this.poll(cx));
  }

  // The chat to show: one picked with the chips, else the focused agent's chat, and
  // nothing when that chat doesn't use the skill. With no agent focused (a shell), the
  // chat that acted last.
  choose() {
    const list = this.sessions;
    const picked = list.find((s) => s.name === this.chosen);
    if (picked) return picked;
    const f = agents().find((a) => a.focused);
    if (!f) return list[0] ?? null;
    const names = [clean(f.title), clean(f.tab_name), clean(f.pane_name)];
    return list.find((s) => names.includes(s.name)) ?? null;
  }

  // On a change of chat: a chat that doesn't use the skill hides the panel when it
  // shows Drawings, and coming back to one that does reopens it (only if hidden here).
  followFocus() {
    const f = agents().find((a) => a.focused);
    const key = f?.address ?? null;
    if (key === this.focusKey) return;
    this.focusKey = key;
    this.chosen = null;
    if (!f) return;
    const names = [clean(f.title), clean(f.tab_name), clean(f.pane_name)];
    const uses = this.sessions.some((s) => names.includes(s.name));
    const panel = find(layout(), "panel");
    const shown = panel && !panel.hidden && find(layout(), "panel-body")?.active === "drawings";
    if (!uses && shown) {
      this.autoHidden = true;
      run("layout.hide", { id: "panel" });
    } else if (uses && !shown && this.autoHidden && panel?.hidden) {
      this.autoHidden = false;
      run("layout.select", { stack: "panel-body", child: "drawings" });
      run("layout.show", { id: "panel" });
    } else if (shown) {
      this.autoHidden = false;
    }
  }

  poll(cx) {
    if (!this.ready) return;
    // A poll left hanging (a reload can strand its tasks) must not stop the panel for good.
    if (this.busy && Date.now() - this.busy < 30000) return;
    this.busy = Date.now();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("/usr/bin/python3", [`${appHome()}/mods/workbench-drawings/activity.py`]);
        if (r.code === 0) {
          this.sessions = JSON.parse(r.stdout || "{}").sessions ?? [];
          this.followFocus();
        }
        this.session = this.choose();
        // Live: the chat's own screen, read through herdr-core.
        const agent = this.session && agents().find((a) => !a.address.includes("/") && [clean(a.title), clean(a.tab_name), clean(a.pane_name)].includes(this.session.name));
        this.screen = null;
        if (agent) { try { const r = await hc(["read", agent.address]); if (r.code === 0) this.screen = parseScreen(r.stdout); } catch {} }
        const folder = this.session?.run ?? null;
        let data = null;
        if (folder) { try { data = JSON.parse(await readTextFile(`${folder}/progress.json`) ?? "null"); } catch {} }
        // No run reporting (a script on older code): the previews the chat rendered last.
        const previews = this.session?.previews;
        if (data?.updated) await this.take(folder, data);
        else if (previews?.sheets?.length) await this.take(previews.dir, previews);
        else { this.data = null; this.folder = folder; }
      } catch {}
      this.busy = 0;
      cx.notify();
    });
  }

  async take(folder, data) {
    if (folder !== this.folder) { this.lastMtime = 0; this.picked = 0; }
    this.folder = folder;
    this.data = data;
    const sheets = data.sheets ?? [];
    const langs = [...new Set(sheets.map((s) => s.lang))];
    if (!langs.includes(this.lang)) this.lang = langs[0] ?? null;
    // Copy new or re-rendered previews; follow the newest unless a sheet was just picked.
    let newest = null;
    for (const s of sheets) {
      const key = `${s.lang}-${s.page}`;
      if (this.cached[key]?.mtime === s.mtime && this.cached[key]?.src === s.png) continue;
      const rel = `${CACHE}/${data.run}-${key}-${Math.round(s.mtime * 1000)}.png`;
      try {
        const r = await exec("cp", [s.png, `${appHome()}/${rel}`]);
        if (r.code !== 0) continue;
        const old = this.cached[key]?.path;
        if (old && old !== rel) exec("rm", ["-f", `${appHome()}/${old}`]).catch(() => {});
        this.cached[key] = { mtime: s.mtime, src: s.png, path: rel };
        if (!newest || s.mtime > newest.mtime) newest = s;
      } catch {}
    }
    if (newest && newest.mtime > this.lastMtime) {
      this.lastMtime = newest.mtime;
      if (Date.now() - this.picked > MANUAL_MS) { this.lang = newest.lang; this.page = newest.page; }
    }
    if (!this.pageList().includes(this.page)) this.page = this.pageList()[0] ?? 1;
  }

  pageList() {
    return (this.data?.sheets ?? []).filter((s) => s.lang === this.lang).map((s) => s.page).sort((a, b) => a - b);
  }

  sheet(page = this.page) {
    return (this.data?.sheets ?? []).find((s) => s.lang === this.lang && s.page === page);
  }

  pick(page, cx) {
    this.page = page;
    this.picked = Date.now();
    cx.notify();
  }

  key(e, cx) {
    const pages = this.pageList();
    const i = pages.indexOf(this.page);
    if (e.key === "right" && i < pages.length - 1) this.pick(pages[i + 1], cx);
    else if (e.key === "left" && i > 0) this.pick(pages[i - 1], cx);
    else if (e.key === "enter" && this.sheet()) exec("open", [this.sheet().png]).catch(() => {});
    else return;
    cx.stop_propagation();
  }

  render() {
    const t = theme();
    const d = this.data;
    const s = this.session;
    const width = Math.max(200, (find(layout(), "panel")?.size?.px ?? 368) - 24);
    const shell = v_flex().id("drawings").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .on_mouse_down("left", () => this.handle.focus())
      .size_full().min_h(0).bg(t.chrome).text_size(12.5).text_color(t.foreground);
    const header = (extra) => h_flex().h(34).px(12).gap(8).flex_none().items_center()
      .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Drawings"))
      .child(div().flex_1())
      .children(extra);

    const chips = () => h_flex().id("drawings-chats").px(12).pb(6).gap(4).flex_none().overflow_x_scroll()
      .children(this.sessions.map((x, i) => {
        const on = x.name === s?.name;
        return h_flex().id(`chat-${i}`).h(22).px(8).gap(5).items_center().rounded(6).flex_none().cursor_pointer()
          .bg(on ? t.selected : t.chrome).text_size(11).text_color(on ? t.foreground : t.dim)
          .tooltip(on && this.chosen ? "Click to follow the focused chat again" : x.name)
          .on_click((_e, cx) => { this.chosen = on && this.chosen ? null : x.name; this.session = this.choose(); cx.notify(); })
          .child(div().size(6).rounded(3).bg(x.status === "busy" ? t.working : t.dim))
          .child(div().max_w(150).truncate().child(x.name));
      }));

    if (!s && this.sessions.length) {
      return shell.child(header([])).child(v_flex().px(12).py(8).gap(6).text_color(t.muted)
        .child(div().child("This chat isn't using the drawings skill."))
        .child(div().text_size(11.5).text_color(t.dim).child("Chats making drawings:")))
        .child(chips());
    }
    if (!s) {
      return shell.child(header([])).child(v_flex().px(12).py(8).gap(6).text_color(t.muted)
        .child(div().child("No chat is using the drawings skill."))
        .child(div().text_size(11.5).text_color(t.dim).child("Start the technical-drawings skill in a Claude chat; this panel shows what it does, the sheets as they render and its review notes.")));
    }

    const working = s.status === "busy";
    const stale = d && Date.now() / 1000 - d.updated > STALE_S;
    const [stageLabel, stageColor] = stale ? ["Last run", "dim"] : STAGES[d?.stage] ?? [d?.stage || "Sheets", "dim"];
    const color = t[stageColor] ?? t.dim;
    const pages = this.pageList();
    const langs = [...new Set((d?.sheets ?? []).map((x) => x.lang))];
    const current = this.sheet();
    const cached = current && this.cached[`${current.lang}-${current.page}`];
    const notes = (d?.review ?? []).filter((r) => r.lang === this.lang && r.page === this.page);
    const reviewOf = (page) => {
      const list = (d?.review ?? []).filter((r) => r.lang === this.lang && r.page === page);
      return list.length ? list[list.length - 1].status : null;
    };
    const badge = (status) => status === "issue" ? div().size(14).rounded(7).bg(t.ansi1).text_color(t.background).text_size(10).font_bold().flex().items_center().justify_center().child("!")
      : status ? div().size(14).rounded(7).bg(t.done).flex().items_center().justify_center().child(svg("mods/workspace-chrome/check.svg").size(10).text_color(t.background))
      : null;
    const button = (id, label, tip, action) => h_flex().id(id).h(24).px(8).items_center().rounded(6).flex_none()
      .text_size(11.5).text_color(t.muted).bg(t.raised).cursor_pointer().hover((st) => st.text_color(t.foreground))
      .tooltip(tip).on_click(action).child(label);
    const pdf = (d?.pdfs ?? []).find((p) => this.lang && p.toUpperCase().endsWith(`_${this.lang.toUpperCase()}.PDF`)) ?? (d?.pdfs ?? [])[0];
    const steps = s.steps ?? [];
    // Running commands, and one that finished in the last two minutes.
    const shells = (s.shells ?? []).filter((x) => x.running || Date.now() / 1000 - x.mtime < 120).slice(0, 2);
    // Thumbnails wrap into rows that fill the panel's width (about 64 px each).
    const cols = Math.max(3, Math.floor((width + 6) / 70));
    const thumbW = Math.floor((width - (cols - 1) * 6) / cols);
    const stepColor = (k) => k === "text" ? t.foreground : k === "review" ? t.accent : t.muted;

    return shell
      .child(header([
        div().size(7).rounded(4).bg(working ? t.working : t.dim),
        div().text_size(10.5).text_color(t.dim).child(working ? "working" : `idle · ${ago(s.last)}`),
      ]))
      // One chip per chat that uses the skill.
      .when(this.sessions.length > 1 || Boolean(this.chosen), (el) => el.child(chips()))
      .child(v_flex().px(12).gap(4).flex_none()
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().font_medium().tooltip(s.name)
            .child(d?.project || (this.folder ? workName(this.folder) : s.name)))
          .when(Boolean(d), (el) => el.child(div().px(6).h(18).rounded(5).flex().items_center().text_size(10.5).font_semibold().bg(color + "26").text_color(color).child(stageLabel)))
          .children(langs.length > 1 ? langs.map((l) => div().id(`lang-${l}`).px(6).h(18).rounded(5).flex().items_center().text_size(10.5).cursor_pointer()
            .bg(l === this.lang ? t.selected : t.chrome).text_color(l === this.lang ? t.foreground : t.dim)
            .on_click((_e, cx) => { this.lang = l; this.picked = Date.now(); cx.notify(); }).child(l.toUpperCase())) : []))
        // What the chat is doing now, from its screen: status line and last message.
        .when(Boolean(this.screen?.status), (el) => el.child(h_flex().gap(6).items_center()
          .child(div().size(7).rounded(4).flex_none().bg(working ? t.working : t.dim))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(working ? t.foreground : t.muted).child(this.screen?.status ?? ""))))
        .when(Boolean(this.screen?.message), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(this.screen?.message ?? "")))
        // Running commands: their latest output.
        .children(shells.map((sh, i) => v_flex().id(`shell-${i}`).gap(1).px(8).py(6).rounded(6).bg(t.raised)
          .child(div().text_size(10.5).font_medium().text_color(sh.running ? t.working : t.dim).child(sh.running ? "Command running" : `Command finished · ${ago(sh.mtime)}`))
          .children((sh.tail.length ? sh.tail : ["(no output yet)"]).map((ln, k) => div().id(`shell-${i}-${k}`).truncate().text_size(10.5).text_color(t.muted).tooltip(ln).child(ln)))))
        // Without a screen: the latest step from the transcript.
        .when(!this.screen && steps.length > 0, (el) => el.child(h_flex().gap(6).items_start()
          .child(div().w(44).flex_none().text_size(10.5).text_color(t.dim).pt(1).child(ago(steps[0].t)))
          .child(div().flex_1().min_w(0).text_size(11.5).text_color(stepColor(steps[0].kind)).child(steps[0].text))))
        .when(Boolean(d) && !stale && d.fraction != null && d.stage !== "done", (el) => el.child(div().h(3).w_full().rounded(2).bg(t.raised)
          .child(div().h_full().rounded(2).bg(color).w(`${Math.max(2, Math.round((d.fraction ?? 0) * 100))}%`)))))
      .child(v_flex().id("drawings-body").flex_1().min_h(0).overflow_y_scroll().px(12).pt(10).pb(12).gap(10)
        // Thumbnails: one per sheet, its review mark in the corner.
        .when(pages.length > 0, (el) => el.child(h_flex().id("drawings-thumbs").w(width).gap(6).flex_wrap().flex_none()
          .children(pages.map((p) => {
            const c = this.cached[`${this.lang}-${p}`];
            const on = p === this.page;
            return v_flex().id(`thumb-${p}`).relative().flex_none().gap(2).items_center().cursor_pointer()
              .on_click((_e, cx) => this.pick(p, cx))
              .child(div().w(thumbW).h(Math.round(thumbW / A3)).rounded(4).overflow_hidden().border_1().border_color(on ? t.accent : t.border).bg(t.background)
                .when(Boolean(c), (el) => el.child(image(c.path).w(thumbW).h(Math.round(thumbW / A3)))))
              .child(div().text_size(10).text_color(on ? t.foreground : t.dim).child(String(p)))
              .when(Boolean(reviewOf(p)), (el) => el.child(div().absolute().top(-3).right(-3).child(badge(reviewOf(p)))));
          }))))
        // The selected sheet, fitted to the panel width; a click opens it.
        .when(pages.length > 0, (el) => el.child(div().id("drawings-sheet").w(width).h(Math.round(width / A3)).flex_none().rounded(6).overflow_hidden()
          .border_1().border_color(t.border).bg(t.background).cursor_pointer()
          .tooltip(current ? `Sheet ${current.page} · ${base(current.png)} · click to open` : "")
          .on_click(() => { if (current) exec("open", [current.png]).catch(() => {}); })
          .when(Boolean(cached), (el) => el.child(image(cached.path).w(width).h(Math.round(width / A3))))
          .when(!cached, (el) => el.flex().items_center().justify_center().text_color(t.dim).text_size(11.5).child("Loading preview…"))))
        .when(pages.length === 0, (el) => el.child(div().h(48).flex_none().rounded(6).border_1().border_color(t.border)
          .flex().items_center().justify_center().text_size(11.5).text_color(t.dim).child("No sheets rendered yet")))
        .when(notes.length > 0, (el) => el.child(v_flex().gap(4).flex_none()
          .child(div().text_size(11).font_medium().text_color(t.dim).child(`Review · sheet ${this.page}`))
          .children(notes.map((n, i) => h_flex().id(`note-${i}`).gap(6).items_start()
            .child(div().mt(1).child(badge(n.status)))
            .child(div().flex_1().min_w(0).text_size(11.5).text_color(n.status === "issue" ? t.foreground : t.muted).child(n.note || n.status))))))
        .when(Boolean(pdf) || Boolean(this.folder), (el) => el.child(h_flex().gap(6).flex_wrap().flex_none()
          .when(Boolean(pdf), (el) => el.child(button("open-pdf", "Open PDF", pdf ? base(pdf) : "", () => exec("open", [pdf]).catch(() => {}))))
          .when(Boolean(this.folder), (el) => el.child(button("open-folder", "Folder", this.folder ?? "", () => exec("open", [this.folder]).catch(() => {}))))))
        // The chat's recent steps, newest first.
        .when(steps.length > (this.screen ? 0 : 1), (el) => el.child(v_flex().gap(3).flex_none()
          .child(div().pt(4).text_size(11).font_medium().text_color(t.dim).child(`Claude · ${s.name}`))
          .children(steps.slice(this.screen ? 0 : 1).map((x, i) => h_flex().id(`step-${i}`).gap(6).items_start()
            .child(div().w(44).flex_none().text_size(10.5).text_color(t.dim).child(ago(x.t)))
            .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(stepColor(x.kind)).tooltip(x.text).child(x.text)))))));
  }
}

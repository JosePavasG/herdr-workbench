// Drawings: follows a technical-drawings run live (the skill at
// github.com/JosePavasG/technical-drawings). The skill keeps <work>/drawings/progress.json
// up to date: stage, message, progress, the rendered sheet previews and the review notes.
// This panel follows the latest run on this computer: the skill lists every folder it
// reports in (~/.cache/technical-drawings/runs.json), and the folders of open terminals
// are checked too. It shows the sheets as they render
// (workbench-tabs opens the panel when a new run starts). Keys: Left/Right change sheet, Enter opens it in Preview.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { panes, theme, layout, readTextFile, exec, appHome, home, checking } from "herdr";

const POLL_MS = 1500;
// Kept by the skill (tdraw/progress.py), relative to home.
const REGISTRY = ".cache/technical-drawings/runs.json";
// Herdr shows images only from its own folder: previews are copied here.
const CACHE = "data/workbench-drawings";
// After a click on a sheet, new renders don't move the selection for this long.
const MANUAL_MS = 20000;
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

export default class Drawings extends View {
  init(_props, cx) {
    this.data = null;
    this.folder = null; // the folder with progress.json (usually <work>/drawings)
    this.lang = null;
    this.page = 1;
    this.picked = 0; // when a sheet was last chosen by hand
    this.cached = {}; // "<lang>-<page>" -> { mtime, path (relative to app home) }
    this.lastMtime = 0;
    this.handle = cx.focus_handle();
    if (checking()) return;
    // Start from an empty cache: copies from earlier sessions are never shown again.
    const dir = `${appHome()}/${CACHE}`;
    exec("sh", ["-c", 'rm -rf "$1" && mkdir -p "$1"', "sh", dir]).catch(() => {}).finally(() => { this.ready = true; });
    cx.timer.every(POLL_MS, (cx) => this.poll(cx));
  }

  // Folders that may hold a progress.json: the skill's recent runs, then the
  // drawings/ folder of each terminal on this computer.
  async candidates() {
    let runs = [];
    try { runs = JSON.parse(await readTextFile(`${home()}/${REGISTRY}`) ?? "{}").runs ?? []; } catch {}
    const local = panes().filter((p) => p.terminal && !p.terminal.includes("/") && p.cwd).map((p) => `${p.cwd}/drawings`);
    return [...new Set([...runs.map((r) => r.dir), ...local])].slice(0, 16);
  }

  poll(cx) {
    if (!this.ready) return;
    // A poll left hanging (a reload can strand its tasks) must not stop the panel for good.
    if (this.busy && Date.now() - this.busy < 30000) return;
    this.busy = Date.now();
    cx.spawn(async (cx) => {
      try {
        let best = null;
        // The run updated most recently is what Claude is doing now.
        for (const folder of await this.candidates()) {
          let data = null;
          try { data = JSON.parse(await readTextFile(`${folder}/progress.json`) ?? "null"); } catch {}
          if (data?.updated && (!best || data.updated > best.data.updated)) best = { folder, data };
        }
        if (best) await this.take(best.folder, best.data);
      } catch {}
      this.busy = 0;
      cx.notify();
    });
  }

  async take(folder, data) {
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
    const width = Math.max(200, (find(layout(), "panel")?.size?.px ?? 368) - 24);
    const shell = v_flex().id("drawings").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .on_mouse_down("left", () => this.handle.focus())
      .size_full().min_h(0).bg(t.chrome).text_size(12.5).text_color(t.foreground);
    const header = (extra) => h_flex().h(34).px(12).gap(8).flex_none().items_center()
      .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Drawings"))
      .child(div().flex_1())
      .children(extra);

    if (!d) {
      return shell.child(header([])).child(v_flex().px(12).py(8).gap(6).text_color(t.muted)
        .child(div().child("No drawing run yet."))
        .child(div().text_size(11.5).text_color(t.dim).child("Run the technical-drawings skill; this panel follows its latest run as the sheets render and get reviewed.")));
    }

    const [stageLabel, stageColor] = STAGES[d.stage] ?? [d.stage ?? "", "dim"];
    const color = t[stageColor] ?? t.dim;
    const pages = this.pageList();
    const langs = [...new Set((d.sheets ?? []).map((s) => s.lang))];
    const current = this.sheet();
    const cached = current && this.cached[`${current.lang}-${current.page}`];
    const notes = (d.review ?? []).filter((r) => r.lang === this.lang && r.page === this.page);
    const reviewOf = (page) => {
      const list = (d.review ?? []).filter((r) => r.lang === this.lang && r.page === page);
      return list.length ? list[list.length - 1].status : null;
    };
    const badge = (status) => status === "issue" ? div().size(14).rounded(7).bg(t.ansi1).text_color(t.background).text_size(10).font_bold().flex().items_center().justify_center().child("!")
      : status ? div().size(14).rounded(7).bg(t.done).flex().items_center().justify_center().child(svg("mods/workspace-chrome/check.svg").size(10).text_color(t.background))
      : null;
    const button = (id, label, tip, action) => h_flex().id(id).h(24).px(8).items_center().rounded(6).flex_none()
      .text_size(11.5).text_color(t.muted).bg(t.raised).cursor_pointer().hover((s) => s.text_color(t.foreground))
      .tooltip(tip).on_click(action).child(label);
    const pdf = (d.pdfs ?? []).find((p) => this.lang && p.toUpperCase().endsWith(`_${this.lang.toUpperCase()}.PDF`)) ?? (d.pdfs ?? [])[0];

    return shell
      .child(header([
        div().px(6).h(18).rounded(5).flex().items_center().text_size(10.5).font_semibold().bg(color + "26").text_color(color).child(stageLabel),
        div().text_size(10.5).text_color(t.dim).child(ago(d.updated)),
      ]))
      .child(v_flex().px(12).gap(4).flex_none()
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().font_medium().child(d.project || workName(this.folder ?? "")))
          .children(langs.length > 1 ? langs.map((l) => div().id(`lang-${l}`).px(6).h(18).rounded(5).flex().items_center().text_size(10.5).cursor_pointer()
            .bg(l === this.lang ? t.selected : t.chrome).text_color(l === this.lang ? t.foreground : t.dim)
            .on_click((_e, cx) => { this.lang = l; this.picked = Date.now(); cx.notify(); }).child(l.toUpperCase())) : []))
        .child(div().truncate().text_size(11.5).text_color(t.muted).tooltip(d.message ?? "").child(d.message ?? ""))
        .when(d.fraction != null && d.stage !== "done", (el) => el.child(div().h(3).w_full().rounded(2).bg(t.raised)
          .child(div().h_full().rounded(2).bg(color).w(`${Math.max(2, Math.round((d.fraction ?? 0) * 100))}%`)))))
      .child(v_flex().id("drawings-body").flex_1().min_h(0).overflow_y_scroll().px(12).pt(10).pb(12).gap(10)
        // Thumbnails: one per sheet, its review mark in the corner.
        .when(pages.length > 0, (el) => el.child(h_flex().id("drawings-thumbs").gap(6).overflow_x_scroll().flex_none()
          .children(pages.map((p) => {
            const c = this.cached[`${this.lang}-${p}`];
            const on = p === this.page;
            return v_flex().id(`thumb-${p}`).relative().flex_none().gap(2).items_center().cursor_pointer()
              .on_click((_e, cx) => this.pick(p, cx))
              .child(div().w(64).h(Math.round(64 / A3)).rounded(4).overflow_hidden().border_1().border_color(on ? t.accent : t.border).bg(t.background)
                .when(Boolean(c), (el) => el.child(image(c.path).w(64).h(Math.round(64 / A3)))))
              .child(div().text_size(10).text_color(on ? t.foreground : t.dim).child(String(p)))
              .when(Boolean(reviewOf(p)), (el) => el.child(div().absolute().top(-3).right(-3).child(badge(reviewOf(p)))));
          }))))
        // The selected sheet, fitted to the panel width; a click opens it in Preview.
        .child(div().id("drawings-sheet").w(width).h(Math.round(width / A3)).flex_none().rounded(6).overflow_hidden()
          .border_1().border_color(t.border).bg(t.background).cursor_pointer()
          .tooltip(current ? `Sheet ${current.page} · ${base(current.png)} · click to open` : "")
          .on_click(() => { if (current) exec("open", [current.png]).catch(() => {}); })
          .when(Boolean(cached), (el) => el.child(image(cached.path).w(width).h(Math.round(width / A3))))
          .when(!cached, (el) => el.flex().items_center().justify_center().text_color(t.dim).text_size(11.5)
            .child(d.stage === "done" || pages.length ? "Loading preview…" : "Waiting for the first sheet…")))
        .when(notes.length > 0, (el) => el.child(v_flex().gap(4).flex_none()
          .child(div().text_size(11).font_medium().text_color(t.dim).child(`Review · sheet ${this.page}`))
          .children(notes.map((n, i) => h_flex().id(`note-${i}`).gap(6).items_start()
            .child(div().mt(1).child(badge(n.status)))
            .child(div().flex_1().min_w(0).text_size(11.5).text_color(n.status === "issue" ? t.foreground : t.muted).child(n.note || n.status))))))
        .child(h_flex().gap(6).flex_wrap().flex_none()
          .when(Boolean(pdf), (el) => el.child(button("open-pdf", "Open PDF", pdf ? base(pdf) : "", () => exec("open", [pdf]).catch(() => {}))))
          .when(Boolean(this.folder), (el) => el.child(button("open-folder", "Folder", this.folder, () => exec("open", [this.folder]).catch(() => {})))))
        .when((d.log ?? []).length > 0, (el) => el.child(v_flex().gap(2).flex_none()
          .child(div().pt(4).text_size(11).font_medium().text_color(t.dim).child("Activity"))
          .children((d.log ?? []).slice(-8).reverse().map((l, i) => h_flex().id(`log-${i}`).gap(6)
            .child(div().w(44).flex_none().text_size(10.5).text_color(t.dim).child(ago(l.t)))
            .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).tooltip(l.message).child(l.message)))))));
  }
}

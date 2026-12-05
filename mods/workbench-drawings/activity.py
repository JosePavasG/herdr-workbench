#!/usr/bin/env python3
"""List the running Claude Code chats that use the technical-drawings skill, as JSON.

    activity.py

For the Drawings panel. A chat counts once it has used the skill (the Skill tool, a
Read of a file in skills/technical-drawings/, or one of its scripts run); others are
never listed. For each chat it prints what it did last and the drawing run it works
on: the folder from ~/.cache/technical-drawings/runs.json that its latest steps name.

    {"sessions": [{"id", "name", "status", "cwd", "last", "run",
                   "steps": [{"t", "kind", "text"}]}]}   (newest step first)
"""

from __future__ import annotations

import glob
import json
import os
import re
import time
from datetime import datetime

HOME = os.path.expanduser("~")
CACHE_DIR = os.path.join(HOME, ".cache", "technical-drawings")
RUNS = os.path.join(CACHE_DIR, "runs.json")
# Which transcripts used the skill, and how far each was read.
SEEN = os.path.join(CACHE_DIR, "sessions.json")
TAIL_BYTES = 2_000_000
MAX_BACK = 40_000_000
STEPS = 14
RECENT_S = 12 * 3600
SKILL_FILE = re.compile(r"/skills/technical-drawings/")
# A skill script run with Python (reading or diffing its files doesn't count).
SKILL_SCRIPT = re.compile(r"(?:^|&&|\|\||;|\n)\s*(?:\w+=\S+\s+)*(?:\S*python[\w.]*|\$PY)\s+(?:-\S+\s+)*[\w$~./-]*skills/technical-drawings/scripts/[\w./-]+\.py")


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def load(path: str, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save(path: str, data) -> None:
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(tmp, path)
    except OSError:
        pass


def tool_uses(line: str):
    try:
        entry = json.loads(line)
    except ValueError:
        return
    for block in (entry.get("message") or {}).get("content") or []:
        if isinstance(block, dict) and block.get("type") == "tool_use":
            yield block


def uses_skill_block(block: dict) -> bool:
    name, args = block.get("name"), block.get("input") or {}
    if name == "Skill":
        return "technical-drawings" in str(args.get("skill", ""))
    if name == "Read":
        return bool(SKILL_FILE.search(str(args.get("file_path", ""))))
    if name == "Bash":
        # Only what runs: heredoc bodies and quoted text are data.
        cmd = re.sub(r"<<-?\s*['\"]?(\w+)['\"]?.*?\n\1\b", " ", str(args.get("command", "")), flags=re.S)
        cmd = re.sub(r"'[^']*'|\"[^\"]*\"", " ", cmd)
        return bool(SKILL_SCRIPT.search(cmd))
    return False


def uses_skill(path: str, seen: dict) -> bool:
    """Scan only what was added since last time; once true, stays true."""
    key = os.path.basename(path)
    state = seen.get(key) or {"offset": 0, "uses": False}
    if state["uses"]:
        return True
    try:
        with open(path, "rb") as f:
            f.seek(state["offset"])
            data = f.read()
    except OSError:
        return False
    complete = data[: data.rfind(b"\n") + 1]
    for raw in complete.split(b"\n"):
        if b"technical-drawings" not in raw or b'"type":"assistant"' not in raw:
            continue
        if any(uses_skill_block(b) for b in tool_uses(raw.decode("utf-8", "replace"))):
            state["uses"] = True
            break
    state["offset"] += len(complete)
    seen[key] = state
    return state["uses"]


def assistant_lines(path: str, want: int = 60) -> list[str]:
    """The last assistant entries, read backwards in chunks (tool results with images
    make the end of a transcript large)."""
    found: list[str] = []
    with open(path, "rb") as f:
        size = f.seek(0, os.SEEK_END)
        end, rest = size, b""
        while end > 0 and len(found) < want and size - end < MAX_BACK:
            start = max(0, end - TAIL_BYTES)
            f.seek(start)
            parts = (f.read(end - start) + rest).split(b"\n")
            rest = parts.pop(0) if start > 0 else b""
            found = [p.decode("utf-8", "replace") for p in parts if b'"type":"assistant"' in p] + found
            end = start
    return found[-want:]


def describe(block: dict) -> tuple[str, str]:
    """A short line for one assistant step and its kind: text, tool or review."""
    if block.get("type") == "text":
        return "text", " ".join((block.get("text") or "").split())[:240]
    if block.get("type") != "tool_use":
        return "", ""
    name, args = block.get("name", ""), block.get("input") or {}
    path = str(args.get("file_path") or args.get("path") or "")
    base = os.path.basename(path)
    if name == "Read":
        if base.endswith(".png") and "preview" in path:
            lang = os.path.basename(os.path.dirname(path)).upper()
            return "review", f"Checking {lang} sheet {base.replace('page_', '').replace('.png', '')}"
        return "tool", f"Read {base}"
    if name in ("Write", "Edit", "MultiEdit", "NotebookEdit"):
        return "tool", f"{'Wrote' if name == 'Write' else 'Edited'} {base}"
    if name == "Bash":
        return "tool", args.get("description") or " ".join(str(args.get("command", "")).split())[:160]
    if name in ("Grep", "Glob"):
        return "tool", f"Searched {args.get('pattern', '')}"[:160]
    return "tool", name


def steps_of(lines: list[str]) -> list[dict]:
    steps = []
    for line in lines:
        if '"type":"assistant"' not in line:
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        try:
            t = datetime.fromisoformat((entry.get("timestamp") or "").replace("Z", "+00:00")).timestamp()
        except ValueError:
            t = 0.0
        for block in (entry.get("message") or {}).get("content") or []:
            if isinstance(block, dict):
                kind, text = describe(block)
                if text:
                    steps.append({"t": t, "kind": kind, "text": text, "raw": json.dumps(block.get("input") or block.get("text") or "")})
    return steps


def run_of(steps: list[dict], cwd: str, runs: list[dict]) -> str | None:
    """The newest listed run whose folder (or its project folder) the chat named lately."""
    recent = "\n".join(s["raw"] for s in steps[-120:])
    recent = recent.replace(HOME, "~") + "\n" + recent
    for r in sorted(runs, key=lambda r: -r.get("updated", 0)):
        d = r.get("dir") or ""
        project = os.path.dirname(d) if os.path.basename(d) in ("drawings", "draft") else d
        for p in (d, project):
            if p and (p in recent or p.replace(HOME, "~") in recent):
                return d
    own = os.path.join(cwd, "drawings")
    return own if os.path.exists(os.path.join(own, "progress.json")) else None


PATHLIKE = re.compile(r"(?:~|/Users/|/home/)[^\s\"'`;|&<>]*")


def previews_of(steps: list[dict]) -> dict | None:
    """Without a progress.json: the newest preview/<lang>/page_N.png set in a folder the
    chat named lately, as a run with sheets only."""
    dirs = []
    for st in steps[-60:]:
        for m in PATHLIKE.findall(st["raw"].replace("\\n", " ")):
            p = os.path.expanduser(m.rstrip(".,:)"))
            p = p if os.path.isdir(p) else os.path.dirname(p)
            if os.path.isdir(p) and p not in dirs and p not in (HOME, "/"):
                dirs.append(p)
    best = None
    for d in dirs[-12:]:
        for depth in ("preview", "*/preview", "*/*/preview"):
            for png in glob.glob(os.path.join(d, depth, "*", "page_*.png")):
                try:
                    mt = os.path.getmtime(png)
                except OSError:
                    continue
                root = os.path.dirname(os.path.dirname(os.path.dirname(png)))
                if not best or mt > best[0]:
                    best = (mt, root)
    if not best:
        return None
    root = best[1]
    sheets = []
    for png in glob.glob(os.path.join(root, "preview", "*", "page_*.png")):
        try:
            page = int(os.path.basename(png)[5:-4])
        except ValueError:
            continue
        sheets.append({"lang": os.path.basename(os.path.dirname(png)), "page": page, "png": png, "mtime": os.path.getmtime(png)})
    pdfs = sorted(glob.glob(os.path.join(root, "*.pdf")), key=os.path.getmtime)
    return {"dir": root, "run": "previews", "updated": best[0], "started": best[0],
            "sheets": sheets, "pdfs": pdfs, "review": [], "log": []}


def shells_of(session_id: str) -> list[dict]:
    """The chat's background commands (Claude keeps their output in a tasks folder),
    newest first: still running or not, and their last lines."""
    out = []
    pattern = os.path.join(f"/private/tmp/claude-{os.getuid()}", "*", session_id, "tasks", "*.output")
    for path in sorted({os.path.realpath(p) for p in glob.glob(pattern) + glob.glob(pattern.replace("/private/tmp", "/tmp", 1))}):
        try:
            mtime = os.path.getmtime(path)
            if time.time() - mtime > 3600 and os.path.getsize(path) > 0:
                continue
            with open(path, "rb") as f:
                size = f.seek(0, os.SEEK_END)
                f.seek(max(0, size - 8000))
                text = f.read().decode("utf-8", "replace")
        except OSError:
            continue
        lines = [ln.rstrip() for ln in text.replace("\r", "\n").splitlines() if ln.strip()]
        done = any(ln.startswith("[exited with code") for ln in lines[-3:])
        lines = [ln for ln in lines if not ln.startswith(("[exited with code", "Shell cwd was reset"))]
        out.append({"id": os.path.basename(path)[:-7], "running": not done, "mtime": mtime, "tail": lines[-6:]})
    out.sort(key=lambda x: (not x["running"], -x["mtime"]))
    return out[:3]


def main() -> None:
    seen = load(SEEN, {})
    runs = load(RUNS, {}).get("runs", [])
    found = {}
    for path in glob.glob(os.path.join(HOME, ".claude", "sessions", "*.json")):
        info = load(path, {})
        if not info or not alive(int(info.get("pid", 0))):
            continue
        if time.time() - info.get("updatedAt", 0) / 1000 > RECENT_S:
            continue
        transcripts = glob.glob(os.path.join(HOME, ".claude", "projects", "*", f"{info.get('sessionId')}.jsonl"))
        if not transcripts or not uses_skill(transcripts[0], seen):
            continue
        try:
            steps = steps_of(assistant_lines(transcripts[0]))
        except OSError:
            continue
        name = info.get("name") or info.get("sessionId", "")[:8]
        item = {
            "id": info.get("sessionId"),
            "name": name,
            "status": info.get("status") or "",
            "cwd": info.get("cwd") or "",
            "last": steps[-1]["t"] if steps else info.get("updatedAt", 0) / 1000,
            "run": run_of(steps, info.get("cwd") or "", runs),
            "previews": None,
            "shells": shells_of(info.get("sessionId") or ""),
            "steps": [{k: s[k] for k in ("t", "kind", "text")} for s in steps[-STEPS:]][::-1],
        }
        if not item["run"]:
            item["previews"] = previews_of(steps)
        # A resumed chat can leave two processes with one name: keep the active one.
        if name not in found or item["last"] > found[name]["last"]:
            found[name] = item
    save(SEEN, seen)
    print(json.dumps({"sessions": sorted(found.values(), key=lambda s: -s["last"])}))


if __name__ == "__main__":
    main()

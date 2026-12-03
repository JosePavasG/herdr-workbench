#!/usr/bin/env python3
"""Collect plan usage for Claude Code, Codex and Antigravity (agy).

Prints one JSON document on stdout for the ``workbench-usage`` Herdr mod::

    {"fetched_at": <epoch s>, "providers": [<provider>, ...]}

Each provider is ``{id, name, plan, ok, error, limits, notes}`` and each limit
is ``{label, window, remaining, resets_at, resets_label}``. ``remaining`` is a
percentage (0-100) and ``resets_at`` an epoch in seconds.

Runs on macOS, Linux and Windows with the standard library only. Credentials
are read locally and sent only to their own vendor: the Claude OAuth token goes
to api.anthropic.com (redirects refused); Codex and agy are asked through their
own CLIs, which manage their own sign-in. This helper never stores, logs or
refreshes a token, and error text never includes one.
"""

from __future__ import annotations

import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import datetime
from typing import Any, Callable, Optional

WINDOWS = os.name == "nt"
HOME = os.path.expanduser("~")
CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials"
TIMEOUT_S = 25
# After agy fails for a reason other than sign-in, wait this long before asking again.
AGY_RETRY_S = 30 * 60
# Without a token file to watch (a keyring sign-in), retry a sign-in failure after this.
AGY_SIGNIN_RETRY_S = 6 * 3600
# The Claude usage endpoint is rate limited: ask at most this often, back off on
# 429 or a server error, and keep showing the last good reading meanwhile.
CLAUDE_STATE = "claude.json"
CLAUDE_MIN_INTERVAL_S = 2 * 60
CLAUDE_BACKOFF_S = (5 * 60, 10 * 60, 20 * 60, 30 * 60)
CLAUDE_CACHE_MAX_S = 24 * 3600
# Hide the console window a child would open when Herdr runs this on Windows.
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

Provider = dict[str, Any]
Limit = dict[str, Any]


# --- helpers ---------------------------------------------------------------


def extra_path() -> list[str]:
    """Install folders a GUI-launched process may miss on its PATH."""
    if WINDOWS:
        appdata = os.environ.get("APPDATA", os.path.join(HOME, "AppData", "Roaming"))
        local = os.environ.get("LOCALAPPDATA", os.path.join(HOME, "AppData", "Local"))
        return [
            os.path.join(appdata, "npm"),
            os.path.join(HOME, ".local", "bin"),
            os.path.join(local, "Programs", "agy"),
            os.path.join(local, "Programs", "Antigravity", "bin"),
            os.path.join(local, "Microsoft", "WinGet", "Links"),
        ]
    return ["/opt/homebrew/bin", "/usr/local/bin", os.path.join(HOME, ".local", "bin")]


def prepare_environment() -> None:
    """Make CLIs and their runtimes findable, and keep the working folder out of lookups.

    The augmented PATH is exported so an npm shim also finds ``node``. Running
    from this script's folder stops a stray shim in the user's home from
    shadowing the installed CLI (``shutil.which`` checks the working folder
    first on Windows).
    """
    parts = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p]
    for extra in extra_path():
        if extra not in parts:
            parts.append(extra)
    os.environ["PATH"] = os.pathsep.join(parts)
    os.chdir(os.path.dirname(os.path.abspath(__file__)))


def which(program: str) -> Optional[str]:
    """Find ``program`` on PATH (PATHEXT on Windows); absolute paths only."""
    found = shutil.which(program)
    return os.path.abspath(found) if found else None


def command(binary: str, *args: str) -> "list[str] | str":
    r"""How to start ``binary``; a Windows ``.cmd``/``.bat`` shim runs through ``cmd``.

    For a shim this is one command line, passed to CreateProcess verbatim:
    ``"cmd.exe" /d /s /c ""C:\path with spaces\codex.cmd" app-server"``. With
    ``/s`` cmd strips only the outer quotes, so the quoted shim path survives;
    ``/d`` skips AutoRun scripts. Arguments here are fixed literals, never user text.
    """
    if WINDOWS and binary.lower().endswith((".cmd", ".bat")):
        comspec = os.environ.get("ComSpec", "cmd.exe")
        inner = " ".join([f'"{binary}"', *args])
        return f'"{comspec}" /d /s /c "{inner}"'
    return [binary, *args]


def to_epoch(value: Any) -> Optional[float]:
    """Convert an ISO-8601 string or an epoch (s or ms) to epoch seconds."""
    if value is None or value == "" or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value) / 1000 if value > 10**11 else float(value)
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def reset_label(epoch: Optional[float]) -> str:
    """Local, human reset time: ``14:49`` today, else ``Sun 02:59``."""
    if epoch is None:
        return ""
    when = datetime.fromtimestamp(epoch)
    if when.date() == datetime.now().date():
        return when.strftime("%H:%M")
    return when.strftime("%a %H:%M")


def number(value: Any) -> Optional[float]:
    """A finite float, or None for missing or invalid values."""
    if value is None or isinstance(value, bool):
        return None
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if result == result and abs(result) != float("inf") else None


def limit(label: str, window: str, remaining: float, resets: Any) -> Limit:
    """Build one normalized limit entry."""
    epoch = to_epoch(resets)
    return {
        "label": label,
        "window": window,
        "remaining": max(0.0, min(100.0, round(float(remaining), 1))),
        "resets_at": epoch,
        "resets_label": reset_label(epoch),
    }


def provider(pid: str, name: str) -> Provider:
    """Empty provider record."""
    return {"id": pid, "name": name, "plan": None, "ok": False, "error": None, "limits": [], "notes": []}


def failure(pid: str, name: str, error: str) -> Provider:
    """Provider record carrying a short, fixed error message."""
    out = provider(pid, name)
    out["error"] = error
    return out


def titled(raw: Optional[str]) -> Optional[str]:
    """``default_claude_max_5x`` -> ``Max 5x``; ``prolite`` -> ``Pro Lite``."""
    if not raw:
        return None
    known = {"prolite": "Pro Lite", "pro": "Pro", "plus": "Plus", "team": "Team", "max": "Max", "enterprise": "Enterprise", "free": "Free"}
    if raw in known:
        return known[raw]
    words = str(raw).replace("default_claude_", "").replace("_", " ").split()
    return " ".join(w if any(c.isdigit() for c in w) else w.capitalize() for w in words)


def duration(minutes: int) -> tuple[str, str]:
    """(window id, label) for a window length: ``5h``/``weekly`` or e.g. ``1h 30m``."""
    if minutes == 300:
        return "5h", "5-hour window"
    if minutes == 10080:
        return "weekly", "Weekly"
    if minutes <= 0:
        return "window", "Window"
    hours, rest = divmod(minutes, 60)
    text = " ".join(filter(None, [f"{hours}h" if hours else "", f"{rest}m" if rest else ""]))
    return text, f"{text} window"


# --- processes -------------------------------------------------------------


def kill_tree(proc: subprocess.Popen[str]) -> None:
    """Stop ``proc`` and its children, bounded in time.

    POSIX children start in their own session, so the whole group is signalled.
    On Windows ``taskkill /T`` ends the tree by the shim's process id.
    """
    if not WINDOWS:
        try:
            os.killpg(proc.pid, 9)
        except OSError:
            pass
    if WINDOWS:
        # Even when the shim already exited, its process id names the tree to end.
        try:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                capture_output=True, creationflags=NO_WINDOW, check=False, timeout=10,
            )
        except (OSError, subprocess.SubprocessError):
            pass
    if proc.poll() is None:
        proc.kill()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass
    try:
        if proc.stdin:
            proc.stdin.close()
    except OSError:
        pass
    # stdout belongs to the reader thread, which ends when the last holder closes it.


class LineReader:
    """Read a child's output lines with a deadline, even if it never writes."""

    def __init__(self, proc: subprocess.Popen[str]) -> None:
        self.lines: "queue.Queue[Optional[str]]" = queue.Queue()
        stream = proc.stdout
        assert stream is not None

        def pump() -> None:
            try:
                for line in stream:
                    self.lines.put(line)
            except (OSError, ValueError):
                pass
            finally:
                try:
                    stream.close()
                except OSError:
                    pass
            self.lines.put(None)

        threading.Thread(target=pump, daemon=True).start()

    def next(self, deadline: float) -> Optional[str]:
        """Next line, or None at end of output or once the deadline passes."""
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        try:
            return self.lines.get(timeout=remaining)
        except queue.Empty:
            return None


def spawn(argv: "list[str] | str", *, with_stdin: bool, merge_stderr: bool) -> subprocess.Popen[str]:
    """Start a CLI quietly with UTF-8 pipes, detached from any terminal.

    On POSIX the child gets its own session: no controlling terminal (so a CLI
    cannot fall back to an interactive prompt) and one process group to kill.
    """
    return subprocess.Popen(
        argv,
        stdin=subprocess.PIPE if with_stdin else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT if merge_stderr else subprocess.DEVNULL,
        text=True, encoding="utf-8", errors="replace",
        creationflags=NO_WINDOW, start_new_session=not WINDOWS,
    )


# --- Claude ----------------------------------------------------------------


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse redirects so the bearer token is only ever sent to the usage URL."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        return None


def claude_credentials() -> dict[str, Any]:
    """The newest Claude Code OAuth record: credentials file or macOS keychain."""
    config_dir = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(HOME, ".claude")
    found: list[dict[str, Any]] = []
    try:
        with open(os.path.join(config_dir, ".credentials.json"), encoding="utf-8") as handle:
            found.append(json.load(handle).get("claudeAiOauth") or {})
    except (OSError, ValueError, AttributeError):
        pass
    if sys.platform == "darwin":
        try:
            raw = subprocess.run(
                ["security", "find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE, "-w"],
                capture_output=True, text=True, timeout=10, check=False,
            ).stdout.strip()
            if raw and not raw.startswith("{"):
                raw = bytes.fromhex(raw).decode("utf-8")
            if raw:
                found.append(json.loads(raw).get("claudeAiOauth") or {})
        except (OSError, ValueError, AttributeError, subprocess.SubprocessError):
            pass
    found = [c for c in found if isinstance(c, dict) and isinstance(c.get("accessToken"), str)]
    return max(found, key=lambda c: number(c.get("expiresAt")) or 0) if found else {}


def parse_claude(data: dict[str, Any], creds: dict[str, Any]) -> Provider:
    """Normalize the Claude OAuth usage response.

    Prefers the ``limits`` list (session, weekly, weekly per model). Without it,
    reads the older ``five_hour``/``seven_day``/``seven_day_<model>`` fields.
    A window with no usable percentage is left out rather than shown as full.
    """
    out = provider("claude", "Claude")
    # rateLimitTier is an internal code ("default_raven"), not something to show.
    out["plan"] = titled(creds.get("subscriptionType")) or None
    names = {"session": ("5-hour session", "5h"), "weekly_all": ("Weekly · all models", "weekly")}
    for item in data.get("limits") or []:
        used = number(item.get("percent"))
        if used is None:
            continue
        kind = str(item.get("kind", ""))
        if kind in names:
            label, window = names[kind]
        else:
            model = ((item.get("scope") or {}).get("model") or {}).get("display_name")
            group = item.get("group")
            window = "weekly" if group == "weekly" else "5h" if group == "session" else kind
            label = f"Weekly · {model}" if model and window == "weekly" else model or kind.replace("_", " ").capitalize()
        out["limits"].append(limit(label, window, 100 - used, item.get("resets_at")))
    # Older top-level fields fill in what the list doesn't cover (some responses
    # carry both, e.g. a Sonnet weekly window only as ``seven_day_sonnet``).
    legacy = [
        ("five_hour", "5-hour session", "5h"),
        ("seven_day", "Weekly · all models", "weekly"),
        ("seven_day_opus", "Weekly · Opus", "weekly"),
        ("seven_day_sonnet", "Weekly · Sonnet", "weekly"),
    ]
    shown = {item["label"] for item in out["limits"]}
    for key, label, window in legacy:
        entry = data.get(key) or {}
        used = number(entry.get("utilization"))
        if used is not None and label not in shown:
            out["limits"].append(limit(label, window, 100 - used, entry.get("resets_at")))
    extra = data.get("extra_usage") or {}
    extra_used = number(extra.get("utilization"))
    if extra.get("is_enabled") and extra_used is not None:
        out["notes"].append(f"Extra usage {extra_used:.0f}% used")
    if not out["limits"]:
        out["error"] = "No limits reported"
        return out
    out["ok"] = True
    return out


def clock(epoch: float) -> str:
    """Local ``HH:MM`` for a timestamp."""
    return datetime.fromtimestamp(epoch).strftime("%H:%M")


def retry_after(exc: urllib.error.HTTPError) -> Optional[float]:
    """Seconds from a numeric ``Retry-After`` header, kept within 1-60 minutes."""
    value = number((exc.headers or {}).get("Retry-After"))
    return None if value is None else max(60.0, min(3600.0, value))


def claude_from_cache(cache: dict[str, Any], creds: dict[str, Any], reason: str) -> Provider:
    """The last good reading with a note saying why it is not fresh, or an error."""
    data, at = cache.get("data"), number(cache.get("at"))
    if not isinstance(data, dict) or at is None or time.time() - at > CLAUDE_CACHE_MAX_S:
        return failure("claude", "Claude", reason)
    out = parse_claude(data, creds)
    out["notes"].insert(0, f"{reason} · as of {clock(at)}")
    return out


def claude() -> Provider:
    """Claude plan limits from the OAuth usage endpoint.

    The endpoint answers 429 when asked too often (Claude Code polls it too), so
    a good reading is cached in the helper state, reused for two minutes, and
    shown with a note while a 429 or server error backs off (Retry-After when
    given, else 5, 10, 20, then 30 minutes).
    """
    creds = claude_credentials()
    token = creds.get("accessToken", "")
    if not token:
        return failure("claude", "Claude", "Not signed in to Claude Code")
    if not re.fullmatch(r"[A-Za-z0-9._~+/=-]+", token):
        return failure("claude", "Claude", "Unreadable Claude Code sign-in")
    cache = load_state(CLAUDE_STATE)
    now = time.time()
    blocked = number(cache.get("retry_at")) or 0
    if now < blocked:
        return claude_from_cache(cache, creds, f"Rate limited, retry {clock(blocked)}")
    at = number(cache.get("at"))
    if isinstance(cache.get("data"), dict) and at is not None and 0 <= now - at < CLAUDE_MIN_INTERVAL_S:
        return parse_claude(cache["data"], creds)
    request = urllib.request.Request(
        CLAUDE_USAGE_URL,
        headers={"Authorization": "Bearer " + token, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "herdr-usage/0.1"},
    )
    opener = urllib.request.build_opener(NoRedirect)
    try:
        with opener.open(request, timeout=TIMEOUT_S) as response:
            data = json.load(response)
    except urllib.error.HTTPError as exc:
        if exc.code == 401:
            return failure("claude", "Claude", "Sign-in expired: open Claude Code")
        if exc.code != 429 and exc.code < 500:
            return failure("claude", "Claude", f"HTTP {exc.code}")
        fails = int(number(cache.get("fails")) or 0) + 1
        wait_s = retry_after(exc) or CLAUDE_BACKOFF_S[min(fails, len(CLAUDE_BACKOFF_S)) - 1]
        cache.update({"fails": fails, "retry_at": now + wait_s})
        save_state(cache, CLAUDE_STATE)
        reason = "Rate limited" if exc.code == 429 else "Anthropic error"
        return claude_from_cache(cache, creds, f"{reason}, retry {clock(now + wait_s)}")
    except (urllib.error.URLError, TimeoutError, OSError):
        return claude_from_cache(cache, creds, "Couldn't reach Anthropic")
    except ValueError:
        return failure("claude", "Claude", "Unexpected response")
    if not isinstance(data, dict):
        return failure("claude", "Claude", "Unexpected response")
    out = parse_claude(data, creds)
    if out["ok"]:
        save_state({"data": data, "at": now}, CLAUDE_STATE)
    return out


# --- Codex -----------------------------------------------------------------


def codex_rpc(binary: str) -> dict[int, Any]:
    """Ask a short-lived ``codex app-server`` for the account's rate limits.

    Codex itself may refresh its own sign-in while answering, exactly as any
    interactive ``codex`` session does; this helper never touches the token.
    """
    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"clientInfo": {"name": "herdr-usage", "version": "0.1.0"}}},
        {"jsonrpc": "2.0", "method": "initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "account/rateLimits/read"},
        {"jsonrpc": "2.0", "id": 3, "method": "account/read", "params": {}},
    ]
    proc = spawn(command(binary, "app-server"), with_stdin=True, merge_stderr=False)
    assert proc.stdin is not None
    results: dict[int, Any] = {}
    deadline = time.monotonic() + TIMEOUT_S
    try:
        reader = LineReader(proc)
        for message in messages:
            proc.stdin.write(json.dumps(message) + "\n")
        proc.stdin.flush()
        while not {2, 3} <= results.keys():
            line = reader.next(deadline)
            if line is None:
                break
            try:
                reply = json.loads(line)
            except ValueError:
                continue
            if isinstance(reply, dict) and reply.get("id") in (2, 3):
                results[reply["id"]] = reply.get("result") or {"error": True}
    finally:
        try:
            proc.stdin.close()
        except OSError:
            pass
        kill_tree(proc)
    return results


def parse_codex(limits: dict[str, Any], account: dict[str, Any]) -> Provider:
    """Normalize ``account/rateLimits/read`` (and ``account/read``) results."""
    out = provider("codex", "Codex")
    if not limits or "error" in limits:
        out["error"] = "No rate limits (signed in with ChatGPT?)"
        return out
    by_id = limits.get("rateLimitsByLimitId") or {"codex": limits.get("rateLimits") or {}}
    for limit_id, entry in by_id.items():
        out["plan"] = out["plan"] or titled(entry.get("planType") or account.get("planType"))
        prefix = entry.get("limitName") or ("" if limit_id == "codex" else limit_id)
        for slot in ("primary", "secondary"):
            window = entry.get(slot)
            used = number((window or {}).get("usedPercent"))
            if not window or used is None:
                continue
            span, name = duration(int(number(window.get("windowDurationMins")) or 0))
            label = f"{prefix} · {name}" if prefix else name
            out["limits"].append(limit(label, span, 100 - used, window.get("resetsAt")))
    out["limits"].sort(key=lambda item: 0 if item["window"] == "5h" else 1)
    resets = int(number((limits.get("rateLimitResetCredits") or {}).get("availableCount")) or 0)
    if resets:
        out["notes"].append(f"{resets} free full reset{'s' if resets != 1 else ''} available")
    if not out["limits"]:
        out["error"] = "No limits reported"
        return out
    out["ok"] = True
    return out


def codex() -> Provider:
    """Codex (ChatGPT plan) rate limits."""
    binary = which("codex")
    if not binary:
        return failure("codex", "Codex", "codex not installed")
    try:
        results = codex_rpc(binary)
    except (OSError, subprocess.SubprocessError):
        return failure("codex", "Codex", "codex couldn't start")
    if not results:
        return failure("codex", "Codex", "codex didn't answer")
    return parse_codex(results.get(2) or {}, (results.get(3) or {}).get("account") or {})


# --- Antigravity -----------------------------------------------------------


def parse_antigravity(data: dict[str, Any]) -> Provider:
    """Normalize ``agy -p /usage --output-format json``."""
    out = provider("agy", "Antigravity")
    groups = ((data.get("command") or {}).get("data") or {}).get("groups") or []
    if not groups:
        out["error"] = "No quota (API key sign-in?)"
        return out
    for group in groups:
        name = group.get("name") or ""
        short = {"Gemini Models": "Gemini", "Claude and GPT models": "Claude & GPT"}.get(name, name)
        buckets = sorted(group.get("buckets") or [], key=lambda b: 0 if b.get("window") == "5h" else 1)
        for bucket in buckets:
            fraction = number(bucket.get("remaining_fraction"))
            if fraction is None:
                continue
            window = bucket.get("window") or ""
            span = {"5h": "5-hour", "weekly": "Weekly"}.get(window, window)
            out["limits"].append(limit(f"{short} · {span}", window, 100 * fraction, bucket.get("reset_time")))
    if not out["limits"]:
        out["error"] = "No limits reported"
        return out
    out["ok"] = True
    return out


def agy_token_path() -> str:
    """Where agy keeps its OAuth token when it uses a file (it may use a keyring instead)."""
    return os.path.join(HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token")


def state_path(name: str = "state.json") -> str:
    """Small state file for this helper (agy back-off, Claude cache)."""
    base = os.environ.get("LOCALAPPDATA") if WINDOWS else os.environ.get("XDG_CACHE_HOME")
    return os.path.join(base or os.path.join(HOME, ".cache"), "workbench-usage", name)


def load_state(name: str = "state.json") -> dict[str, Any]:
    """Read one helper state file; empty when missing or unreadable."""
    try:
        with open(state_path(name), encoding="utf-8") as handle:
            state = json.load(handle)
        return state if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(state: dict[str, Any], name: str = "state.json") -> bool:
    """Write one helper state file atomically; False when it cannot be written."""
    path = state_path(name)
    temp = f"{path}.{os.getpid()}.tmp"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(temp, "w", encoding="utf-8") as handle:
            json.dump(state, handle)
        os.replace(temp, path)
        return True
    except OSError:
        try:
            os.remove(temp)
        except OSError:
            pass
        return False


def token_stamp(path: str) -> Optional[float]:
    """mtime of ``path``, or None when it does not exist."""
    try:
        return os.path.getmtime(path)
    except OSError:
        return None


AGY_AUTH_MARKERS = ("authentication required", "waiting for authentication", "not logged into antigravity",
                    "visit the url to log in", "accounts.google.com/o/oauth2")


def agy_usage(binary: str) -> tuple[Optional[dict[str, Any]], bool]:
    """Run ``agy -p /usage``; returns (json, needs_sign_in).

    agy starts an interactive browser sign-in when its token cannot be
    refreshed and offers no switch to prevent it. The process is killed on the
    first sign of that; the caller then backs off so it happens at most once.
    """
    proc = spawn(command(binary, "-p", "/usage", "--output-format", "json"), with_stdin=False, merge_stderr=True)
    deadline = time.monotonic() + TIMEOUT_S
    document: Optional[dict[str, Any]] = None
    try:
        reader = LineReader(proc)
        while True:
            line = reader.next(deadline)
            if line is None:
                break
            lowered = line.lower()
            if any(marker in lowered for marker in AGY_AUTH_MARKERS):
                return None, True
            if line.lstrip().startswith("{"):
                try:
                    document = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(document, dict):
                    document = None
                    continue
                if document.get("status") == "ERROR":
                    error = str(document.get("error", "")).lower()
                    if "auth" in error or "log in" in error or "login" in error:
                        return None, True
                break
    finally:
        kill_tree(proc)
    if document is None:
        raise TimeoutError("agy did not answer")
    return document, False


def antigravity() -> Provider:
    """Antigravity quota groups from ``agy -p /usage``, with a sign-in back-off.

    State: ``{"agy_block": {"reason", "stamp", "at"}}``. A sign-in block holds
    while agy's token file is unchanged (or, with a keyring sign-in and no
    file, for six hours); any other failure holds for thirty minutes. When the
    state cannot be written, agy is not called, so the back-off cannot be lost.
    """
    binary = which("agy")
    if not binary:
        return failure("agy", "Antigravity", "agy not installed")
    stamp = token_stamp(agy_token_path())
    state = load_state()
    block = state.get("agy_block") or {}
    now = time.time()
    if block.get("reason") == "signin":
        if stamp == block.get("stamp") and (stamp is not None or now - (number(block.get("at")) or 0) < AGY_SIGNIN_RETRY_S):
            return failure("agy", "Antigravity", "Sign in: run agy")
    elif block.get("reason") == "error" and now - (number(block.get("at")) or 0) < AGY_RETRY_S:
        return failure("agy", "Antigravity", "agy failed; retrying later")
    # Claim the attempt first: a crash or a concurrent helper still sees a block.
    state["agy_block"] = {"reason": "error", "stamp": stamp, "at": now}
    if not save_state(state):
        return failure("agy", "Antigravity", "Can't save agy back-off state")
    try:
        data, needs_sign_in = agy_usage(binary)
    except (OSError, subprocess.SubprocessError, TimeoutError):
        return failure("agy", "Antigravity", "agy failed; retrying later")
    if needs_sign_in:
        state["agy_block"] = {"reason": "signin", "stamp": stamp, "at": now}
        save_state(state)
        return failure("agy", "Antigravity", "Sign in: run agy")
    result = parse_antigravity(data or {})
    if (data or {}).get("status") == "ERROR":
        # Keep the 30-minute claim written above.
        return failure("agy", "Antigravity", "agy failed; retrying later")
    if not result["ok"]:
        return result  # e.g. an API-key sign-in has no quota; the claim stays
    state.pop("agy_block", None)
    save_state(state)
    return result



# --- Antigravity profiles (one Google account each, see scripts/agy-profiles) ---

AGY_PROFILE_DIR = os.path.join(HOME, ".agy-profiles")
# The person's own settings, kept out of the repository: <app-home>/workbench.json
# (this file is <app-home>/mods/workbench-usage/usage.py).
CONFIG_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "workbench.json")


def agy_accounts(path: str = CONFIG_PATH) -> list[str]:
    """Antigravity account names from workbench.json (``antigravityAccounts``).

    Returns an empty list when the file is missing or has none: Antigravity is
    then read as one account.
    """
    try:
        with open(path, encoding="utf-8") as handle:
            names = json.load(handle).get("antigravityAccounts") or []
    except (OSError, ValueError, AttributeError):
        return []
    return [n for n in names if isinstance(n, str) and re.fullmatch(r"[\w.-]+", n)]


def agy_profile(name: str) -> Provider:
    """Usage for one Antigravity account.

    agy holds one session at a time, so only the active profile is read live;
    the others show the last reading taken while they were active.
    """
    pid, title = f"agy-{name}", f"Antigravity · {name}"
    cache_path = os.path.join(AGY_PROFILE_DIR, f"usage-{name}.json")
    try:
        with open(os.path.join(AGY_PROFILE_DIR, "active"), encoding="utf-8") as handle:
            active = handle.read().strip()
    except OSError:
        active = ""
    def last_reading(note: str) -> Optional[Provider]:
        try:
            with open(cache_path, encoding="utf-8") as handle:
                cached = json.load(handle)
            result = dict(cached["provider"])
            result["id"], result["name"] = pid, title
            result["notes"] = [f"Last read {clock(float(cached['at']))} · {note}"] + list(result.get("notes") or [])
            return result
        except (OSError, ValueError, KeyError, TypeError):
            return None

    if name == active:
        result = antigravity()
        result["id"], result["name"] = pid, title
        if result.get("ok"):
            try:
                os.makedirs(AGY_PROFILE_DIR, exist_ok=True)
                with open(cache_path, "w", encoding="utf-8") as handle:
                    json.dump({"at": time.time(), "provider": result}, handle)
            except OSError:
                pass
            return result
        # A failed or backed-off refresh (no network, agy busy) keeps the last good reading.
        return last_reading(f"couldn't refresh: {result.get('error') or 'error'}") or result
    return last_reading("account not active") or failure(pid, title, f"Open Antigravity · {name} once")


# --- main ------------------------------------------------------------------


def main() -> int:
    """Collect every provider in parallel and print the JSON document."""
    prepare_environment()
    accounts = agy_accounts()
    collectors: list[tuple[str, str, Callable[[], Provider]]] = [("claude", "Claude", claude)]
    if accounts:
        collectors += [(f"agy-{n}", f"Antigravity · {n}", lambda n=n: agy_profile(n)) for n in accounts]
    else:
        collectors.append(("agy", "Antigravity", antigravity))
    pool = ThreadPoolExecutor(max_workers=len(collectors))
    futures = [pool.submit(fn) for _, _, fn in collectors]
    wait(futures, timeout=TIMEOUT_S + 15)
    providers = []
    for (pid, name, _), future in zip(collectors, futures):
        if not future.done():
            providers.append(failure(pid, name, "Timed out"))
            continue
        try:
            providers.append(future.result())
        except Exception:  # noqa: BLE001 - one provider must never break the others
            providers.append(failure(pid, name, "Unexpected error"))
    json.dump({"fetched_at": time.time(), "providers": providers}, sys.stdout)
    sys.stdout.flush()
    pool.shutdown(wait=False, cancel_futures=True)
    return 0


if __name__ == "__main__":
    code = main()
    # Don't wait for a stuck worker thread; every child was already bounded.
    os._exit(code)

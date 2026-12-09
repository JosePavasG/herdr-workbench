#!/usr/bin/env python3
"""Serial port bridge for the Herdr Serial tab (workbench-serial).

    serial_bridge.py --list               print the ports as JSON and exit
    serial_bridge.py --dir SESSION_DIR    run a session in that folder

The tab and this process talk through files in SESSION_DIR, so a recording keeps
going while the tab or the window is closed:

    cmd/*.json   commands from the tab, handled in name order and deleted
    state.json   connection state, counters and settings (written atomically)
    live.jsonl   lines received and sent, one JSON object per line, only appended to;
                 rewritten with the last TAIL_MAX lines when it passes LIVE_MAX lines
                 (state.json "gen" goes up), so the disk only gets the new data
    alive        touched by the tab; without it for HEARTBEAT_S the session ends,
                 unless it is recording

Commands: connect {port, baud, bytesize, parity, stopbits, flow, dtr, rts},
disconnect, send {text, ending, hex}, write {data} (keys typed in the terminal, sent
as they are and not logged: the device echoes them), ctrl {key}, signals {dtr, rts},
reset, record {on, folder}, clear, quit.

Received bytes go through LineTerm, a terminal for the current line: colours, \b,
ESC[K and cursor moves are applied the way a terminal (and Pymakr) shows them, so a
MicroPython prompt with the text being typed and edited is one live line. It is
published in state.json "cur" until a newline commits it to live.jsonl. A port that disappears (a board resetting or unplugged) is reopened
automatically until "disconnect".
"""

from __future__ import annotations

import argparse
import codecs
import json
import os
import re
import sys
import time
from datetime import datetime

try:
    import serial
    from serial.tools import list_ports
except ImportError:  # reported to the tab through state.json / --list
    serial = None
    list_ports = None

TAIL_MAX = 1500   # lines kept in memory and shown by the tab when not recording
LIVE_MAX = 3000   # live.jsonl is cut back to TAIL_MAX lines past this
LINE_MAX = 600
FLUSH_S = 0.08  # how often new lines are appended to live.jsonl while data arrives
HEARTBEAT_S = 30
IDLE_RESTAMP_S = 0.5  # a line idle this long takes the time of the bytes that continue it
RETRY_S = 0.7
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07")
SGR = re.compile(r"\x1b\[([0-9;]*)m")


def xterm256(n: int) -> str:
    """An xterm 256-colour index as a palette name (a0..a15) or #rrggbb."""
    if n < 16:
        return f"a{n}"
    if n < 232:
        n -= 16
        level = [0, 95, 135, 175, 215, 255]
        return "#%02x%02x%02x" % (level[n // 36], level[n // 6 % 6], level[n % 6])
    g = 8 + (n - 232) * 10
    return "#%02x%02x%02x" % (g, g, g)


def segments(text: str) -> list | None:
    """Colour runs of a line with SGR codes: [[text, fg, bold, dim], ...]; None without any.

    fg is "a0".."a15" (the theme's ANSI palette), "#rrggbb" (true colour) or "".
    Other escape sequences are dropped; the style resets at the end of each line.
    """
    if "\x1b[" not in text:
        return None
    out: list = []
    fg, bold, dim = "", False, False
    pos = 0
    for m in SGR.finditer(text):
        chunk = ANSI.sub("", text[pos:m.start()])
        if chunk:
            out.append([chunk, fg, bold, dim])
        pos = m.end()
        codes = [int(c) if c else 0 for c in m.group(1).split(";")]
        i = 0
        while i < len(codes):
            c = codes[i]
            if c == 0:
                fg, bold, dim = "", False, False
            elif c == 1:
                bold = True
            elif c == 2:
                dim = True
            elif c == 22:
                bold = dim = False
            elif 30 <= c <= 37:
                fg = f"a{c - 30}"
            elif 90 <= c <= 97:
                fg = f"a{c - 82}"
            elif c == 39:
                fg = ""
            elif c == 38 and i + 1 < len(codes):
                if codes[i + 1] == 5 and i + 2 < len(codes):
                    fg = xterm256(codes[i + 2])
                    i += 2
                elif codes[i + 1] == 2 and i + 4 < len(codes):
                    fg = "#%02x%02x%02x" % tuple(max(0, min(255, v)) for v in codes[i + 2:i + 5])
                    i += 4
            elif c == 48 and i + 1 < len(codes):
                i += 2 if codes[i + 1] == 5 else 4 if codes[i + 1] == 2 else 0  # backgrounds are ignored
            i += 1
    chunk = ANSI.sub("", text[pos:])
    if chunk:
        out.append([chunk, fg, bold, dim])
    return [[("".join(ch for ch in t if ch >= " ")), f, b, d] for t, f, b, d in out] or None
class LineTerm:
    """Just enough of a terminal for a serial console, one line at a time.

    feed(bytes) applies printable text, SGR colours, \b, \t, ESC[K / ESC[2K and the
    cursor moves ESC[nC, ESC[nD and ESC[nG to the current line, and returns the lines
    a newline finished as (cells, raw, t). CR LF is one line end. A lone \r returns to
    the start of the line (a progress counter rewrites itself) once the device has
    shown it ends lines with \n; until then it ends a line, for devices that use CR
    only. Other escape sequences are dropped.
    A cell is [char, fg, bold, dim, bg], fg and bg as in segments() ("" = default).
    """

    def __init__(self) -> None:
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.style = ["", False, False, ""]
        self.esc = ""
        self.cr = False          # a \r waits to see whether \n follows
        self.lf = False          # the device ends lines with \n
        self.last = 0.0          # when the last byte came
        self.clear()

    def clear(self) -> None:
        self.cells: list = []
        self.col = 0
        self.raw = b""
        self.t = 0.0

    def feed(self, data: bytes, now: float) -> list:
        done: list = []
        # A line's time is when its first byte came, unless it then sat idle (a prompt
        # waiting for typing): the time moves to when the line goes on.
        if not self.cells and not self.raw or now - self.last > IDLE_RESTAMP_S:
            self.t = now
        self.last = now
        for ch in self.decoder.decode(data):
            if self.cr:
                self.cr = False
                if ch == "\n" or not self.lf:
                    done.append(self.commit(now))
                    if ch == "\n":
                        self.lf = True
                        continue
                else:
                    self.col = 0
            if ch != "\n":
                self.raw += ch.encode("utf-8", "replace")
            if self.esc:
                self.escape(ch)
                continue
            if ch == "\n":
                self.lf = True
                done.append(self.commit(now))
            elif ch == "\r":
                self.cr = True
            elif ch == "\x1b":
                self.esc = ch
            elif ch in ("\b", "\x7f"):
                self.col = max(0, self.col - 1)
            elif ch == "\t":
                self.put(" " * (8 - self.col % 8))
            elif ch >= " ":
                self.put(ch)
                if len(self.cells) >= LINE_MAX:
                    done.append(self.commit(now))
        return done

    def commit(self, now: float) -> tuple:
        line = (self.cells, self.raw, self.t or now)
        self.clear()
        self.t = now
        return line

    def put(self, text: str) -> None:
        for ch in text:
            cell = [ch, *self.style]
            if self.col < len(self.cells):
                self.cells[self.col] = cell
            else:
                self.cells.extend([[" ", "", False, False, ""]] * (self.col - len(self.cells)))
                self.cells.append(cell)
            self.col += 1

    def escape(self, ch: str) -> None:
        self.esc += ch
        e = self.esc
        if len(e) == 2 and ch not in "[]":
            self.esc = ""                       # a two-byte escape (ESC 7, ESC c...): dropped
        elif e[1] == "]":
            if ch == "\x07" or e.endswith("\x1b\\") or len(e) > 200:
                self.esc = ""                   # OSC (window title): dropped
        elif len(e) > 2 and "@" <= ch <= "~":
            self.esc = ""
            self.csi(e[2:-1], ch)
        elif len(e) > 40:
            self.esc = ""

    def csi(self, params: str, final: str) -> None:
        nums = [int(x) if x.isdigit() else 0 for x in params.lstrip("?").split(";")] if params else []
        n = max(1, nums[0]) if nums else 1
        if final == "m":
            self.style = self.merge(nums or [0])
        elif final == "K":
            mode = nums[0] if nums else 0
            if mode == 0:
                del self.cells[self.col:]
            elif mode == 1:
                for i in range(min(self.col + 1, len(self.cells))):
                    self.cells[i] = [" ", "", False, False, ""]
            else:
                self.cells = []
        elif final == "D":
            self.col = max(0, self.col - n)
        elif final == "C":
            self.col += n
        elif final == "G":
            self.col = n - 1
        elif final == "J" and (nums[:1] == [2] or nums[:1] == [3]):
            self.cells, self.col = [], 0

    def merge(self, codes: list) -> list:
        """The current style with SGR codes applied (the same rules as segments(), plus
        backgrounds and reverse video, which a badge like " OK " uses)."""
        fg, bold, dim, bg = self.style
        i = 0
        while i < len(codes):
            c = codes[i]
            if c == 0:
                fg, bold, dim, bg = "", False, False, ""
            elif c == 1:
                bold = True
            elif c == 2:
                dim = True
            elif c == 7:
                fg, bg = bg or "a0", fg or "a7"
            elif c == 22:
                bold = dim = False
            elif 30 <= c <= 37:
                fg = f"a{c - 30}"
            elif 90 <= c <= 97:
                fg = f"a{c - 82}"
            elif c == 39:
                fg = ""
            elif 40 <= c <= 47:
                bg = f"a{c - 40}"
            elif 100 <= c <= 107:
                bg = f"a{c - 92}"
            elif c == 49:
                bg = ""
            elif c in (38, 48) and i + 1 < len(codes):
                color = ""
                if codes[i + 1] == 5 and i + 2 < len(codes):
                    color = xterm256(codes[i + 2])
                    i += 2
                elif codes[i + 1] == 2 and i + 4 < len(codes):
                    color = "#%02x%02x%02x" % tuple(max(0, min(255, v)) for v in codes[i + 2:i + 5])
                    i += 4
                if c == 38:
                    fg = color
                else:
                    bg = color
            i += 1
        return [fg, bold, dim, bg]


def runs(cells: list) -> list | None:
    """Cells as colour runs [[text, fg, bold, dim, bg], ...]; None when nothing is styled."""
    if not any(c[1] or c[2] or c[3] or c[4] for c in cells):
        return None
    out: list = []
    for ch, fg, bold, dim, bg in cells:
        if out and out[-1][1:] == [fg, bold, dim, bg]:
            out[-1][0] += ch
        else:
            out.append([ch, fg, bold, dim, bg])
    return out


ENDINGS = {"LF": b"\n", "CR": b"\r", "CRLF": b"\r\n", "None": b""}
PARITY = {"None": "N", "Even": "E", "Odd": "O", "Mark": "M", "Space": "S"}


def write_json(path: str, data) -> None:
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, path)


def ports() -> list[dict]:
    if list_ports is None:
        return []
    out = []
    for p in sorted(list_ports.comports(), key=lambda p: p.device):
        # macOS lists both tty.* and cu.*; cu.* is the one to open.
        if p.device.startswith("/dev/tty.") and sys.platform == "darwin":
            continue
        if any(x in p.device for x in ("Bluetooth", "debug-console", "wlan-debug", "bluetooth-debug")):
            continue
        out.append({
            "device": p.device,
            "description": p.description if p.description and p.description != "n/a" else "",
            "manufacturer": p.manufacturer or "",
            "vid": f"{p.vid:04X}" if p.vid is not None else "",
            "pid": f"{p.pid:04X}" if p.pid is not None else "",
            "serial": p.serial_number or "",
        })
    return out


class Session:
    def __init__(self, folder: str) -> None:
        self.dir = folder
        self.cmd_dir = os.path.join(folder, "cmd")
        os.makedirs(self.cmd_dir, exist_ok=True)
        self.port = None
        self.settings: dict = {}
        self.want = False  # connected or trying to be
        self.error = ""
        self.lines: list[dict] = []
        self.pending: list[dict] = []   # lines not yet appended to live.jsonl
        self.gen = 0                    # bumped each time live.jsonl is rewritten
        self.live_count = 0
        self.seq = 0
        self.dirty = True
        self.last_flush = 0.0
        self.term = LineTerm()
        self.rx = 0
        self.tx = 0
        self.record_path = None
        self.record_file = None
        self.record_folder = ""
        self.started = time.time()
        self.connected_at = None
        self.next_try = 0.0
        # Asserted like the Arduino IDE and pyserial: native-USB boards only send with DTR on.
        self.dtr = True
        self.rts = True
        self.running = True

    # ---- output ---------------------------------------------------------
    def add(self, kind: str, data: bytes | str, t: float | None = None) -> None:
        t = t or time.time()
        if isinstance(data, bytes):
            raw = data
            decoded = data.decode("utf-8", "replace").replace("\t", "    ")
            colored = segments(decoded)
            text = ANSI.sub("", decoded)
        else:
            raw = data.encode("utf-8", "replace")
            text = data
            colored = None
        text = "".join(ch for ch in text if ch >= " " or ch == "\t")
        self.seq += 1
        line = {"n": self.seq, "t": round(t, 3), "k": kind, "s": text[:LINE_MAX]}
        if kind != "sys":
            line["h"] = raw[:LINE_MAX // 3].hex(" ")
        if colored:
            line["c"] = colored
        self.lines.append(line)
        self.pending.append(line)
        if len(self.lines) > TAIL_MAX:
            del self.lines[: len(self.lines) - TAIL_MAX]
        self.dirty = True
        if self.record_file:
            stamp = datetime.fromtimestamp(t).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
            mark = {"rx": " ", "tx": ">", "sys": "#"}[kind]
            try:
                self.record_file.write(f"{stamp} {mark} {text}\n")
                self.record_file.flush()
            except OSError as e:
                self.error = f"Recording stopped: {e}"
                self.stop_record()

    def add_line(self, cells: list, raw: bytes, t: float) -> None:
        """A line the terminal finished: its text, colours and raw bytes."""
        text = "".join(c[0] for c in cells)
        self.seq += 1
        line = {"n": self.seq, "t": round(t, 3), "k": "rx", "s": text, "h": raw[:LINE_MAX // 3].hex(" ")}
        colored = runs(cells)
        if colored:
            line["c"] = colored
        self.lines.append(line)
        self.pending.append(line)
        if len(self.lines) > TAIL_MAX:
            del self.lines[: len(self.lines) - TAIL_MAX]
        self.dirty = True
        if self.record_file:
            stamp = datetime.fromtimestamp(t).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
            try:
                self.record_file.write(f"{stamp}   {text}\n")
                self.record_file.flush()
            except OSError as e:
                self.error = f"Recording stopped: {e}"
                self.stop_record()

    def current(self) -> dict | None:
        """The line being received or typed, with the cursor column, for the tab."""
        term = self.term
        if self.port is None and not term.cells:
            return None
        return {"t": round(term.t or time.time(), 3), "s": "".join(c[0] for c in term.cells),
                "c": runs(term.cells), "x": term.col, "h": term.raw[:LINE_MAX // 3].hex(" ")}

    def state(self) -> dict:
        return {
            "cur": self.current(),
            "pid": os.getpid(),
            "running": self.running,
            "connected": self.port is not None,
            "reconnecting": self.want and self.port is None and bool(self.settings),
            "settings": self.settings,
            "error": self.error,
            "rx": self.rx,
            "tx": self.tx,
            "dtr": self.dtr,
            "rts": self.rts,
            "record": self.record_path,
            "record_bytes": self.record_file.tell() if self.record_file else 0,
            "record_folder": self.record_folder,
            "started": self.started,
            "connected_at": self.connected_at,
            "updated": time.time(),
            "seq": self.seq,
            "gen": self.gen,
            "pyserial": serial is not None,
        }

    def flush(self, force: bool = False) -> None:
        now = time.time()
        if not (self.dirty or force) or (not force and now - self.last_flush < FLUSH_S):
            return
        self.last_flush = now
        self.dirty = False
        live = os.path.join(self.dir, "live.jsonl")
        if self.pending or self.live_count == 0 and not os.path.exists(live):
            if self.live_count + len(self.pending) > LIVE_MAX or not os.path.exists(live):
                self.rewrite_live()
            else:
                with open(live, "a", encoding="utf-8") as f:
                    f.write("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in self.pending))
                self.live_count += len(self.pending)
            self.pending = []
        write_json(os.path.join(self.dir, "state.json"), self.state())

    def rewrite_live(self) -> None:
        """live.jsonl from scratch with the lines in memory (the last TAIL_MAX)."""
        path = os.path.join(self.dir, "live.jsonl")
        tmp = f"{path}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in self.lines))
        os.replace(tmp, path)
        self.live_count = len(self.lines)
        self.gen += 1

    # ---- port -----------------------------------------------------------
    def open(self) -> None:
        s = self.settings
        flow = s.get("flow", "None")
        port = serial.Serial()
        port.port = s["port"]
        port.baudrate = int(s.get("baud", 115200))
        port.bytesize = int(s.get("bytesize", 8))
        port.parity = PARITY.get(s.get("parity", "None"), "N")
        port.stopbits = float(s.get("stopbits", 1)) if s.get("stopbits") == 1.5 else int(s.get("stopbits", 1))
        port.rtscts = flow == "RTS/CTS"
        port.xonxoff = flow == "XON/XOFF"
        port.timeout = 0
        port.write_timeout = 1
        # macOS and Linux let several programs open one port at once, each then getting part
        # of the bytes. Locked, a second tab or program gets a clear "in use" instead.
        port.exclusive = True
        # Set before opening, as chosen in the tab (both on by default, like the Arduino IDE).
        port.dtr = self.dtr
        port.rts = self.rts
        port.open()
        self.port = port
        self.connected_at = time.time()
        self.error = ""

    def close(self) -> None:
        if self.port is not None:
            try:
                self.port.close()
            except Exception:  # noqa: BLE001
                pass
        self.port = None
        self.connected_at = None

    def try_open(self, first: bool = False) -> None:
        try:
            self.open()
            s = self.settings
            self.add("sys", f"Connected to {s['port']} at {s.get('baud', 115200)} baud" if first
                     else f"Reconnected to {s['port']}")
        except Exception as e:  # noqa: BLE001
            msg = str(e).split(": ", 1)[-1] if "could not open port" in str(e) else str(e)
            if "exclusively lock" in str(e):
                msg = "it's in use by another tab or program"
            if first:
                port = self.settings.get("port")
                if not os.path.exists(port or ""):
                    self.add("sys", f"{port} isn't plugged in. It connects as soon as it appears…")
                else:
                    self.add("sys", f"Can't open {port}: {msg}. Retrying…")
            self.error = msg
            self.next_try = time.time() + RETRY_S
        self.dirty = True

    def lost(self, e: Exception) -> None:
        self.end_partial()
        self.close()
        self.add("sys", f"Port lost ({e}). Waiting for it to come back…")
        self.error = str(e)
        self.next_try = time.time() + RETRY_S

    def end_partial(self) -> None:
        """Commits the line in progress (before a system line, or when the port closes)."""
        if self.term.cells:
            self.add_line(*self.term.commit(time.time()))
        self.term.clear()

    def read(self) -> bool:
        if self.port is None:
            return False
        try:
            n = self.port.in_waiting
            data = self.port.read(n or 1) if n or sys.platform == "win32" else self.port.read(4096)
        except Exception as e:  # noqa: BLE001
            self.lost(e)
            return False
        if not data:
            return False
        self.rx += len(data)
        for line in self.term.feed(data, time.time()):
            self.add_line(*line)
        self.dirty = True
        return True

    # ---- recording ------------------------------------------------------
    def start_record(self, folder: str) -> None:
        self.stop_record()
        folder = os.path.expanduser(folder or "~/Documents/Herdr Serial Logs")
        try:
            os.makedirs(folder, exist_ok=True)
            name = os.path.basename(self.settings.get("port") or "serial").replace(":", "")
            path = os.path.join(folder, f"{name}_{datetime.now().strftime('%Y-%m-%d_%H-%M-%S')}.log")
            self.record_file = open(path, "a", encoding="utf-8", buffering=1)
            self.record_path = path
            self.record_folder = folder
            self.record_file.write(f"# Herdr serial log · {self.settings.get('port')} · "
                                   f"{self.settings.get('baud')} baud · started {datetime.now():%Y-%m-%d %H:%M:%S}\n")
            self.add("sys", f"Recording to {path}")
        except OSError as e:
            self.error = f"Can't record: {e}"
            self.record_file = None
            self.record_path = None

    def stop_record(self) -> None:
        if self.record_file:
            path = self.record_path
            try:
                self.record_file.close()
            except OSError:
                pass
            self.record_file = None
            self.record_path = None
            self.add("sys", f"Recording saved: {path}")

    # ---- commands -------------------------------------------------------
    def handle(self, cmd: dict) -> None:
        op = cmd.get("op")
        if op == "connect":
            if serial is None:
                self.error = "pyserial isn't installed for this Python"
                return
            self.close()
            self.settings = {k: cmd[k] for k in ("port", "baud", "bytesize", "parity", "stopbits", "flow") if k in cmd}
            self.dtr = bool(cmd.get("dtr", True))
            self.rts = bool(cmd.get("rts", True))
            self.want = True
            self.try_open(first=True)
        elif op == "disconnect":
            self.want = False
            self.end_partial()
            if self.port is not None:
                self.add("sys", "Disconnected")
            self.close()
            self.error = ""
        elif op == "send":
            self.send(cmd)
        elif op == "write":
            self.write_keys(str(cmd.get("data", "")))
        elif op == "ctrl":
            self.send_ctrl(str(cmd.get("key", "")))
        elif op == "signals":
            self.dtr = bool(cmd.get("dtr", self.dtr))
            self.rts = bool(cmd.get("rts", self.rts))
            if self.port is not None:
                try:
                    self.port.dtr = self.dtr
                    self.port.rts = self.rts
                except Exception as e:  # noqa: BLE001
                    self.error = str(e)
        elif op == "reset":
            # The usual auto-reset circuit (ESP32/ESP8266/Arduino): pulse EN through RTS/DTR.
            if self.port is not None:
                try:
                    self.port.dtr = False
                    self.port.rts = True
                    time.sleep(0.12)
                    self.port.rts = False
                    self.port.dtr = self.dtr
                    self.add("sys", "Reset pulse sent (RTS)")
                except Exception as e:  # noqa: BLE001
                    self.error = str(e)
        elif op == "record":
            if cmd.get("on"):
                self.start_record(cmd.get("folder") or self.record_folder)
            else:
                self.stop_record()
        elif op == "clear":
            self.lines = []
            self.pending = []
            self.rewrite_live()
        elif op == "quit":
            self.running = False
        self.dirty = True

    def send(self, cmd: dict) -> None:
        if self.port is None:
            self.error = "Not connected"
            return
        text = cmd.get("text", "")
        try:
            if cmd.get("hex"):
                data = bytes.fromhex(re.sub(r"[^0-9a-fA-F]", "", text))
            else:
                # A pasted block goes out line by line, each with the line ending.
                end = ENDINGS.get(cmd.get("ending", "LF"), b"\n")
                data = b"".join(line.encode("utf-8") + end for line in text.splitlines() or [""])
        except ValueError:
            self.error = "Invalid hex"
            return
        try:
            # No flush(): tcdrain can wait forever (flow control held, nobody reading).
            self.port.write(data)
        except Exception as e:  # noqa: BLE001
            self.lost(e)
            return
        self.tx += len(data)
        self.add("tx", data.rstrip(b"\r\n") if not cmd.get("hex") else data)

    def write_keys(self, data: str) -> None:
        """Keys typed in the terminal, as they are. Not logged: the device echoes them."""
        if self.port is None:
            self.error = "Not connected"
            return
        raw = data.encode("utf-8")
        try:
            self.port.write(raw)
        except Exception as e:  # noqa: BLE001
            self.lost(e)
            return
        self.tx += len(raw)
        self.dirty = True

    def send_ctrl(self, key: str) -> None:
        """One control byte, like a terminal's Ctrl+<key>: Ctrl+C (0x03) interrupts a
        MicroPython program and leaves it at the >>> prompt, Ctrl+D (0x04) soft-resets it."""
        if self.port is None:
            self.error = "Not connected"
            return
        if len(key) != 1 or not key.isalpha():
            return
        byte = bytes([ord(key.upper()) - 64])
        try:
            self.port.write(byte)
        except Exception as e:  # noqa: BLE001
            self.lost(e)
            return
        self.tx += 1
        self.dirty = True

    def commands(self) -> None:
        try:
            names = sorted(n for n in os.listdir(self.cmd_dir) if n.endswith(".json"))
        except OSError:
            return
        for name in names:
            path = os.path.join(self.cmd_dir, name)
            try:
                with open(path, encoding="utf-8") as f:
                    cmd = json.load(f)
            except (OSError, ValueError):
                cmd = None
            try:
                os.remove(path)
            except OSError:
                pass
            if isinstance(cmd, dict):
                self.handle(cmd)

    def abandoned(self) -> bool:
        if self.record_file:
            return False
        try:
            return time.time() - os.path.getmtime(os.path.join(self.dir, "alive")) > HEARTBEAT_S
        except OSError:
            return time.time() - self.started > HEARTBEAT_S

    def run(self) -> None:
        self.flush(force=True)
        last_check = 0.0
        while self.running:
            self.commands()
            if self.want and self.port is None and self.settings and time.time() >= self.next_try:
                self.try_open()
            busy = self.read()
            self.flush()
            now = time.time()
            if now - last_check > 2:
                last_check = now
                self.dirty = True  # keeps state.json's "updated" fresh: the tab sees we're alive
                if self.abandoned():
                    self.add("sys", "Tab closed: session ended")
                    break
            if not busy:
                time.sleep(0.01 if self.port is not None else 0.05)
        self.end_partial()
        self.stop_record()
        self.close()
        self.want = False   # an ended session is not "waiting to reconnect"
        self.running = False
        self.flush(force=True)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--dir")
    a = ap.parse_args()
    if a.list:
        print(json.dumps({"pyserial": serial is not None, "ports": ports()}))
        return
    if not a.dir:
        ap.error("--dir is required")
    Session(a.dir).run()


if __name__ == "__main__":
    main()

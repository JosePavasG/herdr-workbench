#!/usr/bin/env python3
"""Serial port bridge for the Herdr Serial tab (workbench-serial).

    serial_bridge.py --list               print the ports as JSON and exit
    serial_bridge.py --dir SESSION_DIR    run a session in that folder

The tab and this process talk through files in SESSION_DIR, so a recording keeps
going while the tab or the window is closed:

    cmd/*.json   commands from the tab, handled in name order and deleted
    state.json   connection state, counters and settings (written atomically)
    tail.json    the last lines received and sent, for the tab to show
    alive        touched by the tab; without it for HEARTBEAT_S the session ends,
                 unless it is recording

Commands: connect {port, baud, bytesize, parity, stopbits, flow, dtr, rts},
disconnect, send {text, ending, hex}, signals {dtr, rts}, reset, record {on, folder},
clear, quit. A port that disappears (a board resetting or unplugged) is reopened
automatically until "disconnect".
"""

from __future__ import annotations

import argparse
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

TAIL_MAX = 1500
LINE_MAX = 600
FLUSH_S = 0.08  # how often tail.json is rewritten while data arrives
PARTIAL_S = 0.15  # a line without a newline is shown after this much silence
HEARTBEAT_S = 30
RETRY_S = 0.7
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07")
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
        self.seq = 0
        self.dirty = True
        self.last_flush = 0.0
        self.partial = b""
        self.partial_t = 0.0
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
            text = ANSI.sub("", data.decode("utf-8", "replace")).replace("\t", "    ")
        else:
            raw = data.encode("utf-8", "replace")
            text = data
        text = "".join(ch for ch in text if ch >= " " or ch == "\t")
        self.seq += 1
        line = {"n": self.seq, "t": round(t, 3), "k": kind, "s": text[:LINE_MAX]}
        if kind != "sys":
            line["h"] = raw[:LINE_MAX // 3].hex(" ")
        self.lines.append(line)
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
                self.error = f"Grabación detenida: {e}"
                self.stop_record()

    def state(self) -> dict:
        return {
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
            "pyserial": serial is not None,
        }

    def flush(self, force: bool = False) -> None:
        now = time.time()
        if not (self.dirty or force) or (not force and now - self.last_flush < FLUSH_S):
            return
        self.last_flush = now
        self.dirty = False
        write_json(os.path.join(self.dir, "tail.json"), {"seq": self.seq, "lines": self.lines})
        write_json(os.path.join(self.dir, "state.json"), self.state())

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
            self.add("sys", f"Conectado a {s['port']} a {s.get('baud', 115200)} baudios" if first
                     else f"Reconectado a {s['port']}")
        except Exception as e:  # noqa: BLE001
            msg = str(e).split(": ", 1)[-1] if "could not open port" in str(e) else str(e)
            if first:
                self.add("sys", f"No se pudo abrir {self.settings.get('port')}: {msg}. Reintentando…")
            self.error = msg
            self.next_try = time.time() + RETRY_S
        self.dirty = True

    def lost(self, e: Exception) -> None:
        self.end_partial()
        self.close()
        self.add("sys", f"Se perdió el puerto ({e}). Esperando a que vuelva…")
        self.error = str(e)
        self.next_try = time.time() + RETRY_S

    def end_partial(self) -> None:
        if self.partial:
            self.add("rx", self.partial, self.partial_t)
            self.partial = b""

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
            if self.partial and time.time() - self.partial_t > PARTIAL_S:
                self.end_partial()
            return False
        self.rx += len(data)
        now = time.time()
        buf = self.partial + data
        if not self.partial:
            self.partial_t = now
        # Lines end at \n, \r\n or a lone \r.
        parts = re.split(rb"\r\n|\n|\r(?!$)", buf)
        for chunk in parts[:-1]:
            self.add("rx", chunk, self.partial_t)
            self.partial_t = now
        rest = parts[-1]
        if rest.endswith(b"\r"):
            rest = rest[:-1]
        self.partial = rest
        if not rest:
            self.partial_t = now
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
            self.add("sys", f"Grabando en {path}")
        except OSError as e:
            self.error = f"No se pudo grabar: {e}"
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
            self.add("sys", f"Grabación guardada: {path}")

    # ---- commands -------------------------------------------------------
    def handle(self, cmd: dict) -> None:
        op = cmd.get("op")
        if op == "connect":
            if serial is None:
                self.error = "pyserial no está instalado para este Python"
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
                self.add("sys", "Desconectado")
            self.close()
            self.error = ""
        elif op == "send":
            self.send(cmd)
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
                    self.add("sys", "Pulso de reset enviado (RTS)")
                except Exception as e:  # noqa: BLE001
                    self.error = str(e)
        elif op == "record":
            if cmd.get("on"):
                self.start_record(cmd.get("folder") or self.record_folder)
            else:
                self.stop_record()
        elif op == "clear":
            self.lines = []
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
                data = text.encode("utf-8") + ENDINGS.get(cmd.get("ending", "LF"), b"\n")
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
                    self.add("sys", "Pestaña cerrada: sesión terminada")
                    break
            if not busy:
                time.sleep(0.01 if self.port is not None else 0.05)
        self.end_partial()
        self.stop_record()
        self.close()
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

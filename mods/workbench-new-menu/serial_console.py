#!/usr/bin/env python3
"""Configure and open a local serial port in a Herdr terminal."""
from __future__ import annotations

from collections.abc import Sequence
from contextlib import ExitStack
from dataclasses import dataclass, field
from datetime import datetime
import json
from pathlib import Path
import os
import re
import shutil
import subprocess
import sys
import tempfile

if sys.platform != "win32":
    import curses


@dataclass
class Settings:
    port: Path | None = None
    baud: int = 115200
    data_bits: int = 8
    parity: str = "None"
    stop_bits: int = 1
    flow: str = "None"
    line_ending: str = "LF"
    theme: str = "Herdr"
    record: bool = False
    folder: Path = field(default_factory=lambda: Path.home() / "Documents" / "Herdr Serial Logs")


CHOICES = {
    "data_bits": (8, 7, 6, 5),
    "parity": ("None", "Even", "Odd"),
    "stop_bits": (1, 2),
    "flow": ("None", "RTS/CTS", "XON/XOFF"),
    "line_ending": ("LF", "CR", "CRLF"),
    "theme": ("Herdr", "Dark", "Light"),
    "record": (False, True),
}


def available_ports(dev: Path = Path("/dev"), platform: str = sys.platform) -> list[Path]:
    if platform == "darwin":
        patterns = ("cu.*",)
        internal = {"cu.Bluetooth-Incoming-Port", "cu.bluetooth-debug", "cu.debug-console", "cu.wlan-debug"}
    else:
        patterns = ("ttyUSB*", "ttyACM*", "ttyS*", "ttyAMA*", "ttyTHS*")
        internal = set()
    return sorted({path for pattern in patterns for path in dev.glob(pattern)
                   if path.name not in internal and path.is_char_device()})


def find_picocom() -> str | None:
    # Herdr's core runs with a minimal PATH, so also look where a user-level build lands.
    return (shutil.which("picocom") or shutil.which("/opt/homebrew/bin/picocom")
            or shutil.which("/usr/local/bin/picocom")
            or shutil.which(str(Path.home() / ".local/bin/picocom")))


def port_in_use(port: Path) -> bool:
    lsof = shutil.which("lsof") or shutil.which("/usr/sbin/lsof")
    if lsof is None:
        return False  # picocom still takes its regular port lock.
    paths = [port]
    if port.name.startswith("cu."):
        paths.append(port.with_name("tty." + port.name[3:]))
    try:
        result = subprocess.run([lsof, "-t", *paths], capture_output=True, text=True, timeout=4)
    except (OSError, subprocess.TimeoutExpired):
        return False
    # lsof can print an owner and still exit 1 if the other alias is unused.
    return any(line.isdecimal() for line in result.stdout.splitlines())


def picocom_args(program: str, settings: Settings, log: Path | None) -> list[str]:
    flow = {"None": "n", "RTS/CTS": "h", "XON/XOFF": "x"}
    args = [program, "--baud", str(settings.baud), "--databits", str(settings.data_bits),
            "--parity", settings.parity[0].lower(), "--stopbits", str(settings.stop_bits),
            "--flow", flow[settings.flow], "--noreset"]
    if settings.line_ending != "CR":
        args += ["--omap", "crlf" if settings.line_ending == "LF" else "crcrlf"]
    if log is not None:
        args += ["--logfile", str(log)]
    return [*args, str(settings.port)]


def osc(payload: str) -> str:
    return f"\x1b]{payload}\x1b\\"


def theme_palette(name: str) -> tuple[list[str], list[str]]:
    theme_file = Path(__file__).resolve().parents[2] / "themes" / f"workbench-{name.lower()}.json"
    palette = json.loads(theme_file.read_text(encoding="utf-8"))
    defaults = [palette[key] for key in ("foreground", "background", "cursor")]
    ansi = palette["ansi"]
    if len(ansi) != 16 or not all(re.fullmatch(r"#[0-9a-fA-F]{6}", color) for color in [*defaults, *ansi]):
        raise ValueError("Invalid serial terminal palette.")
    return defaults, ansi


def terminal_theme(name: str) -> str:
    if name == "Herdr":
        return "".join(map(osc, ("104", "110", "111", "112")))
    defaults, ansi = theme_palette(name)
    return ("".join(osc(f"{index};{color}") for index, color in enumerate(defaults, 10))
            + "".join(osc(f"4;{index};{color}") for index, color in enumerate(ansi)))


class TerminalColors:
    """Use explicit defaults while keeping the device's own ANSI colors."""

    sgr = re.compile(rb"\x1b\[([0-9:;]*)m")
    partial = re.compile(rb"\x1b(?:\[[0-9:;]{0,128})?\Z")

    def __init__(self, foreground: str, background: str, ansi: Sequence[str] = ()) -> None:
        self.fg = self.color_code(38, self.rgb(foreground))
        self.bg = self.color_code(48, self.rgb(background))
        self.ansi = [self.rgb(color) for color in ansi]
        self.background_luminance = self.luminance(self.rgb(background))
        self.background_is_default = True
        self.adjusted = {}
        self.pending = b""

    @staticmethod
    def rgb(color: str) -> tuple[int, int, int]:
        return tuple(int(color[i:i + 2], 16) for i in (1, 3, 5))

    @staticmethod
    def color_code(channel: int, rgb: tuple[int, int, int]) -> bytes:
        return f"\x1b[{channel};2;{';'.join(map(str, rgb))}m".encode()

    @staticmethod
    def luminance(rgb: tuple[int, int, int]) -> float:
        linear = [value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4
                  for value in (channel / 255 for channel in rgb)]
        return sum(value * weight for value, weight in zip(linear, (0.2126, 0.7152, 0.0722)))

    def readable(self, rgb: tuple[int, int, int]) -> tuple[int, int, int]:
        if rgb not in self.adjusted:
            target = 0 if self.background_luminance > 0.179 else 255
            for step in range(21):
                candidate = tuple(round(value + (target - value) * step / 20) for value in rgb)
                a, b = sorted((self.luminance(candidate), self.background_luminance))
                if (b + 0.05) / (a + 0.05) >= 4.5:
                    break
            if len(self.adjusted) < 512:
                self.adjusted[rgb] = candidate
            return candidate
        return self.adjusted[rgb]

    def extended_color(self, mode: bytes | None, values: list[bytes]) -> tuple[int, int, int] | None:
        if not all(value.isdigit() and len(value) <= 3 and int(value) <= 255 for value in values):
            return None
        if mode == b"2" and len(values) == 3:
            return tuple(map(int, values))
        if mode != b"5" or len(values) != 1:
            return None
        index = int(values[0])
        if index < 16:
            return self.ansi[index] if self.ansi else None
        if index >= 232:
            return (8 + (index - 232) * 10,) * 3
        index -= 16
        levels = (0, 95, 135, 175, 215, 255)
        return levels[index // 36], levels[index // 6 % 6], levels[index % 6]

    def replace(self, match: re.Match[bytes]) -> bytes:
        params = iter(match[1].split(b";"))
        default_fg = default_bg = False
        chosen = None
        use_palette = False
        for param in params:
            head, *subparams = param.split(b":")
            code = int(head or b"0") if len(head) <= 3 else -1
            if code == 0:
                default_fg = default_bg = True
                self.background_is_default = True
                chosen = None
            elif code == 39:
                default_fg = True
                chosen = None
            elif 30 <= code <= 38 or 90 <= code <= 97:
                default_fg = False
                index = code - 30 if code < 38 else code - 90 + 8
                use_palette = code != 38
                chosen = self.ansi[index] if use_palette and self.ansi else None
            elif code == 49:
                default_bg = True
                self.background_is_default = True
            elif 40 <= code <= 48 or 100 <= code <= 107:
                default_bg = False
                self.background_is_default = False
            if code in (38, 48, 58):
                if subparams:
                    mode, *values = subparams
                    if mode == b"2":
                        values = values[-3:]
                else:
                    mode = next(params, None)
                    count = 3 if mode == b"2" else 1 if mode == b"5" else 0
                    values = [next(params, b"") for _ in range(count)]
                if code == 38:
                    chosen = self.extended_color(mode, values)
                    use_palette = mode == b"5" and bool(values and len(values[0]) <= 3
                                                       and values[0].isdigit() and int(values[0]) < 16)
        foreground = self.fg if default_fg else b""
        if chosen is not None and self.background_is_default:
            readable = self.readable(chosen)
            if use_palette or readable != chosen:
                foreground = self.color_code(38, readable)
        return match[0] + foreground + (self.bg if default_bg else b"")

    def render(self, chunk: bytes) -> bytes:
        data = self.pending + chunk
        tail = self.partial.search(data)
        self.pending = tail[0] if tail else b""
        return self.sgr.sub(self.replace, data[:tail.start()] if tail else data)


def run_picocom(args: list[str], colors: TerminalColors | None) -> int:
    if colors is None:
        return subprocess.run(args).returncode
    output = sys.stdout.buffer
    # Set both colors on cells so Herdr computes contrast against the serial
    # background, even when the app's global theme has the opposite appearance.
    with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=0) as child:
        while chunk := child.stdout.read(4096):
            output.write(colors.render(chunk))
            output.flush()
        output.write(colors.pending)
        output.flush()
        return child.wait()


class Console:
    def __init__(self, *, windows: bool = sys.platform == "win32") -> None:
        self.windows = windows
        self.settings = Settings()
        self.ports = self.scan_ports()
        if len(self.ports) == 1:
            self.settings.port = self.ports[0]
        self.selected = 0
        self.message = ""

    def scan_ports(self) -> list[Path]:
        if self.windows:
            from windows_serial import available_ports as windows_ports

            return windows_ports()
        return available_ports()

    def rows(self) -> list[tuple[str, str, str]]:
        s = self.settings
        port = self.port_label(s.port) if s.port else "Select a port" if self.ports else "No serial ports found"
        if s.port and s.port not in self.ports:
            port += " (unavailable)"
        return [
            ("connect", "Connect", "Open the selected port"),
            ("port", "Port", port),
            ("baud", "Baud rate", str(s.baud)),
            ("data_bits", "Data bits", str(s.data_bits)),
            ("parity", "Parity", s.parity),
            ("stop_bits", "Stop bits", str(s.stop_bits)),
            ("flow", "Flow control", s.flow),
            ("line_ending", "Enter sends", s.line_ending),
            ("theme", "Theme", s.theme),
            ("record", "Record log", "On for next connection" if s.record else "Off"),
            ("folder", "Log folder", str(s.folder)),
        ]

    def describe_ports(self) -> dict[str, str]:
        """Device -> what it is ("CP2102N USB to UART ..."), when PySerial can tell."""
        try:
            from serial.tools.list_ports import comports
        except ImportError:
            return {}
        out = {}
        for info in comports():
            text = info.description if info.description and info.description != "n/a" else ""
            if info.manufacturer and info.manufacturer not in text:
                text = f"{info.manufacturer} {text}".strip()
            if text:
                out[str(info.device)] = text
        return out

    def port_label(self, port: Path) -> str:
        text = getattr(self, "descriptions", {}).get(str(port), "")
        return f"{port}  ·  {text}" if text else str(port)

    def refresh(self) -> None:
        self.ports = self.scan_ports()
        self.descriptions = self.describe_ports()
        if self.settings.port is None and len(self.ports) == 1:
            self.settings.port = self.ports[0]
        self.message = f"{len(self.ports)} serial port(s) found."

    def line(self, screen, y: int, text: str, style: int = 0) -> None:
        height, width = screen.getmaxyx()
        if 0 <= y < height and width > 1:
            if self.settings.theme != "Herdr" and curses.COLORS >= 256:
                style |= curses.color_pair(1)
            screen.addnstr(y, 0, text, width - 1, style)

    @staticmethod
    def mouse_row() -> int | None:
        try:
            _, _, y, _, buttons = curses.getmouse()
            return y if buttons & curses.BUTTON1_CLICKED else None
        except curses.error:
            return None

    def choose_port(self, screen) -> None:
        self.refresh()
        selected = self.ports.index(self.settings.port) if self.settings.port in self.ports else 0
        while True:
            screen.erase()
            height, _ = screen.getmaxyx()
            self.line(screen, 1, "  Select serial port", curses.A_BOLD)
            visible = min(len(self.ports), max(0, height - 6))
            start = max(0, selected - visible + 1)
            for index, port in enumerate(self.ports[start:start + visible], start):
                active = selected == index
                self.line(screen, 3 + index - start, f"  {'>' if active else ' '} {self.port_label(port)}  ",
                          curses.A_REVERSE if active else curses.A_NORMAL)
            if not self.ports:
                self.line(screen, 3, "  No serial ports found.")
            self.line(screen, 4 + visible, "  Click a port to choose it.   Keys: ↑↓ Enter   R Rescan   Esc Back")
            screen.refresh()
            key = screen.getch()
            if key in (27, ord("q"), ord("Q")):
                return
            if key in (ord("r"), ord("R")):
                self.refresh()
                selected = min(selected, max(0, len(self.ports) - 1))
            elif self.ports and key in (curses.KEY_UP, curses.KEY_DOWN):
                selected = (selected + (-1 if key == curses.KEY_UP else 1)) % len(self.ports)
            elif self.ports and key in (10, 13, curses.KEY_ENTER):
                self.settings.port = self.ports[selected]
                self.message = ""
                return
            elif key == curses.KEY_MOUSE:
                row = self.mouse_row()
                if row is not None and 3 <= row < 3 + visible:
                    self.settings.port = self.ports[start + row - 3]
                    self.message = ""
                    return

    def edit(self, screen, key: str) -> None:
        height, width = screen.getmaxyx()
        y = min(4 + len(self.rows()), height - 3)
        label = "New baud rate" if key == "baud" else "New log folder"
        prompt = f"{label} (blank keeps current): "
        screen.move(y, 0)
        screen.clrtoeol()
        self.line(screen, y, prompt, curses.A_BOLD)
        screen.move(y, min(len(prompt), width - 2))
        try:
            curses.echo()
            value = screen.getstr().decode().strip()
        except (curses.error, UnicodeError):
            self.message = "Could not read that value."
            return
        finally:
            curses.noecho()
        self.set_value(key, value)

    def set_value(self, key: str, value: str) -> None:
        if not value:
            return
        if key == "baud":
            if not value.isascii() or not value.isdecimal() or len(value) > 8 or int(value) < 1:
                self.message = "Enter a positive baud rate, for example 115200."
                return
            self.settings.baud = int(value)
        else:
            try:
                self.settings.folder = Path(value).expanduser().absolute()
            except (OSError, RuntimeError):
                self.message = "Enter a valid path to a log folder."

    def ready_to_connect(self) -> bool:
        if self.settings.port is None or self.settings.port not in self.scan_ports():
            self.refresh()
            self.message = "Select an available port before connecting. Press R to rescan."
            return False
        return True

    def cycle(self, key: str, direction: int = 1) -> None:
        values = CHOICES[key]
        old = getattr(self.settings, key)
        new = values[(values.index(old) + direction) % len(values)]
        if key == "theme":
            try:
                print("\x1b[0m" + terminal_theme(new), end="", flush=True)
            except (OSError, KeyError, TypeError, ValueError):
                self.message = "Could not read the workbench theme. Reinstall the theme files."
                return
        setattr(self.settings, key, new)

    def change(self, screen, key: str, direction: int = 1) -> bool:
        if key == "connect":
            return self.ready_to_connect()
        self.message = ""
        if key == "port":
            self.choose_port(screen)
            screen.clearok(True)
        elif key in ("baud", "folder"):
            self.edit(screen, key)
        else:
            self.cycle(key, direction)
            if key == "theme":
                screen.clearok(True)
        return False

    def choose(self, screen) -> bool:
        if curses.has_colors():
            curses.use_default_colors()
        curses.mousemask(curses.BUTTON1_CLICKED)
        while True:
            if self.settings.theme != "Herdr" and curses.COLORS >= 256:
                foreground, background = (236, 255) if self.settings.theme == "Light" else (254, 234)
                curses.init_pair(1, foreground, background)
            screen.erase()
            height, width = screen.getmaxyx()
            self.line(screen, 1, "  Serial Console", curses.A_BOLD)
            if height < 9 or width < 34:
                self.line(screen, 3, "  Resize this pane to configure the port.")
                screen.refresh()
                if screen.getch() in (ord("q"), ord("Q"), 27):
                    return False
                continue
            rows = self.rows()
            visible = min(len(rows), height - 8)
            start = max(0, self.selected - visible + 1)
            for index, (_, label, value) in enumerate(rows[start:start + visible], start):
                selected = index == self.selected
                self.line(screen, 3 + index - start, f"  {'>' if selected else ' '} {label:<14} {value}  ",
                          curses.A_REVERSE if selected else curses.A_NORMAL)
            self.line(screen, 4 + visible, self.message, curses.A_BOLD)
            self.line(screen, 5 + visible, "  Click a row to change it, click Connect to open the port.")
            self.line(screen, 6 + visible, "  Keys: ↑↓ Select   Enter/←→ Change   C Connect   R Rescan   Q Exit")
            screen.refresh()
            key = screen.getch()
            if key in (ord("q"), ord("Q"), 27):
                return False
            if key in (ord("r"), ord("R")):
                self.refresh()
            elif key in (curses.KEY_UP, curses.KEY_DOWN, 9):
                self.selected = (self.selected + (-1 if key == curses.KEY_UP else 1)) % len(rows)
            elif key in (ord("c"), ord("C")):
                if self.change(screen, "connect"):
                    return True
            elif key in (10, 13, curses.KEY_ENTER, curses.KEY_LEFT, curses.KEY_RIGHT):
                if self.change(screen, rows[self.selected][0], -1 if key == curses.KEY_LEFT else 1):
                    return True
            elif key == curses.KEY_MOUSE:
                y = self.mouse_row()
                if y is not None and 3 <= y < 3 + visible:
                    self.selected = start + y - 3
                    if self.change(screen, rows[self.selected][0]):
                        return True

    def choose_windows(self) -> bool:
        while True:
            if self.settings.theme != "Herdr":
                (foreground, background, _), ansi = theme_palette(self.settings.theme)
                colors = TerminalColors(foreground, background, ansi)
                print((colors.fg + colors.bg).decode(), end="")
            print("\x1b[2J\x1b[HSerial Console\n")
            rows = self.rows()[1:]
            for index, (_, label, value) in enumerate(rows, 1):
                print(f"  {index:2}. {label:<14} {value}")
            if self.message:
                print(f"\n{self.message}")
            action = input("\nC Connect  |  R Rescan  |  Q Exit  |  Setting number: ").strip().lower()
            if action == "q":
                return False
            if action == "r":
                self.refresh()
                continue
            if action == "c":
                if self.ready_to_connect():
                    return True
                continue
            self.message = ""
            if not action.isascii() or not action.isdecimal() or len(action) > 2 or not 1 <= int(action) <= len(rows):
                self.message = "Choose a setting number or use C, R or Q."
                continue
            key, label, _ = rows[int(action) - 1]
            if key == "port":
                self.refresh()
                if not self.ports:
                    continue
                for index, port in enumerate(self.ports, 1):
                    print(f"  {index}. {port}")
                choice = input("Port number (blank to cancel): ").strip()
                if choice.isascii() and choice.isdecimal() and len(choice) <= 4 and 1 <= int(choice) <= len(self.ports):
                    self.settings.port = self.ports[int(choice) - 1]
            elif key in ("baud", "folder"):
                self.set_value(key, input(f"New {label.lower()} (blank keeps current): ").strip())
            else:
                self.cycle(key)

    def connect(self, program: str | None) -> str:
        s = self.settings
        if s.port is None or (not self.windows and not s.port.is_char_device()):
            return "The selected port is no longer available."
        if not self.windows and port_in_use(s.port):
            return "Port in use. Close the other serial terminal or updater and try again."
        try:
            colors = None
            if s.theme != "Herdr":
                (foreground, background, _), ansi = theme_palette(s.theme)
                colors = TerminalColors(foreground, background, ansi)
        except (OSError, KeyError, TypeError, ValueError):
            return "Could not read the workbench theme. Reinstall the theme files."
        log = None
        try:
            with ExitStack() as resources:
                native = not self.windows and program is None
                if self.windows or native:
                    if self.windows:
                        import windows_serial as backend
                    else:
                        import posix_serial as backend

                    try:
                        connection = resources.enter_context(backend.open_port(s))
                    except OSError as error:
                        return f"Could not open {s.port}: {error}. Close other serial apps if the port is busy."
                if s.record:
                    s.folder.mkdir(parents=True, exist_ok=True)
                    timestamp = datetime.now().strftime("%Y%m%d-%H%M%S")
                    fd, name = tempfile.mkstemp(prefix=f"serial-{timestamp}-", suffix=".log", dir=s.folder)
                    os.close(fd)
                    log = Path(name)
                if colors is not None:
                    print((colors.fg + colors.bg).decode(), end="")
                keys = "Disconnect button above, Ctrl+], or Ctrl+A then Ctrl+Q" if self.windows or native \
                    else "Disconnect button above, or Ctrl+A then Ctrl+Q"
                print(f"\n{s.port} · {s.baud} baud | Disconnect: {keys}", flush=True)
                if log:
                    print(f"Recording: {log}", flush=True)
                if self.windows or native:
                    raw_log = resources.enter_context(log.open("ab")) if log else None
                    backend.run(connection, s.line_ending, colors, raw_log)
                    exit_code = 0
                else:
                    exit_code = run_picocom(picocom_args(program, s, log), colors)
        except (OSError, ValueError) as error:
            return f"Serial connection error: {error}"
        if exit_code:
            return "Connection ended with an error. Check the terminal scrollback for details."
        return f"Disconnected. Log saved: {log}" if log else "Disconnected. Select Connect to reopen."

    def run(self, program: str | None) -> None:
        choose = self.choose_windows if self.windows else lambda: curses.wrapper(self.choose)
        try:
            while choose():
                message = self.connect(program)
                self.refresh()
                self.message = message
        finally:
            if self.settings.theme != "Herdr":
                print("\x1b[0m" + terminal_theme("Herdr"), end="", flush=True)


def main() -> int:
    if sys.platform == "win32":
        from windows_serial import console_mode

        try:
            from serial import Serial  # Verify the pyserial dependency before opening the menu.
        except ImportError:
            print("Serial Console requires PySerial on Windows. Run `python -m pip install pyserial`, then reopen Serial.")
            return 1
        try:
            # Enable processed and virtual-terminal output for ANSI colors.
            with console_mode(sys.stdout, enable=0x0005):
                Console().run(None)
        except OSError as error:
            print(f"Could not start the Windows serial console: {error}", file=sys.stderr)
            return 1
        return 0
    # picocom when installed; otherwise the native PySerial transport (posix_serial).
    program = find_picocom()
    if program is None:
        from posix_serial import available

        if not available():
            print("Serial Console needs PySerial (`python3 -m pip install --user pyserial`) or picocom")
            print("(`brew install picocom`), then reopen Serial Terminal from the + menu.")
            return 1
    Console().run(program)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (EOFError, KeyboardInterrupt):
        pass

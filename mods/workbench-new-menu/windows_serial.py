"""Windows serial transport for a Herdr ConPTY terminal."""
from __future__ import annotations

from codecs import getincrementaldecoder
from contextlib import contextmanager
from pathlib import Path
import sys


def available_ports() -> list[Path]:
    from serial.tools.list_ports import comports

    return [Path(info.device) for info in sorted(comports())]


def open_port(settings):
    from serial import Serial

    connection = Serial(baudrate=settings.baud, bytesize=settings.data_bits,
                        parity=settings.parity[0], stopbits=settings.stop_bits,
                        rtscts=settings.flow == "RTS/CTS", xonxoff=settings.flow == "XON/XOFF",
                        timeout=0.04, write_timeout=2)
    connection.port = str(settings.port)
    connection.dtr = False
    if not connection.rtscts:
        connection.rts = False
    # The Win32 pySerial backend opens the COM port with exclusive access.
    connection.open()
    return connection


@contextmanager
def console_mode(stream, *, enable: int = 0, disable: int = 0):
    import ctypes
    from ctypes import wintypes
    import msvcrt

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    get_mode = kernel.GetConsoleMode
    get_mode.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    set_mode = kernel.SetConsoleMode
    set_mode.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    handle = msvcrt.get_osfhandle(stream.fileno())
    original = wintypes.DWORD()
    if not get_mode(handle, ctypes.byref(original)):
        raise ctypes.WinError(ctypes.get_last_error())
    updated = (original.value | enable) & ~disable
    if not set_mode(handle, updated):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        yield
    finally:
        set_mode(handle, original.value)


# Windows CRT returns an extended key as a prefix followed by its scan code.
NAV_KEYS = {
    "H": "\x1b[A", "P": "\x1b[B", "K": "\x1b[D", "M": "\x1b[C",
    "G": "\x1b[H", "O": "\x1b[F", "R": "\x1b[2~", "S": "\x1b[3~",
    "I": "\x1b[5~", "Q": "\x1b[6~",
}


def read_key() -> str | None:
    import msvcrt

    if not msvcrt.kbhit():
        return None
    key = msvcrt.getwch()
    if key in ("\x00", "\xe0"):
        return NAV_KEYS.get(msvcrt.getwch(), "")
    return key


def transfer(connection, line_ending: str, output, *, key_reader, colors=None, log=None) -> None:
    """Forward characters and bytes until the disconnect shortcut is read."""
    decode = getincrementaldecoder("utf-8")(errors="replace")
    enter = {"LF": b"\n", "CR": b"\r", "CRLF": b"\r\n"}[line_ending]
    escape = False
    try:
        while True:
            # Bound each input batch so pasted text cannot starve incoming bytes.
            for _ in range(32):
                key = key_reader()
                if key is None:
                    break
                if escape:
                    escape = False
                    if key == "\x11":
                        return
                    if key == "\x01":
                        connection.write(b"\x01")
                        continue
                    connection.write(b"\x01")
                if key == "\x1d":  # Ctrl+]: disconnect in one keystroke
                    return
                if key == "\x01":
                    escape = True
                elif key:
                    connection.write(enter if key == "\r" else key.encode("utf-8", errors="replace"))
            received = connection.read(max(1, min(4096, connection.in_waiting)))
            if received:
                if log is not None:
                    log.write(received)
                    log.flush()
                output.write(decode.decode(colors.render(received) if colors else received))
                output.flush()
    finally:
        output.write(decode.decode(colors.pending if colors else b"", final=True))
        output.flush()


def run(connection, line_ending: str, colors=None, log=None) -> None:
    # Disable processed, line and echo input so Ctrl+A and Ctrl+Q reach us.
    with console_mode(sys.stdin, disable=0x0007):
        # The device already supplies the line endings. Do not expand \r\n to \r\r\n.
        sys.stdout.reconfigure(newline="\n")
        try:
            transfer(connection, line_ending, sys.stdout, key_reader=read_key, colors=colors, log=log)
        finally:
            sys.stdout.reconfigure(newline=None)

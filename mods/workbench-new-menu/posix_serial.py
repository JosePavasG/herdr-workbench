"""Native macOS/Linux serial transport with PySerial (no picocom needed)."""
from __future__ import annotations

from contextlib import contextmanager
import os
import select
import sys
import termios
import tty

from windows_serial import transfer  # platform-neutral forwarding loop


def available() -> bool:
    """PySerial is importable, so the native transport can be used."""
    try:
        import serial  # noqa: F401
    except ImportError:
        return False
    return True


def open_port(settings):
    from serial import Serial

    connection = Serial(baudrate=settings.baud, bytesize=settings.data_bits,
                        parity=settings.parity[0], stopbits=settings.stop_bits,
                        rtscts=settings.flow == "RTS/CTS", xonxoff=settings.flow == "XON/XOFF",
                        timeout=0.04, write_timeout=2, exclusive=True)
    connection.port = str(settings.port)
    # Keep DTR/RTS low so opening the port does not reset boards that tie them to reset.
    connection.dtr = False
    if not connection.rtscts:
        connection.rts = False
    connection.open()
    return connection


@contextmanager
def raw_stdin():
    """Character-at-a-time input without echo, so Ctrl+A and Ctrl+Q reach the loop."""
    fd = sys.stdin.fileno()
    saved = termios.tcgetattr(fd)
    try:
        tty.setraw(fd)
        yield fd
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, saved)


def key_reader(fd: int):
    def read_key() -> str | None:
        ready, _, _ = select.select([fd], [], [], 0)
        if not ready:
            return None
        # One character at a time, like the Windows reader, so Enter and the
        # Ctrl+A, Ctrl+Q shortcut are recognized even inside pasted text.
        data = os.read(fd, 1)
        if not data:
            return None
        lead = data[0]
        extra = 3 if lead >= 0xF0 else 2 if lead >= 0xE0 else 1 if lead >= 0xC0 else 0
        if extra:
            data += os.read(fd, extra)
        return data.decode("utf-8", errors="replace")
    return read_key


def run(connection, line_ending: str, colors=None, log=None) -> None:
    with raw_stdin() as fd:
        # In raw mode the terminal no longer adds \r, so pass the device's endings through.
        transfer(connection, line_ending, sys.stdout, key_reader=key_reader(fd), colors=colors, log=log)

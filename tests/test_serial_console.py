"""Check port discovery, updater detection and optional log capture without hardware."""
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("workbench_serial", ROOT / "mods/workbench-new-menu/serial_console.py")
serial = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = serial
spec.loader.exec_module(serial)
windows_spec = importlib.util.spec_from_file_location("windows_serial", ROOT / "mods/workbench-new-menu/windows_serial.py")
windows_serial = importlib.util.module_from_spec(windows_spec)
sys.modules[windows_spec.name] = windows_serial
windows_spec.loader.exec_module(windows_serial)


class SerialConsoleTests(unittest.TestCase):
    @unittest.skipIf(sys.platform == "win32", "POSIX character device fixture")
    def test_lists_real_device_nodes_and_filters_internal_macos_ports(self):
        with tempfile.TemporaryDirectory() as folder:
            dev = Path(folder)
            usb = dev / "cu.usbserial-test"
            usb.symlink_to("/dev/null")
            (dev / "cu.debug-console").symlink_to("/dev/null")
            (dev / "cu.usbmodem-not-a-device").touch()
            self.assertEqual(serial.available_ports(dev, "darwin"), [usb])

    def test_busy_port_is_detected_even_when_other_alias_is_unused(self):
        port = Path("/dev/cu.usbserial-test")
        with patch.object(serial.shutil, "which", return_value="/usr/sbin/lsof"), \
             patch.object(serial.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "41066\n", "")) as run:
            self.assertTrue(serial.port_in_use(port))
            self.assertEqual(run.call_args.args[0][-2:], [port, Path("/dev/tty.usbserial-test")])

    @unittest.skipIf(sys.platform == "win32", "POSIX character device fixture")
    def test_does_not_open_a_busy_port_or_create_a_log(self):
        with patch.object(serial, "available_ports", return_value=[Path("/dev/null")]), \
             patch.object(serial, "port_in_use", return_value=True), \
             patch.object(serial.subprocess, "run") as run:
            console = serial.Console(windows=False)
            console.settings.record = True
            self.assertIn("Port in use", console.connect("picocom"))
            run.assert_not_called()

    @unittest.skipIf(sys.platform == "win32", "POSIX character device fixture")
    def test_first_connection_defaults_and_explicit_logging_are_passed_to_picocom(self):
        with tempfile.TemporaryDirectory() as folder, \
             patch.object(serial, "available_ports", return_value=[Path("/dev/null")]), \
             patch.object(serial, "port_in_use", return_value=False), \
             patch.object(serial.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as run:
            console = serial.Console()
            self.assertIn("Disconnected", console.connect("picocom"))
            initial = run.call_args.args[0]
            self.assertEqual(initial, ["picocom", "--baud", "115200", "--databits", "8", "--parity", "n",
                                       "--stopbits", "1", "--flow", "n", "--noreset", "--omap", "crlf", "/dev/null"])
            console.settings.baud = 57600
            console.settings.record = True
            console.settings.folder = Path(folder) / "Serial Logs"
            message = console.connect("picocom")
            args = run.call_args.args[0]
            self.assertIn("57600", args)
            log = Path(args[args.index("--logfile") + 1])
            self.assertEqual(log.parent, console.settings.folder)
            self.assertEqual(log.stat().st_mode & 0o777, 0o600)
            self.assertIn(os.fspath(log), message)

    def test_themes_set_distinct_defaults_and_reset_to_herdr(self):
        dark = serial.terminal_theme("Dark")
        light = serial.terminal_theme("Light")
        self.assertIn(serial.osc("11;#15171c"), dark)
        self.assertIn(serial.osc("11;#fbfbfc"), light)
        self.assertNotEqual(dark, light)
        for sequence in (dark, light):
            self.assertEqual(sequence.count("\x1b]4;"), 16)
        self.assertIn(serial.osc("111"), serial.terminal_theme("Herdr"))

    def test_light_mode_reapplies_default_text_without_changing_device_colors(self):
        color = serial.TerminalColors("#33414c", "#fffaf7")
        orange = color.readable((255, 135, 0))
        title = b"\x1b[38;5;208m" + color.color_code(38, orange) + b"Title"
        self.assertEqual(color.render(b"\x1b[38;5;208mTitle\x1b[0"), title)
        self.assertGreater(orange[0], orange[1])
        self.assertGreater(orange[1], orange[2])
        self.assertEqual(color.render(b"m Value\x1b[39;1mBold"),
                         b"\x1b[0m" + color.fg + color.bg + b" Value\x1b[39;1m" + color.fg + b"Bold")
        explicit = b"\x1b[0;31;47mRed\x1b[38;2;0;16;0mGreen\x1b[38:5:38mCyan"
        self.assertEqual(color.render(explicit), explicit)

    @unittest.skipIf(sys.platform == "win32", "The Unix picker uses curses")
    def test_port_picker_selects_the_second_device_without_opening_it(self):
        ports = [Path("/dev/cu.usbserial-a"), Path("/dev/cu.usbserial-b")]
        screen = Mock()
        screen.getmaxyx.return_value = (20, 80)
        screen.getch.side_effect = [serial.curses.KEY_DOWN, 13]
        with patch.object(serial, "available_ports", return_value=ports):
            console = serial.Console()
            self.assertIsNone(console.settings.port)
            console.choose_port(screen)
            self.assertEqual(console.settings.port, ports[1])

    def test_windows_menu_selects_com_port_and_custom_baud(self):
        ports = [Path("COM3"), Path("COM10")]
        with patch.object(windows_serial, "available_ports", return_value=ports), \
             patch("builtins.input", side_effect=["1", "2", "2", "57600", "c"]), \
             patch("sys.stdout", new_callable=io.StringIO) as display:
            console = serial.Console(windows=True)
            self.assertTrue(console.choose_windows())
        self.assertEqual(console.settings.port, Path("COM10"))
        self.assertEqual(console.settings.baud, 57600)
        self.assertIn("115200", display.getvalue())
        self.assertIn("COM3", display.getvalue())

    def test_windows_busy_com_port_is_reported_before_creating_log(self):
        with tempfile.TemporaryDirectory() as folder, \
             patch.object(windows_serial, "available_ports", return_value=[Path("COM3")]), \
             patch.object(windows_serial, "open_port", side_effect=PermissionError("Access denied")):
            console = serial.Console(windows=True)
            console.settings.record = True
            console.settings.folder = Path(folder) / "logs"
            self.assertIn("Could not open COM3", console.connect(None))
            self.assertFalse(console.settings.folder.exists())

    def test_windows_transfer_preserves_raw_log_and_does_not_send_disconnect_keys(self):
        one = b"\x1b[32mS\xc3"
        two = b"\xa9nto\x1b[0m\r\n"
        connection = Mock(in_waiting=8)
        connection.read.side_effect = [one, two]
        keys = iter([None, None, "X", "\r", "\x01", "\x11"])
        output, log = io.StringIO(), io.BytesIO()
        colors = serial.TerminalColors("#33414c", "#fffaf7")
        windows_serial.transfer(connection, "CRLF", output, key_reader=lambda: next(keys), colors=colors, log=log)
        self.assertEqual(log.getvalue(), one + two)
        self.assertIn("Sénto", output.getvalue())
        self.assertIn("\x1b[32m", output.getvalue())
        self.assertIn(colors.fg.decode(), output.getvalue())
        self.assertEqual([call.args[0] for call in connection.write.call_args_list], [b"X", b"\r\n"])

    def test_windows_transport_round_trips_bytes_with_pyserial(self):
        try:
            from serial import serial_for_url
        except ImportError:
            self.skipTest("Requires the optional PySerial package")
        keys = iter(["X", "\r", None, "\x01", "\x11"])
        with serial_for_url("loop://", timeout=0.05) as connection:
            output, log = io.StringIO(), io.BytesIO()
            windows_serial.transfer(connection, "LF", output, key_reader=lambda: next(keys), log=log)
        self.assertEqual(log.getvalue(), b"X\n")
        self.assertEqual(output.getvalue(), "X\n")

    def test_pyserial_opens_com_with_selected_framing(self):
        try:
            import serial as pyserial
        except ImportError:
            self.skipTest("Requires the optional PySerial package")
        settings = serial.Settings(port=Path("COM10"), baud=57600, data_bits=7,
                                   parity="Even", stop_bits=2, flow="RTS/CTS")
        with patch.object(pyserial, "Serial") as driver:
            connection = driver.return_value
            connection.rtscts = True
            self.assertIs(windows_serial.open_port(settings), connection)
            driver.assert_called_once_with(baudrate=57600, bytesize=7, parity="E", stopbits=2,
                                           rtscts=True, xonxoff=False, timeout=0.04, write_timeout=2)
            self.assertEqual(connection.port, "COM10")
            self.assertFalse(connection.dtr)
            connection.open.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()

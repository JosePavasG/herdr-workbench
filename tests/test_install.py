"""Exercise install transactions against disposable Herdr homes, never the real app."""
from contextlib import redirect_stdout, redirect_stderr
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("workbench_install", ROOT / "scripts/install.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class InstallTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name).resolve() / "herdr home with spaces"
        for name in installer.DEPENDENCIES:
            path = self.home / "mods" / name / "main.js"
            path.parent.mkdir(parents=True)
            path.write_text("// shipped mod\n")
        self.settings = self.home / "settings.json"
        self.settings.write_text('{"appearance":"dark","custom":true}\n')
        self.keys = self.home / "keys.json"
        self.keys.write_text('{"global":{"ctrl-k":"terminal"}}\n')
        self.output = io.StringIO()

    def run_install(self, **kwargs):
        with redirect_stdout(self.output), redirect_stderr(self.output):
            installer.install(self.home, **kwargs)

    @patch.object(installer.shutil, "which", return_value="/bin/herdr-app")
    @patch.object(installer.subprocess, "run")
    def test_install_uses_target_home_and_preserves_personal_files(self, run, _which):
        self.run_install(activate=True)
        self.assertEqual([call.args[0] for call in run.call_args_list[:-1]], [
            ["herdr-app", "check", str(self.home / "mods" / mod)] for mod in installer.MODS
        ])
        self.assertEqual(run.call_args_list[-1].args[0][-3:], ["layout.switch", "--name", "workbench"])
        for call in run.call_args_list:
            self.assertEqual(call.kwargs["env"]["HERDR_APP_HOME"], str(self.home))
        self.assertIn('"custom":true', self.settings.read_text())
        self.assertIn('"ctrl-k"', self.keys.read_text())
        self.assertTrue((self.home / "mods/workbench-spaces/critters/shrimp-blocked.svg").is_file())
        self.assertTrue((self.home / "mods/workbench-new-menu/serial_console.py").is_file())

    @patch.object(installer.subprocess, "run")
    def test_dry_run_writes_nothing_and_runs_nothing(self, run):
        before = installer.fingerprint(self.home)
        self.run_install(dry_run=True, activate=True)
        self.assertEqual(installer.fingerprint(self.home), before)
        run.assert_not_called()

    @patch.object(installer.shutil, "which", return_value="/bin/herdr-app")
    @patch.object(installer.subprocess, "run")
    def test_conflict_aborts_before_any_copy(self, run, _which):
        target = self.home / "layouts/workbench.json"
        target.parent.mkdir(parents=True)
        target.write_text('{"personal":true}')
        before = installer.fingerprint(self.home)
        with self.assertRaisesRegex(ValueError, "different content"):
            self.run_install()
        self.assertEqual(installer.fingerprint(self.home), before)
        run.assert_not_called()

    @patch.object(installer.shutil, "which", return_value="/bin/herdr-app")
    @patch.object(installer.subprocess, "run")
    def test_replacement_keeps_backup(self, _run, _which):
        target = self.home / "themes/workbench-dark.json"
        target.parent.mkdir(parents=True)
        target.write_text('{"personal":true}')
        self.run_install(replace=True)
        backups = list((self.home / "backups").glob("workbench-*/themes/workbench-dark.json"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(), '{"personal":true}')
        self.assertEqual(target.read_bytes(), (ROOT / "themes/workbench-dark.json").read_bytes())

    @patch.object(installer.shutil, "which", return_value="/bin/herdr-app")
    @patch.object(installer.subprocess, "run", side_effect=subprocess.CalledProcessError(1, ["herdr-app", "check"]))
    def test_failed_validation_rolls_back_existing_and_new_files(self, _run, _which):
        target = self.home / "mods/workbench-spaces"
        target.mkdir(parents=True)
        (target / "main.js").write_text("// personal mod\n")
        self.run_install_failure(replace=True)
        self.assertEqual((target / "main.js").read_text(), "// personal mod\n")
        self.assertFalse((self.home / "themes/workbench-light.json").exists())
        self.assertFalse((self.home / "layouts/workbench.json").exists())
        self.assertFalse(list(self.home.glob(".workbench-install-*")))

    def run_install_failure(self, **kwargs):
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_install(**kwargs)

    @patch.object(installer.shutil, "which", return_value="/bin/herdr-app")
    @patch.object(installer.subprocess, "run")
    def test_reinstall_ignores_host_generated_api_files(self, run, _which):
        self.run_install()
        generated = self.home / "mods/workbench-spaces/gpui-kit.d.ts"
        generated.write_text("// generated by the installed runtime\n")
        self.run_install()
        self.assertEqual(generated.read_text(), "// generated by the installed runtime\n")
        self.assertFalse((self.home / "backups").exists())
        self.assertEqual(run.call_count, 2 * len(installer.MODS))

    def test_themes_only_requires_no_running_herdr(self):
        with patch.object(installer.subprocess, "run") as run:
            self.run_install(themes_only=True)
        self.assertTrue((self.home / "themes/workbench-light.json").is_file())
        self.assertFalse((self.home / "mods/workbench-spaces").exists())
        run.assert_not_called()

    def test_missing_shipped_mods_fail_before_writing(self):
        (self.home / "mods/agents/main.js").unlink()
        with self.assertRaisesRegex(ValueError, "missing shipped mods"):
            self.run_install()
        self.assertFalse((self.home / "themes").exists())

    @patch.object(installer.shutil, "which", return_value="/bin/herdr-app")
    @patch.object(installer.subprocess, "run")
    def test_failed_activation_rolls_back_payload(self, run, _which):
        run.side_effect = [None] * len(installer.MODS) + [subprocess.CalledProcessError(1, ["herdr-app", "do"])]
        self.run_install_failure(activate=True)
        self.assertFalse((self.home / "mods/workbench-spaces").exists())
        self.assertFalse((self.home / "layouts/workbench.json").exists())
        self.assertTrue(self.settings.is_file())

    @patch.object(installer.shutil, "which", return_value="/bin/herdr-app")
    def test_symlink_target_is_never_replaced(self, _which):
        outside = self.home.parent / "other-theme.json"
        outside.write_text("outside data")
        target = self.home / "themes/workbench-dark.json"
        target.parent.mkdir(parents=True)
        try:
            target.symlink_to(outside)
        except OSError as error:
            if os.name == "nt" and error.winerror == 1314:
                self.skipTest("Windows does not permit this runner to create symlinks")
            raise
        with self.assertRaisesRegex(ValueError, "Refusing symlink"):
            self.run_install(replace=True)
        self.assertEqual(outside.read_text(), "outside data")
        self.assertFalse((self.home / "themes/workbench-light.json").exists())

    def test_cli_honors_custom_home_in_dry_run(self):
        result = subprocess.run([os.sys.executable, str(ROOT / "scripts/install.py"),
                                 "--home", str(self.home), "--dry-run"],
                                capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Would install: mods/workbench-spaces", result.stdout)
        self.assertFalse((self.home / "mods/workbench-spaces").exists())

    @patch.object(installer.shutil, "which", return_value="/bin/herdr-app")
    @patch.object(installer.subprocess, "run")
    def test_python_bytecode_beside_a_mod_is_not_a_conflict(self, _run, _which):
        self.run_install()
        cache = self.home / "mods/workbench-new-menu/__pycache__/serial_console.cpython-312.pyc"
        cache.parent.mkdir()
        cache.write_bytes(b"bytecode")
        self.output = io.StringIO()
        self.run_install()
        self.assertIn("Unchanged: mods/workbench-new-menu", self.output.getvalue())

if __name__ == "__main__":
    unittest.main()

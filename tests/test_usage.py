"""Check the usage helper's parsing and process handling without network or CLIs."""
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
import unittest.mock
import urllib.error
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("workbench_usage", ROOT / "mods/workbench-usage/usage.py")
usage = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = usage
spec.loader.exec_module(usage)

RESET = "2030-01-06T08:00:00+00:00"


class ClaudeTests(unittest.TestCase):
    def test_limits_include_session_weekly_and_model_scoped(self):
        data = {"limits": [
            {"kind": "session", "group": "session", "percent": 7, "resets_at": RESET},
            {"kind": "weekly_all", "group": "weekly", "percent": 54, "resets_at": RESET},
            {"kind": "weekly_scoped", "group": "weekly", "percent": 65, "resets_at": RESET,
             "scope": {"model": {"display_name": "Fable"}}},
        ]}
        out = usage.parse_claude(data, {"subscriptionType": "team", "rateLimitTier": "default_claude_max_5x"})
        self.assertTrue(out["ok"])
        # The rate-limit tier is an internal code and is not shown.
        self.assertEqual(out["plan"], "Team")
        self.assertEqual([(l["label"], l["remaining"]) for l in out["limits"]],
                         [("5-hour session", 93.0), ("Weekly · all models", 46.0), ("Weekly · Fable", 35.0)])
        self.assertEqual(out["limits"][0]["resets_at"], usage.to_epoch(RESET))

    def test_missing_percentages_are_left_out_not_shown_full(self):
        out = usage.parse_claude({"limits": [{"kind": "session", "percent": None}]}, {})
        self.assertFalse(out["ok"])
        self.assertEqual(out["limits"], [])

    def test_legacy_model_windows_are_kept(self):
        data = {"seven_day": {"utilization": 20, "resets_at": RESET}, "seven_day_sonnet": {"utilization": 98, "resets_at": RESET}}
        out = usage.parse_claude(data, {})
        self.assertEqual(min(l["remaining"] for l in out["limits"]), 2.0)

    def test_legacy_model_window_is_merged_beside_the_limits_list(self):
        data = {"limits": [{"kind": "weekly_all", "group": "weekly", "percent": 10, "resets_at": RESET}],
                "seven_day": {"utilization": 10, "resets_at": RESET},
                "seven_day_sonnet": {"utilization": 97, "resets_at": RESET}}
        out = usage.parse_claude(data, {})
        self.assertEqual(sorted(l["label"] for l in out["limits"]), ["Weekly · Sonnet", "Weekly · all models"])

    def test_falls_back_to_legacy_fields(self):
        data = {"five_hour": {"utilization": 20, "resets_at": RESET}, "seven_day": {"utilization": 100, "resets_at": RESET}}
        out = usage.parse_claude(data, {})
        self.assertIsNone(out["plan"])
        self.assertEqual([l["remaining"] for l in out["limits"]], [80.0, 0.0])

    def test_missing_credentials_is_an_error_not_a_crash(self):
        with patch.object(usage, "claude_credentials", return_value={}):
            out = usage.claude()
        self.assertFalse(out["ok"])
        self.assertIn("Not signed in", out["error"])


class ClaudeRateLimitTests(unittest.TestCase):
    """The usage endpoint answers 429 when polled too often; the panel must not show it raw."""

    CREDS = {"accessToken": "tok_abc", "subscriptionType": "max"}
    DATA = {"limits": [{"kind": "session", "group": "session", "percent": 40, "resets_at": RESET}]}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        for target, kwargs in [
            ("claude_credentials", {"return_value": self.CREDS}),
            ("state_path", {"side_effect": lambda name="state.json": os.path.join(self.tmp.name, name)}),
        ]:
            patcher = patch.object(usage, target, **kwargs)
            patcher.start()
            self.addCleanup(patcher.stop)

    def opener(self, *, data=None, code=None, headers=None):
        class Response(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        def open_(request, timeout=None):
            if code is not None:
                raise urllib.error.HTTPError(usage.CLAUDE_USAGE_URL, code, "x", headers or {}, None)
            return Response(json.dumps(data).encode())

        fake = unittest.mock.MagicMock()
        fake.open.side_effect = open_
        return patch.object(usage.urllib.request, "build_opener", return_value=fake), fake

    def test_429_without_cache_says_when_it_retries(self):
        ctx, _ = self.opener(code=429)
        with ctx:
            out = usage.claude()
        self.assertFalse(out["ok"])
        self.assertIn("Rate limited, retry", out["error"])

    def test_429_keeps_the_last_good_reading(self):
        ctx, _ = self.opener(data=self.DATA)
        with ctx:
            self.assertTrue(usage.claude()["ok"])
        state = usage.load_state(usage.CLAUDE_STATE)
        state["at"] -= usage.CLAUDE_MIN_INTERVAL_S + 1
        usage.save_state(state, usage.CLAUDE_STATE)
        ctx, _ = self.opener(code=429)
        with ctx:
            out = usage.claude()
        self.assertTrue(out["ok"])
        self.assertIsNone(out["error"])
        self.assertEqual(out["limits"][0]["remaining"], 60.0)
        self.assertIn("Rate limited", out["notes"][0])

    def test_back_off_skips_the_request(self):
        ctx, _ = self.opener(code=429)
        with ctx:
            usage.claude()
        ctx, fake = self.opener(data=self.DATA)
        with ctx:
            out = usage.claude()
        fake.open.assert_not_called()
        self.assertIn("Rate limited", out["error"])

    def test_retry_after_header_sets_the_wait(self):
        ctx, _ = self.opener(code=429, headers={"Retry-After": "900"})
        with ctx:
            usage.claude()
        wait_s = usage.load_state(usage.CLAUDE_STATE)["retry_at"] - time.time()
        self.assertAlmostEqual(wait_s, 900, delta=5)

    def test_back_off_grows_with_each_429(self):
        for expected in usage.CLAUDE_BACKOFF_S[:2]:
            state = usage.load_state(usage.CLAUDE_STATE)
            state["retry_at"] = 0
            usage.save_state(state, usage.CLAUDE_STATE)
            ctx, _ = self.opener(code=429)
            with ctx:
                usage.claude()
            wait_s = usage.load_state(usage.CLAUDE_STATE)["retry_at"] - time.time()
            self.assertAlmostEqual(wait_s, expected, delta=5)

    def test_recent_reading_is_reused_without_a_request(self):
        ctx, _ = self.opener(data=self.DATA)
        with ctx:
            usage.claude()
        ctx, fake = self.opener(data=self.DATA)
        with ctx:
            out = usage.claude()
        fake.open.assert_not_called()
        self.assertTrue(out["ok"])

    def test_success_clears_the_back_off(self):
        usage.save_state({"fails": 3, "retry_at": 0}, usage.CLAUDE_STATE)
        ctx, _ = self.opener(data=self.DATA)
        with ctx:
            usage.claude()
        self.assertNotIn("fails", usage.load_state(usage.CLAUDE_STATE))

    def test_401_is_still_a_sign_in_error(self):
        ctx, _ = self.opener(code=401)
        with ctx:
            out = usage.claude()
        self.assertIn("Sign-in expired", out["error"])


class CodexTests(unittest.TestCase):
    def test_weekly_only_plan_with_reset_credits(self):
        limits = {
            "rateLimitsByLimitId": {"codex": {
                "primary": {"usedPercent": 40, "windowDurationMins": 10080, "resetsAt": 1895620774},
                "secondary": None, "planType": "prolite"}},
            "rateLimitResetCredits": {"availableCount": 3},
        }
        out = usage.parse_codex(limits, {})
        self.assertEqual(out["plan"], "Pro Lite")
        self.assertEqual([(l["label"], l["window"], l["remaining"]) for l in out["limits"]], [("Weekly", "weekly", 60.0)])
        self.assertEqual(out["notes"], ["3 free full resets available"])

    def test_five_hour_window_sorts_first(self):
        limits = {"rateLimits": {
            "primary": {"usedPercent": 10, "windowDurationMins": 10080, "resetsAt": 1895620774},
            "secondary": {"usedPercent": 90, "windowDurationMins": 300, "resetsAt": 1895600000}}}
        out = usage.parse_codex(limits, {"planType": "plus"})
        self.assertEqual([l["window"] for l in out["limits"]], ["5h", "weekly"])
        self.assertEqual(out["plan"], "Plus")

    def test_unusual_window_lengths_get_readable_labels(self):
        self.assertEqual(usage.duration(30), ("30m", "30m window"))
        self.assertEqual(usage.duration(90), ("1h 30m", "1h 30m window"))
        self.assertEqual(usage.duration(0), ("window", "Window"))

    def test_error_reply(self):
        self.assertFalse(usage.parse_codex({"error": {"message": "nope"}}, {})["ok"])

    def test_missing_binary(self):
        with patch.object(usage, "which", return_value=None):
            self.assertEqual(usage.codex()["error"], "codex not installed")


class AntigravityTests(unittest.TestCase):
    def test_groups_put_five_hour_before_weekly(self):
        data = {"command": {"data": {"groups": [{"name": "Gemini Models", "buckets": [
            {"window": "weekly", "remaining_fraction": 1, "reset_time": RESET},
            {"window": "5h", "remaining_fraction": 0.25, "reset_time": RESET},
        ]}]}}}
        out = usage.parse_antigravity(data)
        self.assertEqual([(l["label"], l["remaining"]) for l in out["limits"]],
                         [("Gemini · 5-hour", 25.0), ("Gemini · Weekly", 100.0)])

    def test_api_key_sign_in_has_no_groups(self):
        out = usage.parse_antigravity({"response": "No account quota for API keys"})
        self.assertFalse(out["ok"])
        self.assertEqual(out["error"], "No quota (API key sign-in?)")


class HelperTests(unittest.TestCase):
    def test_epoch_accepts_iso_seconds_and_milliseconds(self):
        self.assertEqual(usage.to_epoch(1_700_000_000), 1_700_000_000.0)
        self.assertEqual(usage.to_epoch(1_700_000_000_000), 1_700_000_000.0)
        self.assertEqual(usage.to_epoch("2023-11-14T22:13:20Z"), 1_700_000_000.0)
        self.assertIsNone(usage.to_epoch("not a date"))

    def test_remaining_is_clamped(self):
        self.assertEqual(usage.limit("x", "5h", 140, None)["remaining"], 100.0)
        self.assertEqual(usage.limit("x", "5h", -3, None)["remaining"], 0.0)

    def test_main_prints_json_even_when_a_provider_raises(self):
        def broken():
            raise RuntimeError("secret detail must not leak")
        with patch.object(usage, "prepare_environment"), patch.object(usage, "claude", broken), \
                patch.object(usage, "agy_accounts", return_value=["work", "home"]), \
                patch.object(usage, "agy_profile", lambda name: usage.provider(f"agy-{name}", name)):
            buffer = io.StringIO()
            with patch.object(sys, "stdout", buffer):
                self.assertEqual(usage.main(), 0)
        doc = json.loads(buffer.getvalue())
        self.assertEqual([p["id"] for p in doc["providers"]], ["claude", "agy-work", "agy-home"])
        self.assertEqual(doc["providers"][0]["error"], "Unexpected error")

    def test_main_reads_antigravity_as_one_account_without_settings(self):
        with patch.object(usage, "prepare_environment"), patch.object(usage, "agy_accounts", return_value=[]), \
                patch.object(usage, "claude", lambda: usage.provider("claude", "Claude")), \
                patch.object(usage, "antigravity", lambda: usage.provider("agy", "Antigravity")):
            buffer = io.StringIO()
            with patch.object(sys, "stdout", buffer):
                usage.main()
        self.assertEqual([p["id"] for p in json.loads(buffer.getvalue())["providers"]], ["claude", "agy"])

    def test_agy_accounts_come_from_the_settings_file(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "workbench.json")
            self.assertEqual(usage.agy_accounts(path), [])
            with open(path, "w", encoding="utf-8") as handle:
                json.dump({"antigravityAccounts": ["work", "home", "../bad", 3]}, handle)
            self.assertEqual(usage.agy_accounts(path), ["work", "home"])
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("not json")
            self.assertEqual(usage.agy_accounts(path), [])

    def test_inactive_antigravity_profile_shows_its_last_reading(self):
        with tempfile.TemporaryDirectory() as folder:
            with open(os.path.join(folder, "active"), "w", encoding="utf-8") as handle:
                handle.write("home")
            reading = usage.provider("agy", "Antigravity")
            reading["ok"] = True
            with open(os.path.join(folder, "usage-work.json"), "w", encoding="utf-8") as handle:
                json.dump({"at": 0, "provider": reading}, handle)
            with patch.object(usage, "AGY_PROFILE_DIR", folder), patch.object(usage, "antigravity") as live:
                work = usage.agy_profile("work")
                live.assert_not_called()
            self.assertTrue(work["ok"])
            self.assertEqual(work["id"], "agy-work")
            self.assertTrue(work["notes"][0].startswith("Last read"))
            self.assertIn("account not active", work["notes"][0])

    def test_active_antigravity_profile_keeps_last_reading_when_refresh_fails(self):
        with tempfile.TemporaryDirectory() as folder:
            with open(os.path.join(folder, "active"), "w", encoding="utf-8") as handle:
                handle.write("home")
            reading = usage.provider("agy", "Antigravity")
            reading["ok"] = True
            with open(os.path.join(folder, "usage-home.json"), "w", encoding="utf-8") as handle:
                json.dump({"at": 0, "provider": reading}, handle)
            failed = usage.failure("agy", "Antigravity", "agy failed; retrying later")
            with patch.object(usage, "AGY_PROFILE_DIR", folder), patch.object(usage, "antigravity", return_value=failed):
                home = usage.agy_profile("home")
            self.assertTrue(home["ok"])
            self.assertIn("couldn't refresh", home["notes"][0])

    def test_redirects_are_refused_for_the_bearer_token(self):
        self.assertIsNone(usage.NoRedirect().redirect_request(None, None, 302, "Found", {}, "https://elsewhere.example"))


GROUPS = {"command": {"data": {"groups": [{"name": "Gemini Models", "buckets": [
    {"window": "5h", "remaining_fraction": 0.5, "reset_time": RESET}]}]}}}


class AgyBackoffTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.token = Path(self.folder.name) / "token"
        self.token.write_text("t")
        self.state = Path(self.folder.name) / "state" / "state.json"
        for target, value in [("which", "agy"), ("agy_token_path", str(self.token)), ("state_path", str(self.state))]:
            patcher = patch.object(usage, target, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_sign_in_prompt_backs_off_until_the_token_changes(self):
        with patch.object(usage, "agy_usage", return_value=(None, True)) as call:
            self.assertEqual(usage.antigravity()["error"], "Sign in: run agy")
            self.assertEqual(usage.antigravity()["error"], "Sign in: run agy")
            self.assertEqual(call.call_count, 1)  # never a second browser sign-in
            os.utime(self.token, (1, 1))
            call.return_value = (GROUPS, False)
            self.assertTrue(usage.antigravity()["ok"])
        self.assertEqual(json.loads(self.state.read_text()), {})

    def test_keyring_sign_in_without_token_file_retries_after_hours(self):
        self.token.unlink()
        with patch.object(usage, "agy_usage", return_value=(None, True)) as call:
            usage.antigravity()
            usage.antigravity()
            self.assertEqual(call.call_count, 1)
            with patch.object(usage.time, "time", return_value=time.time() + usage.AGY_SIGNIN_RETRY_S + 1):
                usage.antigravity()
            self.assertEqual(call.call_count, 2)

    def test_other_failures_back_off_for_thirty_minutes(self):
        with patch.object(usage, "agy_usage", side_effect=TimeoutError("slow")) as call:
            self.assertIn("retrying later", usage.antigravity()["error"])
            usage.antigravity()
            self.assertEqual(call.call_count, 1)

    def test_error_envelope_keeps_the_thirty_minute_claim(self):
        envelope = {"status": "ERROR", "error": "service unavailable"}
        with patch.object(usage, "agy_usage", return_value=(envelope, False)) as call:
            self.assertIn("retrying later", usage.antigravity()["error"])
            usage.antigravity()
            self.assertEqual(call.call_count, 1)

    def test_unwritable_state_means_agy_is_not_called(self):
        with patch.object(usage, "save_state", return_value=False), patch.object(usage, "agy_usage") as call:
            self.assertIn("back-off", usage.antigravity()["error"])
        call.assert_not_called()


class FakeCliTests(unittest.TestCase):
    """Real child processes standing in for agy and codex (portable: the running Python)."""

    def fake(self, body):
        folder = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(folder, ignore_errors=True))
        script = Path(folder) / "fake_cli.py"
        script.write_text("import sys, time\n" + body, encoding="utf-8")
        return [sys.executable, str(script)]

    def test_windows_shim_command_line_keeps_quoted_paths_with_spaces(self):
        with patch.object(usage, "WINDOWS", True), patch.dict(os.environ, {"ComSpec": r"C:\Windows\system32\cmd.exe"}):
            line = usage.command(r"C:\Users\Ana Maria\AppData\Roaming\npm\codex.cmd", "app-server")
            self.assertEqual(line, r'"C:\Windows\system32\cmd.exe" /d /s /c ""C:\Users\Ana Maria\AppData\Roaming\npm\codex.cmd" app-server"')
            self.assertEqual(usage.command(r"C:\tools\agy.exe", "-p"), [r"C:\tools\agy.exe", "-p"])

    @unittest.skipIf(sys.platform == "win32", "POSIX process groups")
    def test_descendant_holding_the_pipe_does_not_stretch_the_deadline(self):
        argv = self.fake("import subprocess\nsubprocess.Popen([sys.executable, '-c', 'import time; time.sleep(5)'])\n")
        started = time.monotonic()
        with patch.object(usage, "command", return_value=argv), patch.object(usage, "TIMEOUT_S", 1):
            self.assertEqual(usage.codex_rpc("codex"), {})
        self.assertLess(time.monotonic() - started, 3)

    def test_lowercase_sign_in_text_stops_agy_at_once(self):
        argv = self.fake("print('Opening browser: authentication required', flush=True)\ntime.sleep(30)\n")
        started = time.monotonic()
        with patch.object(usage, "command", return_value=argv):
            self.assertEqual(usage.agy_usage("agy"), (None, True))
        self.assertLess(time.monotonic() - started, 10)

    def test_silent_cli_is_bounded_by_the_deadline(self):
        argv = self.fake("time.sleep(30)\n")
        started = time.monotonic()
        with patch.object(usage, "command", return_value=argv), patch.object(usage, "TIMEOUT_S", 1):
            with self.assertRaises(TimeoutError):
                usage.agy_usage("agy")
            self.assertEqual(usage.codex_rpc("codex"), {})
        self.assertLess(time.monotonic() - started, 15)

    def test_agy_json_with_unicode_is_read(self):
        doc = json.dumps(GROUPS | {"response": "Límite ✓"})
        argv = self.fake(f"sys.stdout.reconfigure(encoding='utf-8')\nprint({doc!r}, flush=True)\n")
        with patch.object(usage, "command", return_value=argv):
            data, needs = usage.agy_usage("agy")
        self.assertFalse(needs)
        self.assertTrue(usage.parse_antigravity(data)["ok"])

    def test_codex_replies_are_read_over_stdio(self):
        argv = self.fake(
            "import json\n"
            "for line in sys.stdin:\n"
            "    msg = json.loads(line)\n"
            "    if msg.get('id') == 2: print(json.dumps({'id': 2, 'result': {'rateLimits': {'primary': "
            "{'usedPercent': 30, 'windowDurationMins': 300, 'resetsAt': 1895600000}}}}), flush=True)\n"
            "    if msg.get('id') == 3: print(json.dumps({'id': 3, 'result': {'account': {'planType': 'plus'}}}), flush=True)\n")
        with patch.object(usage, "command", return_value=argv):
            results = usage.codex_rpc("codex")
        out = usage.parse_codex(results[2], results[3]["account"])
        self.assertEqual([(l["window"], l["remaining"]) for l in out["limits"]], [("5h", 70.0)])

    @unittest.skipUnless(sys.platform == "win32", "Windows install folders")
    def test_windows_search_path_includes_npm_shims(self):
        self.assertTrue(any(p.lower().endswith("npm") for p in usage.extra_path()))


if __name__ == "__main__":
    unittest.main()

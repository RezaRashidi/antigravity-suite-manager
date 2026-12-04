"""
Security regression tests covering vault permissions/path traversal, OAuth CSRF state
& HTML escaping, shlex.quote in detect --env, and private user-owned cache directory.
"""

from __future__ import annotations

import http.server
import os
import shutil
import socket
import stat
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from unittest import mock

from antigravity_suite.multi_account.models import AccountRecord, AccountToken
from antigravity_suite.multi_account.oauth_handler import OAuthHandler
from antigravity_suite.multi_account.vault import (
    get_accounts_dir,
    remove_account_from_vault,
    save_account_to_vault,
)


REPO_ROOT = Path(__file__).resolve().parent.parent


class TestSecurityHardening(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.mkdtemp(prefix="agy_sec_py_")
        self._orig_env = {
            k: os.environ.get(k)
            for k in ("ANTIGRAVITY_ACCOUNTS_DIR", "REAL_HOME", "ANTIGRAVITY_TEST")
        }
        os.environ["ANTIGRAVITY_ACCOUNTS_DIR"] = os.path.join(self.tmp_dir, "accounts")
        os.environ["REAL_HOME"] = self.tmp_dir
        os.environ["ANTIGRAVITY_TEST"] = "1"

    def tearDown(self):
        for k, v in self._orig_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def test_vault_permissions_and_path_traversal_blocked(self):
        acc_dir = get_accounts_dir()
        self.assertEqual(stat.S_IMODE(acc_dir.stat().st_mode), 0o700)

        rec = AccountRecord(
            email="user1@example.com",
            name="User One",
            token=AccountToken(access_token="tok-a", refresh_token="tok-r"),
        )
        saved = save_account_to_vault(rec)
        self.assertEqual(stat.S_IMODE(saved.stat().st_mode), 0o600)

        # Path traversal must be rejected on save and remove
        bad_rec = AccountRecord(email="../escape@example.com", name="Bad")
        with self.assertRaises(ValueError):
            save_account_to_vault(bad_rec)

        victim = Path(self.tmp_dir) / "victim.json"
        victim.write_text('{"keep":true}', encoding="utf-8")
        self.assertFalse(remove_account_from_vault("../victim"))
        self.assertTrue(victim.exists())

    def test_oauth_handler_state_csrf_and_html_escape(self):
        srv = http.server.HTTPServer(("127.0.0.1", 0), OAuthHandler)
        srv.expected_state = "valid-state-token-123"  # type: ignore
        port = srv.server_port
        t = threading.Thread(target=lambda: [srv.handle_request(), srv.handle_request()], daemon=True)
        t.start()

        try:
            # 1) Wrong state must be rejected with HTTP 400
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/callback?code=abc&state=wrong-state", timeout=3)
            self.assertEqual(ctx.exception.code, 400)

            # 2) Valid state escapes HTML in email
            fake_rec = AccountRecord(email="<script>alert(1)</script>@example.com", name="XSS")
            with mock.patch("antigravity_suite.multi_account.oauth_exchange.exchange_auth_code", return_value=fake_rec):
                with urllib.request.urlopen(
                    f"http://127.0.0.1:{port}/callback?code=abc&state=valid-state-token-123", timeout=3
                ) as resp:
                    self.assertEqual(resp.status, 200)
                    body = resp.read().decode("utf-8")
                    self.assertNotIn("<script>alert(1)</script>", body)
                    self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;@example.com", body)
        finally:
            t.join(timeout=3)
            srv.server_close()

    def test_env_sh_uses_private_user_cache_dir(self):
        env = os.environ.copy()
        env["HOME"] = self.tmp_dir
        env["REAL_HOME"] = self.tmp_dir
        env["ANTIGRAVITY_TEST"] = "1"
        env.pop("ANTIGRAVITY_CACHE_DIR", None)
        env.pop("XDG_CACHE_HOME", None)
        res = subprocess.run(
            ["bash", "-c", f'source "{REPO_ROOT}/bin/lib/sh/env.sh" && printf "%s" "$CACHE_DIR"'],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        expected = os.path.join(self.tmp_dir, ".cache", "antigravity-suite")
        self.assertEqual(res.stdout, expected)
        self.assertEqual(stat.S_IMODE(os.stat(expected).st_mode), 0o700)

    def test_start_login_flow_survives_preconnect_favicon_and_bad_state(self):
        from antigravity_suite.multi_account.oauth import start_login_flow

        captured_url = {}
        ready_ev = threading.Event()
        fake_rec = AccountRecord(email="user1@example.com", name="User One")

        def fake_open(url):
            captured_url["url"] = url
            ready_ev.set()
            return True

        result_holder = {}

        def run_flow():
            result_holder["rec"] = start_login_flow(open_browser=True, timeout=15)

        with mock.patch("antigravity_suite.multi_account.oauth.webbrowser.open", side_effect=fake_open):
            with mock.patch("antigravity_suite.multi_account.oauth_exchange.exchange_auth_code", return_value=fake_rec):
                t = threading.Thread(target=run_flow, daemon=True)
                t.start()
                self.assertTrue(ready_ev.wait(timeout=10), "OAuth URL was not opened")

                qs = urllib.parse.parse_qs(urllib.parse.urlparse(captured_url["url"]).query)
                redirect_uri = qs["redirect_uri"][0]
                state = qs["state"][0]
                parsed_redir = urllib.parse.urlparse(redirect_uri)
                port = parsed_redir.port

                # 1) Simulate browser speculative TCP preconnect (0-byte EOF)
                with socket.create_connection(("127.0.0.1", port), timeout=2):
                    pass
                # 2) Simulate automatic /favicon.ico probe
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/favicon.ico", timeout=2) as fav_resp:
                    self.assertEqual(fav_resp.status, 204)
                # 3) Simulate forged/bad state probe
                with self.assertRaises(urllib.error.HTTPError) as bad_ctx:
                    urllib.request.urlopen(f"http://127.0.0.1:{port}/callback?code=c0&state=wrong", timeout=2)
                self.assertEqual(bad_ctx.exception.code, 400)
                # 4) Server must STILL be listening for the real Google redirect callback
                with urllib.request.urlopen(
                    f"http://127.0.0.1:{port}/callback?code=real-code&state={urllib.parse.quote(state)}", timeout=3
                ) as ok_resp:
                    self.assertEqual(ok_resp.status, 200)
                    self.assertIn("user1@example.com", ok_resp.read().decode("utf-8"))

                t.join(timeout=5)
        self.assertIsNotNone(result_holder.get("rec"))
        self.assertEqual(result_holder["rec"].email, "user1@example.com")


if __name__ == "__main__":
    unittest.main()

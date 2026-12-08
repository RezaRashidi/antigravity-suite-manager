"""OAuth loopback server for authenticating new Google accounts."""

from __future__ import annotations

import http.server
import os
import secrets
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from typing import Optional

from antigravity_suite.multi_account.lock import acquire_pid_lock, release_pid_lock
from antigravity_suite.multi_account.models import AccountRecord
from antigravity_suite.multi_account.oauth_exchange import exchange_auth_code
from antigravity_suite.multi_account.oauth_handler import OAuthHandler
from antigravity_suite.multi_account.tokens import get_oauth_credentials

acquire_login_lock = acquire_pid_lock
release_login_lock = release_pid_lock

__all__ = [
    "acquire_login_lock",
    "copy_to_clipboard",
    "exchange_auth_code",
    "release_login_lock",
    "start_login_flow",
]


def copy_to_clipboard(text: str) -> bool:
    """Copies text to the system clipboard using platform utilities."""
    if not text or os.environ.get("ANTIGRAVITY_TEST") == "1":
        return False
    if sys.platform == "darwin":
        candidates = [["pbcopy"]]
    elif sys.platform.startswith("win"):
        candidates = [["clip"]]
    else:
        candidates = [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]]
    for cmd in candidates:
        exe = shutil.which(cmd[0])
        if not exe:
            continue
        try:
            proc = subprocess.run([exe, *cmd[1:]], input=text, text=True, timeout=2, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if proc.returncode == 0:
                return True
        except Exception:
            pass
    return False


class _OAuthLoopbackServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_login_flow(open_browser: bool = True, timeout: int = 600) -> Optional[AccountRecord]:
    acquire_login_lock()
    srv = _OAuthLoopbackServer(("127.0.0.1", 0), OAuthHandler)
    srv.timeout = 1.0
    srv.auth_code = None  # type: ignore
    srv.account_record = None  # type: ignore
    srv.callback_done = False  # type: ignore
    state = secrets.token_urlsafe(32)
    srv.expected_state = state  # type: ignore
    try:
        port = srv.server_port
        redirect_uri = f"http://127.0.0.1:{port}/callback"
        cid, _ = get_oauth_credentials()
        scopes = (
            "openid profile email "
            "https://www.googleapis.com/auth/cloud-platform "
            "https://www.googleapis.com/auth/userinfo.email "
            "https://www.googleapis.com/auth/userinfo.profile "
            "https://www.googleapis.com/auth/cclog "
            "https://www.googleapis.com/auth/experimentsandconfigs "
            "https://www.googleapis.com/auth/aicode"
        )
        params = {
            "client_id": cid, "redirect_uri": redirect_uri, "response_type": "code",
            "scope": scopes, "access_type": "offline", "prompt": "select_account consent",
            "state": state,
        }
        url = f"https://accounts.google.com/o/oauth2/v2/auth?{urllib.parse.urlencode(params)}"
        copied = copy_to_clipboard(url)
        print(f"Sign-in URL: {url}")
        if copied:
            print("Login link copied to clipboard.")
        if open_browser:
            threading.Thread(target=webbrowser.open, args=(url,), daemon=True).start()
        deadline = time.monotonic() + max(1, int(timeout))
        while not getattr(srv, "callback_done", False) and time.monotonic() < deadline:
            srv.handle_request()
        if getattr(srv, "callback_done", False):
            time.sleep(0.2)
        return getattr(srv, "account_record", None)
    finally:
        srv.server_close()
        release_login_lock()

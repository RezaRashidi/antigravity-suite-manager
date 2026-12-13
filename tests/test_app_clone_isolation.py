"""
Tests for creating a second Antigravity App clone with isolated chats and shared accounts.
"""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from antigravity_suite.detect.clones_scan_app import scan_app_clones


REPO_ROOT = Path(__file__).resolve().parent.parent


class TestAppCloneIsolation(unittest.TestCase):
    def setUp(self):
        self.tmp_home = tempfile.mkdtemp(prefix="agy_app_clone_test_")
        self.app_dir = os.path.join(self.tmp_home, "opt", "Antigravity-x64")
        os.makedirs(self.app_dir, exist_ok=True)
        app_bin = os.path.join(self.app_dir, "antigravity")
        with open(app_bin, "w") as f:
            f.write("#!/usr/bin/env bash\nexit 0\n")
        os.chmod(app_bin, 0o755)

        # Master home files/configs that should be shared across clones
        os.makedirs(os.path.join(self.tmp_home, ".config", "antigravity", "accounts"), exist_ok=True)
        os.makedirs(os.path.join(self.tmp_home, ".gemini", "antigravity", "conversations"), exist_ok=True)
        os.makedirs(os.path.join(self.tmp_home, ".gemini", "antigravity", "brain"), exist_ok=True)
        os.makedirs(os.path.join(self.tmp_home, ".gemini", "config"), exist_ok=True)

        with open(os.path.join(self.tmp_home, ".config", "antigravity", "accounts", "user1@example.com.json"), "w") as f:
            f.write('{"email":"user1@example.com"}\n')
        with open(os.path.join(self.tmp_home, ".gemini", "jetski-standalone-oauth-token"), "w") as f:
            f.write('{"email":"user1@example.com"}\n')
        with open(os.path.join(self.tmp_home, ".antigravity-rtl.json"), "w") as f:
            f.write('{"isRTL":true}\n')
        with open(os.path.join(self.tmp_home, ".gemini", "antigravity", "mcp_config.json"), "w") as f:
            f.write('{"mcpServers":{}}\n')
        with open(os.path.join(self.tmp_home, ".gemini", "antigravity", "conversations", "master-chat.pb"), "w") as f:
            f.write("master-chat-data")

    def tearDown(self):
        shutil.rmtree(self.tmp_home, ignore_errors=True)

    def _run_bash_fn(self, script_snippet: str) -> subprocess.CompletedProcess:
        env = os.environ.copy()
        env["HOME"] = self.tmp_home
        env["REAL_HOME"] = self.tmp_home
        env["ANTIGRAVITY_TEST"] = "1"
        env["USER"] = os.environ.get("USER", "testuser")
        env["ANTIGRAVITY_APP_DIR"] = self.app_dir
        sh_dir = REPO_ROOT / "bin" / "lib" / "sh"
        cmd = f"""
set -e
source "{sh_dir / 'env.sh'}"
APP_INSTALL_DIR="{self.app_dir}"
IDE_INSTALL_DIR="{self.tmp_home}/opt/antigravity-ide"
auto_detect_installations() {{ APP_INSTALL_DIR="{self.app_dir}"; }}
apply_icons_config() {{ return 0; }}
source "{sh_dir / 'icons_primary.sh'}"
source "{sh_dir / 'app_launcher.sh'}"
source "{sh_dir / 'instance_app.sh'}"
source "{sh_dir / 'instance_create_app.sh'}"
source "{sh_dir / 'instance_history.sh'}"
source "{sh_dir / 'instance_manage.sh'}"
source "{sh_dir / 'instances.sh'}"
{script_snippet}
"""
        return subprocess.run(["bash", "-c", cmd], env=env, capture_output=True, text=True)

    def test_create_second_app_clone_isolated_chats_shared_accounts(self):
        res = self._run_bash_fn('create_instance app 2 isolated black 0.52')
        self.assertEqual(res.returncode, 0, msg=res.stderr + "\n" + res.stdout)

        prof = Path(self.tmp_home) / ".antigravity-profile-app-2"
        self.assertTrue(prof.is_dir(), "Clone 2 profile directory should exist")

        # Chats directory must be isolated (real directory, NOT symlinked to master)
        conv_root = prof / ".gemini" / "antigravity"
        self.assertTrue(conv_root.is_dir())
        self.assertFalse(conv_root.is_symlink(), "Isolated clone .gemini/antigravity must not be a symlink")
        self.assertTrue((conv_root / "conversations").is_dir())
        self.assertTrue((conv_root / "brain").is_dir())
        self.assertFalse(
            (conv_root / "conversations" / "master-chat.pb").exists(),
            "Master chat history must not leak into fresh isolated clone",
        )

        # Shared account store, native oauth token, RTL config, skills/config, MCP config
        acc_cfg = prof / ".config" / "antigravity"
        self.assertTrue(acc_cfg.is_symlink(), ".config/antigravity must be symlinked to REAL_HOME")
        self.assertEqual(os.path.realpath(acc_cfg), os.path.realpath(Path(self.tmp_home) / ".config" / "antigravity"))

        token_link = prof / ".gemini" / "jetski-standalone-oauth-token"
        self.assertTrue(token_link.is_symlink(), "Native primary oauth token must be symlinked")
        self.assertEqual(os.path.realpath(token_link), os.path.realpath(Path(self.tmp_home) / ".gemini" / "jetski-standalone-oauth-token"))

        rtl_link = prof / ".antigravity-rtl.json"
        self.assertTrue(rtl_link.is_symlink(), "RTL config must be symlinked")

        mcp_link = conv_root / "mcp_config.json"
        self.assertTrue(mcp_link.is_symlink(), "MCP config should be shared cleanly inside isolated clone")

        # Electron userData stays separate from .config/antigravity
        launcher = Path(self.tmp_home) / ".local" / "bin" / "antigravity-app-2"
        desktop = Path(self.tmp_home) / ".local" / "share" / "applications" / "antigravity-app-2.desktop"
        self.assertTrue(launcher.is_file(), "Launcher script antigravity-app-2 must exist")
        self.assertTrue(desktop.is_file(), "Desktop file antigravity-app-2.desktop must exist")

        launcher_txt = launcher.read_text(encoding="utf-8")
        self.assertIn(f'export ANTIGRAVITY_ACCOUNTS_DIR="{self.tmp_home}/.config/antigravity/accounts"', launcher_txt)
        self.assertIn(f'--user-data-dir="{prof}/.config/Antigravity"', launcher_txt)
        self.assertIn('--class="antigravity-app-2"', launcher_txt)

        # Scanner recognizes app-2 as Isolated Private
        clones = scan_app_clones(curr_app=self.app_dir, real_home=self.tmp_home)
        clone2 = next((c for c in clones if c["id"] == "app-2"), None)
        self.assertIsNotNone(clone2, "scan_app_clones must detect app-2")
        self.assertEqual(clone2["history_mode"], "Isolated Private")


if __name__ == "__main__":
    unittest.main()

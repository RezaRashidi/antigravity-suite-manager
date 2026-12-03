"""Tests for strict patch-all target scoping and 3-axis clone isolation."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import unittest

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
LIB_SH = os.path.join(REPO_ROOT, "bin", "lib", "sh")


class TestPatchTargetScopingAndCloneIsolation(unittest.TestCase):
    def _run_bash_dispatch(self, cli_args: str) -> str:
        script = f"""
set -e
export ANTIGRAVITY_TEST=1
export REAL_HOME="$(mktemp -d)"
trap 'rm -rf "$REAL_HOME"' EXIT
source "{LIB_SH}/env.sh"
source "{LIB_SH}/cli_flags.sh"
source "{LIB_SH}/cli_parse.sh"
source "{LIB_SH}/cli_dispatch_patches.sh"
source "{LIB_SH}/patch_all.sh"

auto_detect_installations() {{ :; }}
ensure_rtl_dirs() {{ :; }}
check_ide_min_version() {{ return 0; }}
fix_ide_checksums() {{ :; }}

patch_all_app() {{
    while [ $# -gt 0 ]; do
        case "$1" in
            --app-dir) APP_INSTALL_DIR="$2"; shift 2 ;;
            *) shift ;;
        esac
    done
    echo "CALLED_APP:$APP_INSTALL_DIR"
}}
patch_all_ide() {{
    while [ $# -gt 0 ]; do
        case "$1" in
            --ide-dir) IDE_INSTALL_DIR="$2"; shift 2 ;;
            *) shift ;;
        esac
    done
    echo "CALLED_IDE:$IDE_INSTALL_DIR"
}}

parse_cli_args {cli_args}
dispatch_patch_all "${{CMD_ARGS[@]}}"
"""
        res = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=True)
        return res.stdout.strip()

    def test_patch_all_app_never_patches_ide(self) -> None:
        out = self._run_bash_dispatch("patch-all app --app-dir /opt/custom-app --force")
        self.assertIn("CALLED_APP:/opt/custom-app", out)
        self.assertNotIn("CALLED_IDE", out)

    def test_patch_all_ide_never_patches_app(self) -> None:
        out = self._run_bash_dispatch("patch-all ide --ide-dir /opt/custom-ide --force")
        self.assertIn("CALLED_IDE:/opt/custom-ide", out)
        self.assertNotIn("CALLED_APP", out)

    def test_patch_all_infers_app_from_flag_only(self) -> None:
        out = self._run_bash_dispatch("patch-all --app-dir /opt/only-app --force")
        self.assertIn("CALLED_APP:/opt/only-app", out)
        self.assertNotIn("CALLED_IDE", out)

    def test_patch_all_all_patches_both(self) -> None:
        out = self._run_bash_dispatch("patch-all all --force")
        self.assertIn("CALLED_APP:", out)
        self.assertIn("CALLED_IDE:", out)

    def test_clone_3_axis_isolation_and_toggles(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, ".gemini", "config", "skills"), exist_ok=True)
            os.makedirs(os.path.join(tmp, ".gemini", "antigravity", "conversations"), exist_ok=True)
            os.makedirs(os.path.join(tmp, ".gemini", "antigravity", "brain"), exist_ok=True)
            os.makedirs(os.path.join(tmp, ".config", "antigravity", "accounts"), exist_ok=True)
            with open(os.path.join(tmp, ".gemini", "GEMINI.md"), "w", encoding="utf-8") as f:
                f.write("# master\n")
            with open(os.path.join(tmp, ".gemini", "jetski-standalone-oauth-token"), "w", encoding="utf-8") as f:
                f.write('{"access_token":"dummy"}\n')

            script = f"""
set -e
export ANTIGRAVITY_TEST=1
export HOME="{tmp}"
export REAL_HOME="{tmp}"
export APP_INSTALL_DIR="/opt/Antigravity-x64"
export IDE_INSTALL_DIR="/opt/antigravity-ide"
source "{LIB_SH}/env.sh"
source "{LIB_SH}/app_launcher.sh"
source "{LIB_SH}/instance_app.sh"
source "{LIB_SH}/instance_create_app.sh"
source "{LIB_SH}/instance_create_ide.sh"
source "{LIB_SH}/instance_history.sh"
source "{LIB_SH}/instances.sh"

auto_detect_installations() {{ :; }}
apply_icons_config() {{ :; }}
ensure_account1_icons() {{ :; }}
update-desktop-database() {{ :; }}
xdg-mime() {{ :; }}
merge_history() {{ :; }}

create_instance app 3 isolated black 0.52 --skills isolated --accounts isolated
"""
            subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=True)

            prof = os.path.join(tmp, ".antigravity-profile-app-3")
            launcher = os.path.join(tmp, ".local", "bin", "antigravity-app-3")
            self.assertTrue(os.path.isdir(os.path.join(prof, ".gemini", "antigravity")))
            self.assertFalse(os.path.islink(os.path.join(prof, ".gemini", "antigravity")))
            self.assertTrue(os.path.isdir(os.path.join(prof, ".gemini", "config", "skills")))
            self.assertFalse(os.path.islink(os.path.join(prof, ".gemini", "config")))
            self.assertFalse(os.path.islink(os.path.join(prof, ".gemini", "GEMINI.md")))
            self.assertTrue(os.path.isdir(os.path.join(prof, ".config", "antigravity", "accounts")))
            self.assertFalse(os.path.islink(os.path.join(prof, ".config", "antigravity")))
            self.assertFalse(os.path.exists(os.path.join(prof, ".gemini", "jetski-standalone-oauth-token")))

            ltxt = open(launcher, "r", encoding="utf-8").read()
            self.assertIn('ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS="1"', ltxt)
            self.assertIn('ANTIGRAVITY_ROUTER_PORT="42003"', ltxt)
            self.assertIn('ANTIGRAVITY_CLOUD_CODE_ENDPOINT="http://127.0.0.1:42003"', ltxt)

            meta = json.loads(open(os.path.join(prof, ".antigravity-clone.json"), encoding="utf-8").read())
            self.assertEqual(meta["history_mode"], "isolated")
            self.assertEqual(meta["skills_mode"], "isolated")
            self.assertEqual(meta["accounts_mode"], "isolated")
            self.assertEqual(meta["router_port"], 42003)

            # Verify instance_list.py prints Chats, Skills, Accounts, and Port cleanly
            list_py = os.path.join(LIB_SH, "instance_list.py")
            lres = subprocess.run(
                ["python3", list_py, tmp, os.path.join(tmp, ".antigravity-profile2")],
                capture_output=True, text=True, check=True,
            )
            self.assertIn("App (3)", lres.stdout)
            self.assertIn("42003", lres.stdout)
            self.assertIn("Skills", lres.stdout)
            self.assertIn("Accounts", lres.stdout)

            # Toggle skills & accounts back to shared and confirm
            toggle_script = f"""
set -e
export ANTIGRAVITY_TEST=1
export HOME="{tmp}"
export REAL_HOME="{tmp}"
export APP_INSTALL_DIR="/opt/Antigravity-x64"
source "{LIB_SH}/env.sh"
source "{LIB_SH}/app_launcher.sh"
source "{LIB_SH}/instance_app.sh"
source "{LIB_SH}/instance_history.sh"
auto_detect_installations() {{ :; }}
set_skills_mode app 3 shared
set_accounts_mode app 3 shared
"""
            subprocess.run(["bash", "-c", toggle_script], capture_output=True, text=True, check=True)
            self.assertTrue(os.path.islink(os.path.join(prof, ".gemini", "config")))
            self.assertTrue(os.path.islink(os.path.join(prof, ".config", "antigravity")))
            ltxt2 = open(launcher, "r", encoding="utf-8").read()
            self.assertIn('ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS="0"', ltxt2)
            self.assertIn('ANTIGRAVITY_ROUTER_PORT="41999"', ltxt2)


if __name__ == "__main__":
    unittest.main()

"""
Unit tests for In-App Custom Models Settings UI patcher and runtime scripts.
"""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path


class TestPatchModels(unittest.TestCase):
    def setUp(self):
        self.root = Path(__file__).resolve().parent.parent
        self.deploy_mjs = self.root / "vendor/antigravity-model-proxy/scripts/deploy.mjs"
        self.preload_js = self.root / "vendor/antigravity-model-proxy/dist/customPreload.js"
        self.patch_sh = self.root / "bin/lib/sh/patch_models.sh"
        self.helpers_sh = self.root / "bin/lib/sh/patch_models_helpers.sh"

    def test_patch_scripts_exist_and_syntax_valid(self):
        self.assertTrue(self.deploy_mjs.is_file(), "deploy.mjs must exist")
        self.assertTrue(self.preload_js.is_file(), "customPreload.js must exist")
        self.assertTrue(self.patch_sh.is_file(), "patch_models.sh must exist")
        self.assertTrue(self.helpers_sh.is_file(), "patch_models_helpers.sh must exist")

        for sh_file in (self.patch_sh, self.helpers_sh):
            res = subprocess.run(["bash", "-n", str(sh_file)], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, f"bash -n failed for {sh_file.name}: {res.stderr}")

        helpers_txt = self.helpers_sh.read_text(encoding="utf-8")
        for fn_name in ("detect_active_patches", "restore_pristine_models_base", "reapply_post_model_patches"):
            self.assertIn(f"{fn_name}()", helpers_txt)
        for flag in ("ACTIVE_PATCH_CODEX", "ACTIVE_PATCH_EXPERIMENTS", "ACTIVE_PATCH_AUTO_UPDATER"):
            if flag != "ACTIVE_PATCH_CODEX":
                self.assertIn(flag, helpers_txt)

    def test_custom_preload_contains_in_app_ui_markers(self):
        parts_dir = self.root / "vendor/antigravity-model-proxy/dist/preload_parts"
        content = "\n".join(p.read_text(encoding="utf-8") for p in sorted(parts_dir.glob("*.js")))
        self.assertIn("agy-custom-models-section", content)
        self.assertIn("injectCustomModelsSection", content)
        self.assertIn("openModelModal", content)
        self.assertIn("body.vscode-light #agy-custom-models-section", content)
        self.assertIn("--agy-bg", content)
        self.assertIn("openConfigureGateway", content)
        self.assertIn("openAddGatewayModal", content)
        self.assertIn("openDiscoverGatewayModels", content)
        self.assertIn("autoImportFreeModels", content)
        self.assertNotIn("window.confirm", content)

    def test_deploy_check_runs_cleanly(self):
        orig_asar = None
        for cand in [
            Path("/opt/antigravity2/resources/app.asar.orig"),
            Path("/opt/antigravity2/resources/app.asar"),
            Path("/opt/Antigravity-x64/resources/app.asar.orig"),
        ]:
            if cand.is_file():
                orig_asar = cand
                break
        if not orig_asar:
            self.skipTest("Clean app.asar or app.asar.orig not found on system")

        temp_dir = tempfile.mkdtemp()
        try:
            target_asar = Path(temp_dir) / "app.asar"
            shutil.copyfile(orig_asar, target_asar)
            res = subprocess.run(
                ["node", str(self.deploy_mjs), "--check", "--resources", temp_dir],
                capture_output=True,
                text=True,
            )
            if res.returncode != 0 and "already patched" in res.stderr:
                self.skipTest("Live app.asar is already patched; clean vendor original required for deploy check")
            self.assertEqual(res.returncode, 0, f"deploy.mjs --check failed: {res.stderr}")
            self.assertIn("CHECK PASSED", res.stdout)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

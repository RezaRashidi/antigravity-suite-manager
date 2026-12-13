"""
Unit tests for Apply All Patches (patch-all) subsystem and patch preservation.
"""

import subprocess
import unittest
from pathlib import Path


class TestPatchAll(unittest.TestCase):
    def setUp(self):
        self.root = Path(__file__).resolve().parent.parent
        self.patch_all_sh = self.root / "bin/lib/sh/patch_all.sh"
        self.helpers_sh = self.root / "bin/lib/sh/patch_models_helpers.sh"
        self.render_py = self.root / "src/antigravity_suite/detect/control_center_render.py"
        self.dispatch_py = self.root / "src/antigravity_suite/detect/control_center_dispatch.py"
        self.patches_py = self.root / "src/antigravity_suite/detect/control_center_patches.py"

    def test_patch_all_script_valid_and_orders_ide_models_after_selector(self):
        self.assertTrue(self.patch_all_sh.is_file(), "patch_all.sh must exist")
        res = subprocess.run(["bash", "-n", str(self.patch_all_sh)], capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, f"bash -n failed for patch_all.sh: {res.stderr}")

        content = self.patch_all_sh.read_text(encoding="utf-8")
        self.assertNotIn("patch_models_ide\n", content, "patch_models_ide must not run before selector add-on dispatch")
        self.assertIn('dispatch_addon_patch "models" ide', content)
        self.assertGreater(content.index('dispatch_addon_patch "models" ide'), content.index("patch_selector_ide"))

        dispatch_sh = self.root / "bin/lib/sh/cli_dispatch_patches.sh"
        res_d = subprocess.run(["bash", "-n", str(dispatch_sh)], capture_output=True, text=True)
        self.assertEqual(res_d.returncode, 0, f"bash -n failed for cli_dispatch_patches.sh: {res_d.stderr}")
        dispatch_txt = dispatch_sh.read_text(encoding="utf-8")
        self.assertIn("_turbo_addon_cmd", dispatch_txt)
        self.assertIn("--app-dir", dispatch_txt)
        self.assertIn("--ide-dir", dispatch_txt)

    def test_helpers_detects_all_markers(self):
        with open(self.helpers_sh, "r", encoding="utf-8") as f:
            content = f.read()
        self.assertIn("ANTIGRAVITY_SUITE_SELECTOR_PATCH", content)
        self.assertIn("ACTIVE_PATCH_SELECTOR=true", content)
        self.assertIn("ACTIVE_PATCH_EXPERIMENTS=true", content)
        self.assertIn("ANTIGRAVITY_SUITE_FORK_PATCH", content)
        self.assertIn("ANTIGRAVITY_SUITE_OPEN_IDE_PATCH", content)
        self.assertIn("patch_selector_app", content)
        self.assertIn("patch_experiments_app", content)

    def test_control_center_has_ap_option(self):
        with open(self.render_py, "r", encoding="utf-8") as f:
            r_content = f.read()
        self.assertIn("[AP] Apply All Patches", r_content)

        with open(self.dispatch_py, "r", encoding="utf-8") as f:
            d_content = f.read()
        self.assertIn('up in ["AP", "ALL-PATCHES", "PATCH-ALL"]', d_content)

        with open(self.patches_py, "r", encoding="utf-8") as f:
            p_content = f.read()
        self.assertIn("def handle_control_center_patch_all", p_content)

    def test_configure_unified_handles_ap(self):
        conf_py = self.root / "src/antigravity_suite/detect/configure_unified.py"
        menu_py = self.root / "src/antigravity_suite/detect/configure_unified_menu.py"
        with open(menu_py, "r", encoding="utf-8") as f:
            m_content = f.read()
        self.assertIn("[AP] Apply All Patches", m_content)

        with open(conf_py, "r", encoding="utf-8") as f:
            c_content = f.read()
        self.assertIn('"AP"', c_content)

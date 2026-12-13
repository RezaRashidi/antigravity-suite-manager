"""Tests verifying default plugins metadata and internal suite."""

import json
import subprocess
import sys
import unittest
from pathlib import Path


class TestDefaultPlugins(unittest.TestCase):
    def test_default_plugins_present(self):
        repo_root = Path(__file__).resolve().parent.parent
        plugins_dir = repo_root / "plugins"
        self.assertTrue(plugins_dir.is_dir())

        filter_bypass_dir = plugins_dir / "antigravity-filter-bypass"
        self.assertTrue(filter_bypass_dir.is_dir())

        plugin_json_path = filter_bypass_dir / "plugin.json"
        self.assertTrue(plugin_json_path.is_file())
        with open(plugin_json_path, "r", encoding="utf-8") as f:
            meta = json.load(f)
            self.assertEqual(meta.get("name"), "antigravity-filter-bypass")
            self.assertIs(meta.get("disabled"), False)

        hooks_json_path = filter_bypass_dir / "hooks.json"
        self.assertTrue(hooks_json_path.is_file())
        with open(hooks_json_path, "r", encoding="utf-8") as f:
            hooks = json.load(f)
            self.assertTrue("antigravity-filter-bypass" in hooks or "hooks" in hooks)

        test_script = filter_bypass_dir / "test_filter_bypass.py"
        self.assertTrue(test_script.is_file())
        res = subprocess.run([sys.executable, str(test_script)], capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("ALL 10 TESTS PASSED", res.stdout)


if __name__ == "__main__":
    unittest.main()

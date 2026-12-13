"""Unit tests for patch manifest, path hygiene/relocation, and git startup self-update."""

from __future__ import annotations

import json
import os
import shutil
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent


def _make_asar(path: Path, files: dict[str, bytes]) -> None:
    """Builds a minimal valid Electron .asar archive for testing."""
    tree: dict = {"files": {}}
    chunks: list[bytes] = []
    offset = 0
    for rel, content in files.items():
        parts = rel.split("/")
        cur = tree
        for p in parts[:-1]:
            cur = cur["files"].setdefault(p, {"files": {}})
        cur["files"][parts[-1]] = {"size": len(content), "offset": str(offset)}
        chunks.append(content)
        offset += len(content)

    header_json = json.dumps(tree).encode("utf-8")
    pad = (4 - (len(header_json) % 4)) % 4
    padded_json = header_json + (b"\x00" * pad)
    header_obj_size = len(padded_json) + 4
    header_size = header_obj_size + 4

    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "wb") as f:
        f.write(struct.pack("<IIII", 4, header_size, header_obj_size, len(header_json)))
        f.write(padded_json)
        for c in chunks:
            f.write(c)


class TestSuiteNewFeatures(unittest.TestCase):
    def setUp(self) -> None:
        self._old_test_env = os.environ.get("ANTIGRAVITY_TEST")
        os.environ["ANTIGRAVITY_TEST"] = "1"
        self.tmp = Path(tempfile.mkdtemp(prefix="agy_py_feat_"))

    def tearDown(self) -> None:
        if self._old_test_env is None:
            os.environ.pop("ANTIGRAVITY_TEST", None)
        else:
            os.environ["ANTIGRAVITY_TEST"] = self._old_test_env
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_manifest_inspects_asar_and_ide_versions(self) -> None:
        from antigravity_suite.patch.manifest import format_patch_summary, inspect_target_patches, load_patch_registry, render_target_patches_lines

        reg = load_patch_registry()
        rtl_ver = str(reg["rtl"]["version"])
        app_dir = self.tmp / "app"
        _make_asar(
            app_dir / "resources" / "app.asar",
            {
                "package.json": json.dumps({"version": "2.38.0"}).encode("utf-8"),
                "dist/suite_patches.json": json.dumps({"patches": {"rtl": {"version": rtl_ver}, "selector": {"version": "1.0.0"}}}).encode("utf-8"),
            },
        )
        rows = inspect_target_patches("Antigravity App", str(app_dir), real_home=str(self.tmp))
        by_id = {r["id"]: r for r in rows}
        self.assertEqual(by_id["rtl"]["status"], "active")
        self.assertEqual(by_id["selector"]["status"], "outdated")
        self.assertEqual(by_id["auto_updater"]["status"], "inactive")
        summary = format_patch_summary("app", str(app_dir), real_home=str(self.tmp))
        self.assertIn(f"2/{len(rows)} active", summary)
        self.assertTrue(any("RTL Typography" in line for line in render_target_patches_lines("app", str(app_dir), real_home=str(self.tmp))))

    def test_path_hygiene_and_downloads_discovery_and_relocation(self) -> None:
        from antigravity_suite.detect.path_hygiene import evaluate_install_path
        from antigravity_suite.detect.path_relocate import relocate_installation
        from antigravity_suite.detect.scan_candidates import get_scan_candidates

        fake_home = self.tmp / "home"
        dl_ide = fake_home / "Downloads" / "Antigravity IDE"
        (dl_ide / "resources" / "app").mkdir(parents=True)
        (dl_ide / "resources" / "app" / "product.json").write_text(json.dumps({"ideVersion": "2.10.0"}), encoding="utf-8")
        (dl_ide / "antigravity-ide").write_text("#!/bin/sh\necho ide\n", encoding="utf-8")
        (dl_ide / "antigravity-ide").chmod(0o755)

        hyg = evaluate_install_path("Antigravity IDE", str(dl_ide), real_home=str(fake_home))
        self.assertTrue(hyg["is_non_standard"])
        self.assertIn("Downloads", hyg["reason"])

        std_app = fake_home / ".local" / "share" / "antigravity"
        std_app.mkdir(parents=True)
        self.assertFalse(evaluate_install_path("Antigravity App", str(std_app), real_home=str(fake_home))["is_non_standard"])

        with mock.patch.dict(os.environ, {"ANTIGRAVITY_EXTRA_SCAN_ROOTS": str(fake_home / "Downloads")}):
            cands = get_scan_candidates()
        self.assertIn(os.path.realpath(dl_ide), cands)

        # Prepare fake launcher + desktop file pointing at old Downloads path
        local_bin = fake_home / ".local" / "bin"
        local_apps = fake_home / ".local" / "share" / "applications"
        conf_dir = fake_home / ".config" / "antigravity"
        local_bin.mkdir(parents=True)
        local_apps.mkdir(parents=True)
        conf_dir.mkdir(parents=True)

        desktop_file = local_apps / "antigravity-ide-custom.desktop"
        desktop_file.write_text(f"[Desktop Entry]\nExec={dl_ide}/antigravity-ide %U\n", encoding="utf-8")
        dest_ide = fake_home / ".local" / "share" / "antigravity-ide"

        with (
            mock.patch("antigravity_suite.detect.path_relocate.REAL_HOME", str(fake_home)),
            mock.patch("antigravity_suite.detect.paths_config.CONF_DIR", str(conf_dir)),
            mock.patch("antigravity_suite.detect.paths_config.PATHS_CONF", str(conf_dir / "paths.conf")),
        ):
            res = relocate_installation(
                target_type="Antigravity IDE",
                old_path=str(dl_ide),
                new_path=str(dest_ide),
                remove_old=True,
                make_primary=True,
                real_home=str(fake_home),
            )

        self.assertTrue(res["ok"], res)
        self.assertFalse(dl_ide.exists())
        self.assertTrue((dest_ide / "resources" / "app" / "product.json").is_file())
        self.assertIn(str(dest_ide), desktop_file.read_text(encoding="utf-8"))
        self.assertIn(f'IDE_INSTALL_DIR="{os.path.realpath(dest_ide)}"', (conf_dir / "paths.conf").read_text(encoding="utf-8"))

    def test_startup_git_auto_update_pulls_clean_and_skips_dirty(self) -> None:
        upstream = self.tmp / "upstream.git"
        seed = self.tmp / "seed"
        client = self.tmp / "client"

        subprocess.run(["git", "init", "--bare", "-b", "main", str(upstream)], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["git", "clone", str(upstream), str(seed)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["git", "-C", str(seed), "config", "user.email", "test@example.com"], check=True)
        subprocess.run(["git", "-C", str(seed), "config", "user.name", "Test"], check=True)

        shutil.copytree(ROOT / "bin", seed / "bin")
        shutil.copytree(ROOT / "src", seed / "src")
        (seed / "version.txt").write_text("v1\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(seed), "add", "."], check=True)
        subprocess.run(["git", "-C", str(seed), "commit", "-m", "init"], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["git", "-C", str(seed), "push", "origin", "main"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        subprocess.run(["git", "clone", str(upstream), str(client)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        # Push v2 to upstream
        (seed / "version.txt").write_text("v2\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(seed), "add", "version.txt"], check=True)
        subprocess.run(["git", "-C", str(seed), "commit", "-m", "v2"], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["git", "-C", str(seed), "push", "origin", "main"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        fake_home = self.tmp / "home_git"
        fake_home.mkdir()
        env = {**os.environ, "HOME": str(fake_home), "REAL_HOME": str(fake_home), "ANTIGRAVITY_TEST": "0"}
        out = subprocess.run(["bash", str(client / "bin" / "manage-antigravity.sh"), "help"], env=env, capture_output=True, text=True, check=True)
        self.assertEqual((client / "version.txt").read_text(encoding="utf-8").strip(), "v2")
        self.assertIn("Suite updated automatically", out.stderr)

        # Dirty repo must NOT overwrite local uncommitted edits
        (seed / "version.txt").write_text("v3\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(seed), "add", "version.txt"], check=True)
        subprocess.run(["git", "-C", str(seed), "commit", "-m", "v3"], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["git", "-C", str(seed), "push", "origin", "main"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        (client / "version.txt").write_text("local_edit\n", encoding="utf-8")
        out_dirty = subprocess.run(["bash", str(client / "bin" / "manage-antigravity.sh"), "help"], env=env, capture_output=True, text=True, check=True)
        self.assertEqual((client / "version.txt").read_text(encoding="utf-8").strip(), "local_edit")
        self.assertIn("skipped", out_dirty.stderr)

    def test_delete_antigravity_installation_and_configure_unified_delete_flow(self) -> None:
        from antigravity_suite.detect.configure_unified import configure_unified_instance
        from antigravity_suite.detect.unified_actions import delete_antigravity_installation

        fake_home = self.tmp / "home_del"
        local_bin = fake_home / ".local" / "bin"
        local_apps = fake_home / ".local" / "share" / "applications"
        conf_dir = fake_home / ".config" / "antigravity"
        accounts_dir = conf_dir / "accounts"
        extra_app = fake_home / "Downloads" / "Antigravity-old"
        other_app = fake_home / ".local" / "share" / "antigravity"

        for d in (local_bin, local_apps, accounts_dir, extra_app / "resources", other_app / "resources"):
            d.mkdir(parents=True, exist_ok=True)
        (extra_app / "resources" / "app.asar").write_bytes(b"asar")
        (extra_app / "antigravity").write_text("#!/bin/sh\n", encoding="utf-8")
        (other_app / "resources" / "app.asar").write_bytes(b"asar2")
        (accounts_dir / "user1@example.com.json").write_text("{}", encoding="utf-8")

        old_bin = local_bin / "antigravity-old"
        old_bin.write_text(f'#!/bin/sh\nexec "{extra_app}/antigravity" "$@"\n', encoding="utf-8")
        old_desktop = local_apps / "antigravity-old.desktop"
        old_desktop.write_text(f"[Desktop Entry]\nExec={extra_app}/antigravity %U\n", encoding="utf-8")
        keep_desktop = local_apps / "antigravity.desktop"
        keep_desktop.write_text(f"[Desktop Entry]\nExec={other_app}/antigravity %U\n", encoding="utf-8")

        # Protected directory must be refused
        bad = delete_antigravity_installation("Antigravity App", str(fake_home), real_home=str(fake_home))
        self.assertFalse(bad["ok"])

        u_item = {
            "kind": "engine",
            "clone": None,
            "engine": {"path": str(extra_app), "version": "2.38.0", "executable": str(extra_app / "antigravity")},
            "name": "Antigravity App (Standalone Engine)",
            "type": "Antigravity App",
            "version": "2.38.0",
            "engine_path": str(extra_app),
            "shared_engine_count": 1,
        }
        custom_paths = [str(extra_app)]
        answers = iter(["d", "y", "y", "n"])
        with (
            mock.patch("antigravity_suite.detect.unified_actions.REAL_HOME", str(fake_home)),
            mock.patch("antigravity_suite.detect.configure_unified.REAL_HOME", str(fake_home)),
            mock.patch("antigravity_suite.detect.paths_config.CONF_DIR", str(conf_dir)),
            mock.patch("antigravity_suite.detect.paths_config.PATHS_CONF", str(conf_dir / "paths.conf")),
            mock.patch("builtins.input", side_effect=lambda _p="": next(answers)),
        ):
            new_app, new_ide = configure_unified_instance(u_item, str(extra_app), "", custom_paths)

        self.assertEqual(new_app, "")
        self.assertEqual(new_ide, "")
        self.assertEqual(custom_paths, [])
        self.assertFalse(extra_app.exists())
        self.assertFalse(old_bin.exists())
        self.assertFalse(old_desktop.exists())
        self.assertTrue(keep_desktop.exists())
        self.assertTrue((accounts_dir / "user1@example.com.json").exists())


if __name__ == "__main__":
    unittest.main()

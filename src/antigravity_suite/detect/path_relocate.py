"""
Safe relocation engine for moving Antigravity App/IDE installations from non-standard
locations (e.g. ~/Downloads) to standard directories and repairing all launchers & desktop shortcuts.
"""

from __future__ import annotations

import glob
import os
import re
import shutil
import subprocess
from typing import Any, Dict, List, Optional

from antigravity_suite.detect.clones_scan import scan_clones
from antigravity_suite.detect.constants import GREEN, NC, REAL_HOME, RED, YELLOW, get_bin_script
from antigravity_suite.detect.inspectors import inspect_app_dir, inspect_ide_dir
from antigravity_suite.detect.launchers import create_launcher_and_desktop, get_launcher_binary, update_launcher_binary
from antigravity_suite.detect.path_hygiene import evaluate_install_path
from antigravity_suite.detect.paths_config import load_paths_config, save_paths_config


def _stop_processes_under(target_dir: str) -> None:
    if not target_dir or os.environ.get("ANTIGRAVITY_TEST") == "1":
        return
    try:
        subprocess.run(["pkill", "-f", target_dir.rstrip("/") + "/"], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass


def _is_valid_install_dir(target_type: str, path: str) -> bool:
    is_ide = "ide" in str(target_type or "").lower()
    if is_ide:
        return os.path.isfile(os.path.join(path, "resources", "app", "product.json")) or os.path.isfile(
            os.path.join(path, "resources", "app", "package.json")
        )
    return os.path.isfile(os.path.join(path, "resources", "app.asar"))


def _repair_permissions(target_type: str, new_path: str) -> None:
    is_ide = "ide" in str(target_type or "").lower()
    bins = ["antigravity-ide", os.path.join("bin", "antigravity-ide")] if is_ide else ["antigravity", os.path.join("bin", "antigravity")]
    for rel in bins:
        p = os.path.join(new_path, rel)
        if os.path.isfile(p):
            try:
                os.chmod(p, os.stat(p).st_mode | 0o755)
            except Exception:
                pass
    for sub in ["resources/bin", "resources/app/bin", "resources/app/extensions/agy/bin"]:
        sd = os.path.join(new_path, sub)
        if os.path.isdir(sd):
            for ent in os.listdir(sd):
                ep = os.path.join(sd, ent)
                if os.path.isfile(ep):
                    try:
                        os.chmod(ep, os.stat(ep).st_mode | 0o755)
                    except Exception:
                        pass


def _rewrite_desktop_exec_references(old_path: str, new_path: str, local_apps: str) -> int:
    """Replaces direct references to old_path in existing ~/.local/share/applications/*.desktop entries."""
    updated = 0
    if not os.path.isdir(local_apps):
        return 0
    old_clean = old_path.rstrip("/")
    new_clean = new_path.rstrip("/")
    for df in glob.glob(os.path.join(local_apps, "*antigravity*.desktop")) + glob.glob(
        os.path.join(local_apps, "*Antigravity*.desktop")
    ):
        try:
            with open(df, "r", encoding="utf-8", errors="ignore") as f:
                content = f.read()
            if old_clean in content:
                updated_content = content.replace(old_clean, new_clean)
                with open(df, "w", encoding="utf-8") as f:
                    f.write(updated_content)
                updated += 1
        except Exception:
            pass
    if updated and os.environ.get("ANTIGRAVITY_TEST") != "1":
        subprocess.run(["update-desktop-database", local_apps], check=False, stderr=subprocess.DEVNULL)
    return updated


def _repair_all_shortcuts(
    target_type: str,
    old_path: str,
    new_path: str,
    is_primary: bool,
    real_home: str,
) -> Dict[str, Any]:
    local_bin = os.path.join(real_home, ".local", "bin")
    local_apps = os.path.join(real_home, ".local", "share", "applications")
    is_ide = "ide" in str(target_type or "").lower()

    # 1. Repair clone launchers whose Exec= pointed inside old_path
    old_real = os.path.realpath(old_path)
    clones_repaired = 0
    for c in scan_clones("", "", real_home=real_home) if "real_home" in scan_clones.__code__.co_varnames else scan_clones("", ""):
        lf = c.get("launcher") or ""
        if not lf or not os.path.isfile(lf):
            continue
        cur_bin = get_launcher_binary(lf)
        if cur_bin and (cur_bin.startswith(old_path.rstrip("/") + "/") or os.path.realpath(cur_bin).startswith(old_real + "/")):
            rel = os.path.relpath(cur_bin, old_path) if cur_bin.startswith(old_path.rstrip("/") + "/") else os.path.relpath(os.path.realpath(cur_bin), old_real)
            cand_bin = os.path.join(new_path, rel)
            if not os.path.isfile(cand_bin):
                cand_bin = os.path.join(new_path, "antigravity-ide" if is_ide else "antigravity")
            if update_launcher_binary(lf, cand_bin):
                clones_repaired += 1

    # 2. Rewrite any ~/.local/bin wrapper referencing old_path
    if os.path.isdir(local_bin):
        old_clean = old_path.rstrip("/")
        new_clean = new_path.rstrip("/")
        for fpath in glob.glob(os.path.join(local_bin, "antigravity*")):
            if os.path.isfile(fpath) and not os.path.islink(fpath):
                try:
                    with open(fpath, "r", encoding="utf-8", errors="ignore") as f:
                        txt = f.read()
                    if old_clean in txt:
                        with open(fpath, "w", encoding="utf-8") as fw:
                            fw.write(txt.replace(old_clean, new_clean))
                except Exception:
                    pass

    # 3. Rewrite existing .desktop files referencing old_path
    desktops_updated = _rewrite_desktop_exec_references(old_path, new_path, local_apps)

    # 4. Run full suite primary launcher/icon/shortcut regeneration when primary target
    primary_rebuilt = False
    if is_primary and os.environ.get("ANTIGRAVITY_TEST") != "1":
        manage_sh = get_bin_script("manage-antigravity.sh")
        if manage_sh and os.path.isfile(manage_sh):
            env = {**os.environ, "ANTIGRAVITY_NO_AUTO_UPDATE": "1"}
            if is_ide:
                subprocess.run(["bash", manage_sh, "ide-shortcuts"], env=env, check=False)
                primary_rebuilt = True
            else:
                subprocess.run(["bash", manage_sh, "app1"], env=env, check=False)
                if os.path.isfile(os.path.join(local_bin, "antigravity-acc2")):
                    subprocess.run(["bash", manage_sh, "app2"], env=env, check=False)
                primary_rebuilt = True
    elif not is_primary:
        exe_target = os.path.join(new_path, "antigravity-ide" if is_ide else "antigravity")
        if os.path.isfile(exe_target):
            cmd_name = re.sub(r"[^a-z0-9_-]+", "-", ("antigravity-ide" if is_ide else "antigravity-custom"))
            create_launcher_and_desktop(cmd_name, target_type, exe_target, new_path)
            desktops_updated += 1

    return {
        "clones_repaired": clones_repaired,
        "desktops_updated": desktops_updated,
        "primary_rebuilt": primary_rebuilt,
    }


def relocate_installation(
    target_type: str,
    old_path: str,
    new_path: str,
    remove_old: bool = False,
    make_primary: bool = True,
    real_home: Optional[str] = None,
) -> Dict[str, Any]:
    """Safely relocates an Antigravity installation, updates paths.conf, and repairs all shortcuts."""
    rh = os.path.realpath(os.path.expanduser(real_home or REAL_HOME))
    old_real = os.path.realpath(os.path.expanduser(old_path))
    new_real = os.path.realpath(os.path.expanduser(new_path))

    if not old_real or not os.path.isdir(old_real):
        return {"ok": False, "error": f"Source directory does not exist: {old_path}"}
    if not _is_valid_install_dir(target_type, old_real):
        return {"ok": False, "error": f"Source directory is not a valid {target_type} installation: {old_path}"}
    if old_real == new_real:
        return {"ok": False, "error": "Source and destination paths are identical."}

    parent_dir = os.path.dirname(new_real)
    if not os.path.isdir(parent_dir):
        try:
            os.makedirs(parent_dir, exist_ok=True)
        except OSError as exc:
            return {"ok": False, "error": f"Cannot create parent directory {parent_dir}: {exc}"}

    if not os.access(parent_dir, os.W_OK) and not (os.path.isdir(new_real) and os.access(new_real, os.W_OK)):
        return {
            "ok": False,
            "error": f"Destination directory is not writable by current user: {new_real}. Run with sudo or choose {os.path.join(rh, '.local', 'share', 'antigravity-ide' if 'ide' in target_type.lower() else 'antigravity')}.",
        }

    _stop_processes_under(old_real)

    used_move = False
    try:
        if not os.path.exists(new_real):
            try:
                if os.stat(old_real).st_dev == os.stat(parent_dir).st_dev and os.access(os.path.dirname(old_real), os.W_OK):
                    shutil.move(old_real, new_real)
                    used_move = True
            except OSError:
                used_move = False

        if not used_move:
            os.makedirs(new_real, exist_ok=True)
            subprocess.run(["cp", "-a", f"{old_real}/.", f"{new_real}/"], check=True)
    except Exception as exc:
        return {"ok": False, "error": f"Failed to copy/move files to {new_real}: {exc}"}

    if not _is_valid_install_dir(target_type, new_real):
        return {"ok": False, "error": f"Verification failed after transfer: target missing core files in {new_real}"}

    _repair_permissions(target_type, new_real)

    removed_old = used_move
    if not used_move and remove_old and os.path.isdir(old_real):
        try:
            shutil.rmtree(old_real)
            removed_old = True
        except Exception as exc:
            return {"ok": False, "error": f"Files copied to {new_real}, but failed to remove old directory {old_real}: {exc}"}

    curr_app, curr_ide, custom_paths = load_paths_config()
    is_ide = "ide" in str(target_type or "").lower()
    is_primary = make_primary or (
        (is_ide and curr_ide and os.path.realpath(curr_ide) == old_real)
        or (not is_ide and curr_app and os.path.realpath(curr_app) == old_real)
    )
    if is_primary:
        if is_ide:
            curr_ide = new_real
        else:
            curr_app = new_real
    custom_paths = [p for p in custom_paths if os.path.realpath(os.path.expanduser(p)) not in {old_real, new_real}]
    if not is_primary and new_real not in custom_paths:
        custom_paths.append(new_real)
    save_paths_config(curr_app, curr_ide, custom_paths)

    shortcut_report = _repair_all_shortcuts(target_type, old_real, new_real, is_primary=is_primary, real_home=rh)

    return {
        "ok": True,
        "old_path": old_real,
        "new_path": new_real,
        "moved": used_move,
        "removed_old": removed_old,
        "is_primary": is_primary,
        **shortcut_report,
    }


def relocate_interactive(installs: List[Dict[str, Any]], filter_type: Optional[str] = None) -> int:
    """Interactive CLI wizard to detect non-standard paths and relocate them cleanly."""
    non_std = []
    for item in installs:
        if filter_type and filter_type.lower() not in item.get("type", "").lower():
            continue
        hyg = evaluate_install_path(item.get("type", ""), item.get("path", ""), real_home=REAL_HOME)
        item_copy = {**item, "hygiene": hyg}
        if hyg["is_non_standard"]:
            non_std.append(item_copy)

    candidates = non_std if non_std else [
        {**i, "hygiene": evaluate_install_path(i.get("type", ""), i.get("path", ""), real_home=REAL_HOME)}
        for i in installs
        if not filter_type or filter_type.lower() in i.get("type", "").lower()
    ]
    if not candidates:
        print(f"{YELLOW}[INFO] No matching Antigravity installations found.{NC}")
        return 0

    print("\n--- Installation Path Relocation & Shortcut Repair ---")
    if non_std:
        print(f"{YELLOW}[WARN] Detected {len(non_std)} installation(s) in non-standard locations:{NC}")
    for idx, item in enumerate(candidates, 1):
        h = item["hygiene"]
        tag = f"{YELLOW}[Non-Standard: {h['reason']}]{NC}" if h["is_non_standard"] else f"{GREEN}[Standard]{NC}"
        print(f"  [{idx}] {item['type']} v{item['version']} at {item['path']} {tag}")
        print(f"      Recommended destination: {h['suggested_path']}")
    print("  [0] Cancel")

    sel = input(f"Select installation to relocate [1-{len(candidates)}, Default: {'1' if non_std else '0'}]: ").strip()
    if not sel and non_std:
        sel = "1"
    if not sel or sel == "0":
        return 0
    if not sel.isdigit() or not (1 <= int(sel) <= len(candidates)):
        print(f"{RED}[ERROR] Invalid selection.{NC}")
        return 1

    target = candidates[int(sel) - 1]
    default_dest = target["hygiene"]["suggested_path"]
    dest_in = input(f"Destination path [Default: {default_dest}]: ").strip()
    dest = dest_in or default_dest

    rm_ans = input(f"Delete old directory '{target['path']}' after successful copy/move? [Y/n]: ").strip().lower()
    remove_old = rm_ans not in {"n", "no"}

    res = relocate_installation(
        target_type=target["type"],
        old_path=target["path"],
        new_path=dest,
        remove_old=remove_old,
        make_primary=True,
        real_home=REAL_HOME,
    )
    if not res.get("ok"):
        print(f"{RED}[ERROR] {res.get('error')}{NC}")
        return 1

    print(f"{GREEN}[SUCCESS] Relocated {target['type']} to {res['new_path']}{NC}")
    print(f"  • Old dir removed: {'Yes' if res['removed_old'] else 'No (kept)'}")
    print(f"  • Clones repaired: {res['clones_repaired']} | Desktop entries updated: {res['desktops_updated']} | Primary shortcuts rebuilt: {'Yes' if res['primary_rebuilt'] else 'No'}")
    return 0

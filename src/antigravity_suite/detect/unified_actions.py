"""
Engine and installation action handlers for unified instances.
"""

from __future__ import annotations

import glob
import os
import shutil
import subprocess
from typing import Any, Dict, List, Optional, Tuple

from antigravity_suite.detect.constants import GREEN, NC, REAL_HOME, RED, YELLOW
from antigravity_suite.detect.path_hygiene import evaluate_install_path
from antigravity_suite.detect.path_relocate import _rewrite_desktop_exec_references, _stop_processes_under, relocate_installation
from antigravity_suite.detect.paths_config import save_paths_config
from antigravity_suite.detect.unified_patches import handle_unified_patches_and_reinstall


def handle_unified_engine_relocate(eng_p: str, is_p_app: bool, is_p_ide: bool, curr_app: str, curr_ide: str, custom_paths: List[str], launcher_f: str, u_item: Dict[str, Any]) -> Tuple[str, str, str]:
    old_p = eng_p
    hyg = evaluate_install_path(u_item.get("type", ""), old_p)
    default_dest = hyg["suggested_path"]
    if hyg["is_non_standard"]:
        print(f"{YELLOW}[NOTICE] Non-standard location detected ({hyg['reason']}). Recommended: {default_dest}{NC}")
    new_p = input(f"\nEnter new installation directory path [current: {old_p}, recommended: {default_dest}]: ").strip() or default_dest
    if new_p and os.path.realpath(os.path.expanduser(new_p)) != os.path.realpath(os.path.expanduser(old_p)):
        rm_ans = input(f"Remove old directory {old_p} after transfer? [Y/n]: ").strip().lower()
        res = relocate_installation(
            target_type=u_item.get("type", "Antigravity App"),
            old_path=old_p,
            new_path=new_p,
            remove_old=rm_ans not in ["n", "no"],
            make_primary=bool(is_p_app or is_p_ide),
        )
        if not res.get("ok"):
            print(f"{RED}[ERROR] {res.get('error')}{NC}")
            return eng_p, curr_app, curr_ide
        new_real = res["new_path"]
        if is_p_app: curr_app = new_real
        if is_p_ide: curr_ide = new_real
        if old_p in custom_paths: custom_paths.remove(old_p)
        if new_real not in custom_paths and new_real not in [curr_app, curr_ide]: custom_paths.append(new_real)
        u_item["engine_path"] = new_real
        eng_p = new_real
        print(f"{GREEN}[SUCCESS] Engine directory relocated to: {new_real} (shortcuts & desktop files repaired){NC}")
    return eng_p, curr_app, curr_ide


def handle_unified_target_role(eng_p: str, is_p_app: bool, is_p_ide: bool, curr_app: str, curr_ide: str) -> Tuple[str, str]:
    print("\nSelect Suite Role:\n  [1] Set as Primary App Target\n  [2] Set as Primary IDE Target\n  [3] Clear Primary Target role")
    r_ans = input("Choose role [1-3]: ").strip()
    if r_ans == "1":
        curr_app = eng_p
        print(f"{GREEN}[SUCCESS] Set {eng_p} as Primary App Target.{NC}")
    elif r_ans == "2":
        curr_ide = eng_p
        print(f"{GREEN}[SUCCESS] Set {eng_p} as Primary IDE Target.{NC}")
    elif r_ans == "3":
        if is_p_app: curr_app = ""
        if is_p_ide: curr_ide = ""
        print(f"{GREEN}[SUCCESS] Cleared primary role for {eng_p}.{NC}")
    return curr_app, curr_ide


def _is_safe_delete_dir(raw_path: str, real_home: str) -> Tuple[bool, str]:
    raw = os.path.expanduser(str(raw_path or "").strip())
    if not raw or not os.path.isdir(raw):
        return False, f"Installation directory does not exist: {raw_path}"
    real_p = os.path.realpath(raw)
    home_real = os.path.realpath(real_home)
    protected = {
        "/", "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib64",
        "/opt", "/proc", "/root", "/run", "/sbin", "/sys", "/tmp",
        "/usr", "/usr/local", "/var", home_real,
    }
    if real_p in protected or len(os.path.normpath(real_p).split(os.sep)) < 3:
        return False, f"Refusing to delete protected directory: {real_p}"
    return True, real_p


def _cleanup_shortcuts_for_dir(
    old_path: str,
    real_path: str,
    clone: Optional[Dict[str, Any]],
    real_home: str,
) -> int:
    removed = 0
    local_bin = os.path.join(real_home, ".local", "bin")
    local_apps = os.path.join(real_home, ".local", "share", "applications")
    needles = {old_path.rstrip("/"), real_path.rstrip("/")}

    if os.path.isdir(local_bin):
        for fpath in glob.glob(os.path.join(local_bin, "antigravity*")):
            try:
                if os.path.islink(fpath):
                    target = os.path.realpath(fpath)
                    if any(target == n or target.startswith(n + "/") for n in needles):
                        os.unlink(fpath)
                        removed += 1
                elif os.path.isfile(fpath):
                    with open(fpath, "r", encoding="utf-8", errors="ignore") as f:
                        txt = f.read()
                    if any((n in txt) for n in needles):
                        os.remove(fpath)
                        removed += 1
            except Exception:
                pass

    if os.path.isdir(local_apps):
        for df in glob.glob(os.path.join(local_apps, "*antigravity*.desktop")) + glob.glob(
            os.path.join(local_apps, "*Antigravity*.desktop")
        ):
            try:
                with open(df, "r", encoding="utf-8", errors="ignore") as f:
                    txt = f.read()
                if any((n in txt) for n in needles):
                    os.remove(df)
                    removed += 1
            except Exception:
                pass

    if clone and clone.get("id") not in ("app1", "ide1"):
        for k in ("launcher", "desktop"):
            fp = clone.get(k) or ""
            if fp and os.path.isfile(fp):
                try:
                    os.remove(fp)
                    removed += 1
                except Exception:
                    pass

    if removed and os.path.isdir(local_apps) and os.environ.get("ANTIGRAVITY_TEST") != "1":
        subprocess.run(["update-desktop-database", local_apps], check=False, stderr=subprocess.DEVNULL)
    return removed


def delete_antigravity_installation(
    target_type: str,
    install_dir: str,
    *,
    clone: Optional[Dict[str, Any]] = None,
    remove_shortcuts: bool = True,
    remove_data: bool = False,
    is_primary_app: bool = False,
    is_primary_ide: bool = False,
    real_home: Optional[str] = None,
) -> Dict[str, Any]:
    """Stops processes, removes selected Antigravity binaries, and optionally cleans shortcuts and profile data."""
    home = os.path.expanduser(real_home or REAL_HOME)
    ok, info = _is_safe_delete_dir(install_dir, home)
    if not ok:
        return {"ok": False, "error": info}

    raw_p = os.path.expanduser(str(install_dir).strip())
    real_p = info
    is_ide = "ide" in str(target_type or "").lower()

    _stop_processes_under(raw_p)
    if real_p != raw_p:
        _stop_processes_under(real_p)

    shortcuts_removed = 0
    if remove_shortcuts:
        shortcuts_removed = _cleanup_shortcuts_for_dir(raw_p, real_p, clone, home)

    data_removed: List[str] = []
    if remove_data:
        candidates: List[str] = []
        cid = clone.get("id", "") if clone else ""
        p_dir = clone.get("profile_dir", "") if clone else ""
        if cid == "app1" or (not clone and is_primary_app and not is_ide):
            candidates.append(os.path.join(home, ".config", "Antigravity"))
        elif cid == "ide1" or (not clone and is_primary_ide and is_ide):
            candidates.append(os.path.join(home, ".config", "Antigravity IDE"))
        elif p_dir:
            p_real = os.path.realpath(p_dir)
            home_real = os.path.realpath(home)
            if p_real.startswith(home_real + os.sep) and p_real not in (
                home_real,
                os.path.join(home_real, ".gemini"),
                os.path.join(home_real, ".config"),
                os.path.join(home_real, ".config", "antigravity"),
            ):
                candidates.append(p_dir)
        for dp in candidates:
            if dp and os.path.isdir(dp):
                shutil.rmtree(dp, ignore_errors=True)
                if not os.path.exists(dp):
                    data_removed.append(dp)

    try:
        shutil.rmtree(raw_p)
    except PermissionError:
        if os.environ.get("ANTIGRAVITY_TEST") == "1" or (hasattr(os, "geteuid") and os.geteuid() == 0):
            return {"ok": False, "error": f"Permission denied deleting {raw_p}"}
        try:
            subprocess.run(["sudo", "rm", "-rf", raw_p], check=True)
        except Exception as exc:
            return {"ok": False, "error": f"Failed to delete {raw_p}: {exc}"}
    except Exception as exc:
        return {"ok": False, "error": f"Failed to delete {raw_p}: {exc}"}

    return {
        "ok": True,
        "deleted_path": raw_p,
        "deleted_real_path": real_p,
        "shortcuts_removed": shortcuts_removed,
        "data_removed": data_removed,
    }


def handle_unified_engine_delete(
    eng_p: str,
    is_p_app: bool,
    is_p_ide: bool,
    curr_app: str,
    curr_ide: str,
    custom_paths: List[str],
    u_item: Dict[str, Any],
) -> Tuple[bool, str, str]:
    """Interactive prompt to delete a selected Antigravity installation and repair suite state."""
    name = u_item.get("name", "Antigravity")
    t_type = u_item.get("type", "Antigravity App")
    ver = u_item.get("version", "Unknown")
    shared_cnt = int(u_item.get("shared_engine_count", 1) or 1)

    print(f"\n{RED}--- Delete / Uninstall Selected Antigravity ---{NC}")
    print(f"  • Target:    {name} [{t_type}] (v{ver})")
    print(f"  • Directory: {eng_p}")
    if shared_cnt > 1:
        print(f"{YELLOW}[WARNING] This binary directory is shared across {shared_cnt} configured instances.{NC}")

    conf = input(f"Are you sure you want to DELETE '{eng_p}'? [y/N]: ").strip().lower()
    if conf not in ("y", "yes"):
        print(f"{YELLOW}[INFO] Deletion canceled.{NC}")
        return False, curr_app, curr_ide

    rm_shortcuts_ans = input(f"Also remove launchers & .desktop shortcuts pointing to '{eng_p}'? [Y/n]: ").strip().lower()
    remove_shortcuts = rm_shortcuts_ans not in ("n", "no")
    rm_data_ans = input("Also delete user config/profile data for this Antigravity? [y/N]: ").strip().lower()
    remove_data = rm_data_ans in ("y", "yes")

    res = delete_antigravity_installation(
        t_type,
        eng_p,
        clone=u_item.get("clone"),
        remove_shortcuts=remove_shortcuts,
        remove_data=remove_data,
        is_primary_app=is_p_app,
        is_primary_ide=is_p_ide,
    )
    if not res.get("ok"):
        print(f"{RED}[ERROR] {res.get('error')}{NC}")
        return False, curr_app, curr_ide

    del_real = res.get("deleted_real_path") or os.path.realpath(eng_p)
    custom_paths[:] = [p for p in custom_paths if p and os.path.realpath(p) != del_real and os.path.realpath(p) != os.path.realpath(eng_p)]
    if is_p_app or (curr_app and os.path.realpath(curr_app) == del_real):
        curr_app = ""
    if is_p_ide or (curr_ide and os.path.realpath(curr_ide) == del_real):
        curr_ide = ""
    save_paths_config(curr_app, curr_ide, custom_paths)

    sc_cnt = int(res.get("shortcuts_removed", 0) or 0)
    print(f"{GREEN}[SUCCESS] Deleted Antigravity at {eng_p} (removed {sc_cnt} shortcut(s)).{NC}")
    if os.environ.get("ANTIGRAVITY_TEST") != "1":
        input("\nPress Enter to return to Control Center...")
    return True, curr_app, curr_ide


__all__ = [
    "delete_antigravity_installation",
    "handle_unified_engine_delete",
    "handle_unified_engine_relocate",
    "handle_unified_target_role",
    "handle_unified_patches_and_reinstall",
]

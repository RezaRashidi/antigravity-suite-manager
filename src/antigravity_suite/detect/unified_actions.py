"""
Engine and installation action handlers for unified instances.
"""

from __future__ import annotations

import os
import subprocess
from typing import Any, Dict, List, Tuple

from antigravity_suite.detect.constants import GREEN, NC, RED, YELLOW
from antigravity_suite.detect.path_hygiene import evaluate_install_path
from antigravity_suite.detect.path_relocate import relocate_installation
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


__all__ = [
    "handle_unified_engine_relocate",
    "handle_unified_target_role",
    "handle_unified_patches_and_reinstall",
]

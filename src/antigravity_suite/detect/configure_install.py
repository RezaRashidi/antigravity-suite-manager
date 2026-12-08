"""
Interactive configuration menu for a single detected installation.
"""

from __future__ import annotations

import os
import re
import subprocess
from typing import Any, Dict, List, Tuple

from antigravity_suite.detect.constants import BOLD, CYAN, GREEN, NC, REAL_HOME, RED, YELLOW, get_bin_script
from antigravity_suite.detect.launchers import create_launcher_and_desktop, toggle_keyring_for_path
from antigravity_suite.detect.path_hygiene import evaluate_install_path
from antigravity_suite.detect.path_relocate import relocate_installation
from antigravity_suite.patch.manifest import render_target_patches_lines


def configure_single_installation(item: Dict[str, Any], curr_app: str, curr_ide: str, custom_paths: List[str]) -> Tuple[str, str]:
    while True:
        is_p_app = bool(curr_app and os.path.realpath(item["path"]) == os.path.realpath(curr_app))
        is_p_ide = bool(curr_ide and os.path.realpath(item["path"]) == os.path.realpath(curr_ide))
        role_label = f"{GREEN}[Primary App Target]{NC}" if is_p_app else (f"{GREEN}[Primary IDE Target]{NC}" if is_p_ide else f"{YELLOW}[Secondary]{NC}")

        print(f"\n{CYAN}----------------------------------------------------------------------------------------{NC}")
        print(f"{BOLD}{CYAN}  Configuring: {item['type']} ({item['version']}) in {item['path']}{NC}")
        print(f"{CYAN}----------------------------------------------------------------------------------------{NC}")
        print(f"  • Type: {item['type']} | Version: {item['version']} | Role: {role_label}")
        print(f"  • Path: {item['path']} | Executable: {item['executable'] or 'None'}")
        patch_lines = render_target_patches_lines(item["type"], item["path"])
        if patch_lines:
            print("  • Active Patches:")
            for pl in patch_lines:
                print(pl)
        print("  [1] Change / Relocate Installation Directory Path\n  [2] Set as Suite Target (Primary App / IDE)")
        print("  [3] Re-generate Desktop Launcher & Shortcut\n  [4] Toggle Credential Storage Mode")
        print("  [5] Download & Re-install Latest Binaries\n  [6] Downgrade to Previous Version\n  [0] Done (Return to list)")
        try:
            sub_c = input("Select option [0-6, Default: 0]: ").strip()
        except (KeyboardInterrupt, EOFError):
            break

        if sub_c in ["0", "", "q", "exit"]:
            break
        elif sub_c == "1":
            old_p = item["path"]
            hyg = evaluate_install_path(item["type"], old_p, real_home=REAL_HOME)
            rec = hyg["suggested_path"]
            if hyg["is_non_standard"]:
                print(f"{YELLOW}[NOTICE] Non-standard location ({hyg['reason']}). Recommended: {rec}{NC}")
            new_p = input(f"\nEnter new directory path [current: {old_p}, recommended: {rec}]: ").strip() or rec
            if new_p and os.path.realpath(os.path.expanduser(new_p)) != os.path.realpath(os.path.expanduser(old_p)):
                rm_ans = input(f"Remove old directory {old_p} after transfer? [Y/n]: ").strip().lower()
                res = relocate_installation(
                    target_type=item["type"],
                    old_path=old_p,
                    new_path=new_p,
                    remove_old=rm_ans not in ["n", "no"],
                    make_primary=bool(is_p_app or is_p_ide),
                    real_home=REAL_HOME,
                )
                if not res.get("ok"):
                    print(f"{RED}[ERROR] {res.get('error')}{NC}")
                else:
                    new_real = res["new_path"]
                    item["path"] = new_real
                    exe_name = os.path.basename(item["executable"]) if item["executable"] else ("antigravity-ide" if "IDE" in item["type"] else "antigravity")
                    item["executable"] = os.path.join(new_real, exe_name)
                    item["writable"] = os.access(new_real, os.W_OK)
                    if is_p_app: curr_app = new_real
                    if is_p_ide: curr_ide = new_real
                    if old_p in custom_paths: custom_paths.remove(old_p)
                    if new_real not in custom_paths and new_real not in [curr_app, curr_ide]: custom_paths.append(new_real)
                    print(f"{GREEN}[SUCCESS] Relocated to {new_real} and repaired desktop shortcuts.{NC}")
        elif sub_c == "2":
            r_ans = input("Choose role [1: Primary App, 2: Primary IDE, 3: Clear]: ").strip()
            if r_ans == "1": curr_app = item["path"]; print(f"{GREEN}[SUCCESS] Set as Primary App.{NC}")
            elif r_ans == "2": curr_ide = item["path"]; print(f"{GREEN}[SUCCESS] Set as Primary IDE.{NC}")
            elif r_ans == "3":
                if is_p_app: curr_app = ""
                if is_p_ide: curr_ide = ""
                print(f"{GREEN}[SUCCESS] Cleared primary role.{NC}")
        elif sub_c == "3":
            def_name = re.sub(r"[^a-z0-9_-]+", "-", item["type"].lower())
            cmd_name = input(f"Launcher command name [default: {def_name}]: ").strip() or def_name
            exe_target = item["executable"] if (item["executable"] and os.path.isfile(item["executable"])) else os.path.join(item["path"], "antigravity-ide" if "IDE" in item["type"] else "antigravity")
            create_launcher_and_desktop(cmd_name, item["type"], exe_target, item["path"])
        elif sub_c == "4":
            toggle_keyring_for_path(item["path"])
        elif sub_c == "5":
            c_type = "ide" if "IDE" in item["type"] else "app"
            manage_sh = get_bin_script("manage-antigravity.sh")
            flag = "--ide-dir" if c_type == "ide" else "--app-dir"
            subprocess.run(["bash", manage_sh, "install", c_type, flag, item["path"]], check=False)
        elif sub_c == "6":
            c_type = "ide" if "IDE" in item["type"] else "app"
            manage_sh = get_bin_script("manage-antigravity.sh")
            flag = "--ide-dir" if c_type == "ide" else "--app-dir"
            subprocess.run(["bash", manage_sh, "downgrade", c_type, flag, item["path"]], check=False)
    return curr_app, curr_ide

"""
Terminal status table printer for Antigravity installations and patches.
"""

from __future__ import annotations

import os
import sys

# Ensure local dir is in sys.path
_DIR = os.path.dirname(os.path.abspath(__file__))
if _DIR not in sys.path:
    sys.path.insert(0, _DIR)

from status_env_inspect import (
    check_account2,
    check_cached,
    check_customization_sharing,
    check_history_sharing,
    check_keyring_storage,
    check_write,
    scan_all_installations,
)
from status_inspect import B, BOLD, C, G, NC, R, Y, check_app_rtl, check_ide_rtl, get_app_version, get_ide_version

_SUITE_SRC = os.path.abspath(os.path.join(_DIR, "..", "..", "..", "src"))
if os.path.isdir(_SUITE_SRC) and _SUITE_SRC not in sys.path:
    sys.path.insert(0, _SUITE_SRC)
try:
    from antigravity_suite.detect.path_hygiene import evaluate_install_path
    from antigravity_suite.patch.manifest import format_patch_summary, render_target_patches_lines
except Exception:
    evaluate_install_path = None
    format_patch_summary = None
    render_target_patches_lines = None


def main() -> None:
    app_dir = sys.argv[1] if len(sys.argv) > 1 else ""
    ide_dir = sys.argv[2] if len(sys.argv) > 2 else ""
    prof2_dir = sys.argv[3] if len(sys.argv) > 3 else ""
    app_url = sys.argv[4] if len(sys.argv) > 4 else ""
    ide_url = sys.argv[5] if len(sys.argv) > 5 else ""
    targ_app_ver = sys.argv[6] if len(sys.argv) > 6 else ""
    targ_ide_ver = sys.argv[7] if len(sys.argv) > 7 else ""
    cache_dir = sys.argv[8] if len(sys.argv) > 8 else os.path.join(os.path.expanduser("~"), ".cache", "antigravity-suite")
    real_user = sys.argv[9] if len(sys.argv) > 9 else os.environ.get("USER", "user")
    acc1_theme = sys.argv[10] if len(sys.argv) > 10 else "black"
    acc2_theme = sys.argv[11] if len(sys.argv) > 11 else "black"
    acc2_recolor = sys.argv[12].lower() in ["true", "1", "yes"] if len(sys.argv) > 12 else True
    ide_theme = sys.argv[13] if len(sys.argv) > 13 else "white"
    real_home = sys.argv[14] if len(sys.argv) > 14 else os.path.expanduser("~")
    local_bin = sys.argv[15] if len(sys.argv) > 15 else os.path.join(real_home, ".local", "bin")

    app_ver, ide_ver = get_app_version(app_dir), get_ide_version(ide_dir)
    has_acc2 = os.path.isfile(os.path.join(local_bin, "antigravity-acc2")) and os.path.isdir(prof2_dir)
    app_st = f"{G}Up-to-date{NC}" if (app_ver and app_ver == targ_app_ver) else (f"{Y}Update Available{NC}" if app_ver else f"{R}Not Installed{NC}")
    ide_st = f"{G}Up-to-date{NC}" if (ide_ver and ide_ver == targ_ide_ver) else (f"{Y}Update Available{NC}" if ide_ver else f"{R}Not Installed{NC}")
    app_rtl, ide_rtl = check_app_rtl(app_dir), check_ide_rtl(ide_dir)

    print(f"{C}========================================================================================{NC}")
    print(f"{BOLD}{C}                    Antigravity Suite Version & Patch Inspection                        {NC}")
    print(f"{C}========================================================================================{NC}")
    print(f"{BOLD}{B}Target                 Installed    Latest Available  Status          RTL Patch{NC}")
    print(f"----------------------------------------------------------------------------------------")
    app_tgt = "Antigravity (Acc 1&2)" if has_acc2 else "Antigravity App"
    print(f"{app_tgt:<23}{app_ver or 'N/A':<12} {targ_app_ver:<17} {app_st:<24} {app_rtl}")
    print(f"{'Antigravity IDE':<23}{ide_ver or 'N/A':<12} {targ_ide_ver:<17} {ide_st:<24} {ide_rtl}")
    print(f"----------------------------------------------------------------------------------------")
    if render_target_patches_lines:
        print(f"{BOLD}Active Patches & Versions:{NC}")
        if os.path.isdir(app_dir):
            print(f"  {B}Antigravity App ({app_dir}){NC} — {format_patch_summary('app', app_dir, real_home)}")
            for line in render_target_patches_lines("app", app_dir, real_home):
                print(line)
        if os.path.isdir(ide_dir):
            print(f"  {B}Antigravity IDE ({ide_dir}){NC} — {format_patch_summary('ide', ide_dir, real_home)}")
            for line in render_target_patches_lines("ide", ide_dir, real_home):
                print(line)
        print(f"----------------------------------------------------------------------------------------")
    print(f"{BOLD}Detected System Installations:{NC}")
    installs = scan_all_installations()
    if installs:
        for itype, iver, ipath in installs:
            tag = f" {G}[Primary App]{NC}" if (app_dir and os.path.realpath(ipath) == os.path.realpath(app_dir)) else (f" {G}[Primary IDE]{NC}" if (ide_dir and os.path.realpath(ipath) == os.path.realpath(ide_dir)) else "")
            warn_tag = ""
            if evaluate_install_path:
                hyg = evaluate_install_path(itype, ipath, real_home)
                if hyg["is_non_standard"]:
                    warn_tag = f" {Y}[Non-Standard: {hyg['reason']} -> Run 'manage-antigravity.sh relocate']{NC}"
            print(f"  • {itype:<20} v{iver:<10} in {ipath}{tag}{warn_tag}")
    else:
        print(f"  {Y}None detected outside default locations.{NC}")
    print(f"----------------------------------------------------------------------------------------")
    print(f"{BOLD}Package Cache Status in {cache_dir}:{NC}")
    print(f"  • Antigravity App:        {check_cached(cache_dir, 'Antigravity-App', targ_app_ver)}")
    print(f"  • Antigravity IDE:        {check_cached(cache_dir, 'Antigravity-IDE', targ_ide_ver)}")
    print(f"----------------------------------------------------------------------------------------")
    print(f"{BOLD}Icon & Appearance Themes:{NC}")
    if has_acc2:
        print(f"  • Antigravity (Acc 1):    {acc1_theme.capitalize()} Icon Theme")
        rc_badge = f"{G}Violet/Magenta Glow (Recolored){NC}" if acc2_recolor else f"{Y}Original Colors (No Recolor){NC}"
        print(f"  • Antigravity (Acc 2):    {acc2_theme.capitalize()} Icon Theme | {rc_badge}")
    else:
        print(f"  • Antigravity App:        {acc1_theme.capitalize()} Icon Theme")
    print(f"  • Antigravity IDE:        {ide_theme.capitalize()} Icon Theme")
    print(f"----------------------------------------------------------------------------------------")
    print(f"{BOLD}Environment & Permissions:{NC}")
    if has_acc2:
        print(f"  • Account 2 Status:       {check_account2(prof2_dir)}")
    print(f"  • Keyring Storage Mode:   {check_keyring_storage(real_home, local_bin, prof2_dir)}")
    print(f"  • History Sharing:        {check_history_sharing(prof2_dir)}")
    print(f"  • Customizations Sharing: {check_customization_sharing(prof2_dir)}")
    print(f"  • App Dir Ownership:      {check_write(app_dir, real_user)}")
    print(f"  • IDE Dir Ownership:      {check_write(ide_dir, real_user)}")
    print(f"  • Discovered App URL:     {app_url}\n  • Discovered IDE URL:     {ide_url}")
    print(f"{C}========================================================================================{NC}")


if __name__ == "__main__":
    main()

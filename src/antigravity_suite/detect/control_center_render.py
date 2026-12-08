"""
Control Center Overview Terminal Rendering Engine.
"""

from __future__ import annotations

import os
from typing import Any, Dict, List
from antigravity_suite.detect.constants import BLUE, BOLD, CYAN, GREEN, NC, REAL_HOME, YELLOW
from antigravity_suite.detect.path_hygiene import evaluate_install_path
from antigravity_suite.patch.manifest import format_patch_summary


def render_control_center_overview(unified: List[Dict[str, Any]]) -> None:
    print(f"\n{CYAN}========================================================================================{NC}")
    print(f"{BOLD}{CYAN}                     Antigravity Suite Manager - Control Center                         {NC}")
    print(f"{CYAN}========================================================================================{NC}")
    print(f"{BOLD}{BLUE}[ DETECTED ANTIGRAVITY SUITE INSTANCES ({len(unified)}) ]{NC}")
    print("----------------------------------------------------------------------------------------")
    for idx, item in enumerate(unified, 1):
        v_str = f"v{item['version']}" if item["version"] != "Unknown" else "Unknown"
        lnch = os.path.basename(item["launcher"]) if item["launcher"] else "None"
        h_mode = item["history_mode"]
        s_mode = item.get("skills_mode", "Shared")
        a_mode = item.get("accounts_mode", "Shared")
        r_port = item.get("router_port", 41999)
        shared_cnt = item.get("shared_engine_count", 1)
        h_short = "Shared" if ("Shared" in h_mode or "Master" in h_mode) else ("Isol" if h_mode != "N/A" else "N/A")
        s_short = "Shared" if ("Shared" in s_mode or "Master" in s_mode) else ("Isol" if s_mode != "N/A" else "N/A")
        a_short = "Shared" if ("Shared" in a_mode or "Master" in a_mode) else (f"Isol:{r_port}" if a_mode != "N/A" else "N/A")
        h_tag = f"{GREEN}{h_short}{NC}" if h_short == "Shared" else (f"{YELLOW}{h_short}{NC}" if h_short == "Isol" else f"{BLUE}{h_short}{NC}")
        s_tag = f"{GREEN}{s_short}{NC}" if s_short == "Shared" else (f"{YELLOW}{s_short}{NC}" if s_short == "Isol" else f"{BLUE}{s_short}{NC}")
        a_tag = f"{GREEN}{a_short}{NC}" if a_short == "Shared" else (f"{YELLOW}{a_short}{NC}" if a_short.startswith("Isol") else f"{BLUE}{a_short}{NC}")
        bin_note = f"{YELLOW}[shared x{shared_cnt}]{NC}" if shared_cnt > 1 else ""
        hyg = evaluate_install_path(item.get("type", ""), item.get("engine_path", ""), real_home=REAL_HOME)
        path_warn = f" {YELLOW}[Non-Standard Path -> Use RM]{NC}" if hyg["is_non_standard"] else ""
        print(f"  [{idx}] {item['name']:<32} {v_str:<8} {item['engine_path']} {bin_note}{path_warn}")
        print(f"      Chats: {h_tag} | Skills: {s_tag} | Accounts: {a_tag} | Launcher: {lnch}")
        print(f"      Patches: {format_patch_summary(item['type'], item['engine_path'])}")
    print("----------------------------------------------------------------------------------------")
    print(f"{BOLD}Select an installation or clone [1-{len(unified)}] to EDIT its settings.{NC}\n")
    print(f"{BOLD}{CYAN}[ INSTANCES & PROFILES ]{NC}")
    print("  [C] Create Clone Profile     [L] Launch Instance          [H] Migrate Chats (v2.5->v2.6)")
    print("  [B] History Backups          [E] Export Archive           [I] Import Archive")
    print("  [RM] Relocate Non-Standard Path & Repair Shortcuts\n")
    print(f"{BOLD}{CYAN}[ INSTALLATION & UPDATES ]{NC}")
    print("  [N] Install New Binary       [U] Smart Update All         [W] Step-by-Step Wizard")
    print("  [S] Run Setup Step (1-8)     [V] Version & Status Table   [P] Update Repository")
    print("  [Z] Uninstall Apps & Data\n")
    print(f"{BOLD}{CYAN}[ PATCHES & CUSTOMIZATION ]{NC}")
    print("  [T] Multi-Account Selector   [R] RTL Typography Patch     [CM] Custom Models UI Patch")
    print("  [EX] Flags, Fork, Cost & IDE [WB] X11 Window Bounds Fix   [SA] Subagents Swarm Patch")
    print("  [AU] Auto-Updater UI Patch   [G] Keyring Storage Mode     [O] Icons & Visual Theme")
    print("  [AP] Apply All Patches       [UA] Unpatch All Patches     [X] Clean Data & Cache\n")
    print(f"{BOLD}{CYAN}[ ACCOUNTS & SYSTEM ]{NC}")
    print("  [A] Multi-Account Manager    [M] Live Request Traffic     [K] Speed Benchmark")
    print("  [TU] Token Usage & Cost      [D] Restart Services         [Q] Exit Setup")
    print(f"{CYAN}========================================================================================{NC}")

"""
Display formatter and prompt renderer for unified instance configuration.
"""

from __future__ import annotations

from typing import Any, Dict

from antigravity_suite.detect.constants import BLUE, BOLD, CYAN, GREEN, NC, YELLOW
from antigravity_suite.patch.manifest import render_target_patches_lines


def render_unified_header(u_item: Dict[str, Any], c: Dict[str, Any] | None, p_dir: str, launcher_f: str, is_shared: bool, h_mode: str, is_normal_keyring: bool, k_mode: str, running: bool, eng_p: str, eng_v: str, role_label: str, linked_bin: str, eng: Dict[str, Any] | None) -> None:
    print(f"\n{CYAN}----------------------------------------------------------------------------------------{NC}")
    print(f"{BOLD}{CYAN}  Configuring: {u_item['name']} [{u_item['type']}]{NC}\n{CYAN}----------------------------------------------------------------------------------------{NC}")
    if c:
        s_mode = c.get("skills_mode", "Shared")
        a_mode = c.get("accounts_mode", "Shared")
        r_port = c.get("router_port", 41999)
        s_col = GREEN if "Shared" in s_mode else YELLOW
        a_col = GREEN if "Shared" in a_mode else YELLOW
        print(f"  • Profile:  {p_dir} | Launcher: {launcher_f}")
        print(f"  • Chats:    {GREEN if is_shared else YELLOW}{h_mode}{NC} | Skills: {s_col}{s_mode}{NC} | Accounts: {a_col}{a_mode}{NC} (Router :{r_port})")
        print(f"  • Keyring:  {GREEN if is_normal_keyring else BLUE}{k_mode}{NC} | Process: {GREEN if running else NC}{'Running' if running else 'Stopped'}{NC}")
    shared_cnt = u_item.get("shared_engine_count", 1)
    shared_warn = f" {YELLOW}(Shared binary across {shared_cnt} instances — patches affect all of them){NC}" if shared_cnt > 1 else ""
    print(f"  • Engine:   {eng_p} (v{eng_v}) {role_label}{shared_warn}")
    print(f"  • Binary:   {linked_bin or (eng.get('executable') if eng else 'Default')}")
    patch_lines = render_target_patches_lines(u_item.get("type", ""), eng_p)
    if patch_lines:
        print(f"  • Patches:")
        for pl in patch_lines:
            print(pl)
    print(f"----------------------------------------------------------------------------------------")
    if c:
        print(f"{BOLD}Profile & Isolation Settings:{NC}")
        print("  [1] Toggle Chats / History Mode   [SK] Toggle Skills & Rules Mode")
        print("  [AC] Toggle Accounts & Port Mode  [2] Toggle Credential Storage Mode")
        print("  [3] Change Linked Binary          [4] Re-generate Launcher & Icons")
        print("  [5] Relocate / Rename Profile     [6] Manage Clone Profile")
        print(f"\n{BOLD}Engine & Installation Settings:{NC}")
        print("  [7] Change / Relocate Directory   [8] Download & Re-install Latest Binaries")
        print("  [9] Set as Suite Primary Target   [U] Smart Update Engine & Patches")
        print("  [D] Delete / Uninstall Antigravity")
        print(f"\n{BOLD}Patches & Customizations for this Engine:{NC}")
        print("  [T] Multi-Account Selector        [EX] Flags, Fork, Cost & IDE")
        print("  [CM] Custom Models UI Patch       [R] Apply RTL Typography Patch")
        print("  [SA] Subagents Swarm Patch        [AU] Auto-Updater Patch")
        print("  [WB] X11 Window Bounds Fix        [AP] Apply All Patches")
        print("  [UA] Unpatch All Patches          [0] Done (Return)")
    else:
        print(f"{BOLD}Engine & Installation Settings:{NC}")
        print("  [1] Relocate Directory            [2] Set Primary Target")
        print("  [3] Re-generate Launcher          [4] Toggle Keyring Storage")
        print("  [5] Download & Re-install         [U] Smart Update Engine & Patches")
        print("  [D] Delete / Uninstall Antigravity")
        print(f"\n{BOLD}Patches & Customizations for this Engine:{NC}")
        print("  [T] Multi-Account Selector        [EX] Flags, Fork, Cost & IDE")
        print("  [CM] Custom Models UI Patch       [R] Apply RTL Typography Patch")
        print("  [SA] Subagents Swarm Patch        [AU] Auto-Updater Patch")
        print("  [WB] X11 Window Bounds Fix        [AP] Apply All Patches")
        print("  [UA] Unpatch All Patches          [0] Done (Return)")
    print(f"{CYAN}----------------------------------------------------------------------------------------{NC}")

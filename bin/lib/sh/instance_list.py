"""
Multi-instance inventory listing table generator.
"""

from __future__ import annotations

import glob
import os
import re
import subprocess
import sys

G, Y, B, C, NC, BOLD = '\033[1;32m', '\033[1;33m', '\033[1;38;5;75m', '\033[1;36m', '\033[0m', '\033[1m'


def _read_launcher_info(launcher_path: str) -> tuple[bool, int, str]:
    isolated_accts = False
    port = 41999
    binary = ""
    if launcher_path and os.path.isfile(launcher_path):
        try:
            txt = open(launcher_path, "r", errors="ignore").read()
            if 'ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS="1"' in txt:
                isolated_accts = True
            m = re.search(r'ANTIGRAVITY_ROUTER_PORT="?(\d+)"?', txt)
            if m:
                port = int(m.group(1))
            mb = re.search(r'exec\s+"([^"]+)"', txt)
            if mb:
                binary = os.path.dirname(mb.group(1))
        except Exception:
            pass
    return isolated_accts, port, binary


def _probe_clone_modes(profile_dir: str, launcher_path: str, is_primary: bool = False) -> tuple[str, str, int, str]:
    iso_flag, port, binary = _read_launcher_info(launcher_path)
    if is_primary:
        return f"{G}Master{NC}", f"{G}Master{NC}", 41999, binary
    skills_shared = os.path.islink(os.path.join(profile_dir, ".gemini", "config"))
    acct_dir = os.path.join(profile_dir, ".config", "antigravity")
    accts_shared = (not iso_flag) and (os.path.islink(acct_dir) or not os.path.isdir(acct_dir))
    s_str = f"{G}Shared{NC}" if skills_shared else f"{Y}Isolated{NC}"
    a_str = f"{G}Shared{NC}" if accts_shared else f"{Y}Isolated{NC}"
    return s_str, a_str, port, binary


def _pad_ansi(text: str, width: int) -> str:
    raw = re.sub(r'\033\[[0-9;]*m', '', text)
    return text + (' ' * max(1, width - len(raw)))


def main() -> None:
    real_home = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser('~')
    p2_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.join(real_home, '.antigravity-profile2')

    print(f"{C}================================================================================================================={NC}")
    print(f"{BOLD}{C}                                  Antigravity Suite Multi-Instance Inventory                                     {NC}")
    print(f"{C}================================================================================================================={NC}")
    print(f"{BOLD}{B}Instance Name        Type  Chats     Skills    Accounts  Port   Status   Engine Dir                  Launcher{NC}")
    print(f"---------------------------------------------------------------------------------------------------------------------")

    instances = []
    p1_running = False
    try:
        from antigravity_suite.detect.process import is_acc1_running
        p1_running = is_acc1_running(real_home)
    except Exception:
        target_udd = os.path.realpath(f"{real_home}/.config/Antigravity")
        try:
            for pid in subprocess.run(["pgrep", "-f", "Antigravity"], capture_output=True, text=True).stdout.strip().split():
                try:
                    with open(f"/proc/{pid}/cmdline", "r", errors="ignore") as f:
                        cmd = f.read()
                        if "antigravity-ide" in cmd.lower() or "antigravity ide" in cmd or "crashpad" in cmd.lower():
                            continue
                        cmd_parts = [p for p in cmd.split("\x00") if p]
                        udd = next((p.split("=", 1)[1] for p in cmd_parts if p.startswith("--user-data-dir=")), None)
                        if udd and os.path.realpath(os.path.expanduser(udd)) == target_udd:
                            p1_running = True
                            break
                except Exception: pass
        except Exception: pass
    acc2_lnch = os.path.join(real_home, ".local", "bin", "antigravity-acc2")
    p2_running = subprocess.run(["pgrep", "-f", "antigravity-profile2.*Antigravity"], capture_output=True).returncode == 0
    has_acc2 = os.path.isdir(p2_dir) and (os.path.isfile(acc2_lnch) or p2_running)
    custom_apps = [p for p in sorted(glob.glob(os.path.join(real_home, ".antigravity-profile-app-*"))) if ".bak" not in p and ".removed" not in p]
    has_other_apps = has_acc2 or bool(custom_apps)

    app_name = "Antigravity (Acc 1)" if has_other_apps else "Antigravity"
    app_lnch_rel = "~/.local/bin/antigravity-1" if (has_other_apps or not os.path.isfile(os.path.join(real_home, ".local/bin/antigravity"))) else "~/.local/bin/antigravity"
    app_lnch_abs = os.path.expanduser(app_lnch_rel.replace("~", real_home, 1))
    s1, a1, pt1, b1 = _probe_clone_modes(real_home, app_lnch_abs, is_primary=True)
    instances.append((app_name, "App", f"{G}Master{NC}", s1, a1, pt1, f"{G}Running{NC}" if p1_running else "Stopped", b1 or "-", app_lnch_rel))

    if has_acc2:
        p2_shared = os.path.islink(os.path.join(p2_dir, ".gemini", "antigravity"))
        s2, a2, pt2, b2 = _probe_clone_modes(p2_dir, acc2_lnch)
        instances.append(("Antigravity (Acc 2)", "App", f"{G}Shared{NC}" if p2_shared else f"{Y}Isolated{NC}", s2, a2, pt2, f"{G}Running{NC}" if p2_running else "Stopped", b2 or "-", "~/.local/bin/antigravity-acc2"))

    for p in custom_apps:
        name = os.path.basename(p).replace(".antigravity-profile-app-", "")
        is_shared = os.path.islink(os.path.join(p, ".gemini", "antigravity"))
        is_run = subprocess.run(["pgrep", "-f", f"{os.path.basename(p)}.*Antigravity"], capture_output=True).returncode == 0
        lnch_abs = os.path.join(real_home, ".local", "bin", f"antigravity-app-{name}")
        sk, ac, pt, bn = _probe_clone_modes(p, lnch_abs)
        instances.append((f"App ({name})", "App", f"{G}Shared{NC}" if is_shared else f"{Y}Isolated{NC}", sk, ac, pt, f"{G}Running{NC}" if is_run else "Stopped", bn or "-", f"~/.local/bin/antigravity-app-{name}"))

    custom_ides = [p for p in sorted(glob.glob(os.path.join(real_home, ".antigravity-ide-profile-*"))) if ".bak" not in p and ".removed" not in p]
    ide_shared = os.path.islink(os.path.join(real_home, ".gemini", "antigravity-ide", "conversations"))
    ide_run = subprocess.run(["pgrep", "-f", "antigravity-ide"], capture_output=True).returncode == 0
    ide_name = "Antigravity IDE (1)" if custom_ides else "Antigravity IDE"
    ide_lnch_abs = os.path.join(real_home, ".local", "bin", "antigravity-ide")
    si, ai, pti, bi = _probe_clone_modes(real_home, ide_lnch_abs, is_primary=True)
    instances.append((ide_name, "IDE", f"{G}Shared{NC}" if ide_shared else f"{Y}Isolated{NC}", si, ai, pti, f"{G}Running{NC}" if ide_run else "Stopped", bi or "-", "~/.local/bin/antigravity-ide"))

    for p in custom_ides:
        name = os.path.basename(p).replace(".antigravity-ide-profile-", "")
        is_shared = os.path.islink(os.path.join(p, ".gemini", "antigravity-ide", "conversations")) or os.path.islink(os.path.join(p, ".gemini", "antigravity-ide"))
        is_run = subprocess.run(["pgrep", "-f", f"{os.path.basename(p)}"], capture_output=True).returncode == 0
        lnch_abs = os.path.join(real_home, ".local", "bin", f"antigravity-ide-{name}")
        sk, ac, pt, bn = _probe_clone_modes(p, lnch_abs)
        instances.append((f"IDE ({name})", "IDE", f"{G}Shared{NC}" if is_shared else f"{Y}Isolated{NC}", sk, ac, pt, f"{G}Running{NC}" if is_run else "Stopped", bn or "-", f"~/.local/bin/antigravity-ide-{name}"))

    bin_counts = {}
    for row in instances:
        b = row[7]
        if b and b != "-":
            bin_counts[b] = bin_counts.get(b, 0) + 1

    for iname, itype, chats_m, skills_m, accts_m, port, istat, bdir, ilnch in instances:
        bdisp = f"{bdir} (x{bin_counts[bdir]})" if bin_counts.get(bdir, 0) > 1 else bdir
        print(
            f"{iname:<20} {itype:<5} "
            f"{_pad_ansi(chats_m, 10)}{_pad_ansi(skills_m, 10)}{_pad_ansi(accts_m, 10)}"
            f"{str(port):<7}{_pad_ansi(istat, 9)}{bdisp:<28}{ilnch}"
        )
    print(f"{C}================================================================================================================={NC}")
    if any(v > 1 for v in bin_counts.values()):
        print(f"{Y}[NOTE]{NC} Instances showing (xN) share the same Engine Dir — patches applied to that engine apply to all N instances.")


if __name__ == '__main__':
    main()

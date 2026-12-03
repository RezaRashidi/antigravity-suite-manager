"""
Scanning of Primary IDE and custom IDE clones/profiles.
"""

from __future__ import annotations

import glob
import os
import subprocess
from typing import Any, Dict, List

from antigravity_suite.detect.constants import REAL_HOME
from antigravity_suite.detect.process import is_main_ide_running


def _detect_ide_profile_modes(profile_dir: str, launcher_f: str, is_primary: bool = False) -> tuple[str, str, int]:
    if is_primary:
        return "Master Shared", "Master Shared", 41999
    cfg_path = os.path.join(profile_dir, ".gemini", "config")
    skills_shared = os.path.islink(cfg_path)
    acct_path = os.path.join(profile_dir, ".config", "antigravity")
    accounts_shared = os.path.islink(acct_path) or not os.path.isdir(acct_path)
    port = 41999
    if launcher_f and os.path.isfile(launcher_f):
        try:
            txt = open(launcher_f, "r", errors="ignore").read()
            if 'ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS="1"' in txt:
                accounts_shared = False
            import re
            m = re.search(r'ANTIGRAVITY_ROUTER_PORT="?(\d+)"?', txt)
            if m:
                port = int(m.group(1))
        except Exception:
            pass
    return ("Shared" if skills_shared else "Isolated"), ("Shared" if accounts_shared else "Isolated"), port


def _is_normal_ide(cache_f: str, launcher_f: str) -> bool:
    if os.path.isfile(cache_f): return True
    if launcher_f and os.path.isfile(launcher_f):
        try:
            with open(launcher_f, "r", errors="ignore") as f:
                if "--password-store=basic" in f.read(): return True
        except Exception: pass
    k_conf = os.path.join(REAL_HOME, ".config", "antigravity", "keyring.conf")
    if os.path.isfile(k_conf):
        try:
            with open(k_conf, "r") as f: return 'KEYRING_MODE_IDE="normal"' in f.read()
        except Exception: pass
    return False


def scan_ide_clones(curr_ide: str = "", real_home: str | None = None) -> List[Dict[str, Any]]:
    home = real_home or REAL_HOME
    local_bin, local_apps = os.path.join(home, ".local", "bin"), os.path.join(home, ".local", "share", "applications")
    clones: List[Dict[str, Any]] = []

    ide_profile = os.path.join(home, ".gemini", "antigravity-ide")
    ide_launcher = os.path.join(local_bin, "antigravity-ide")
    ide_desktop = os.path.join(local_apps, "antigravity-ide.desktop")
    ide_running = is_main_ide_running(home)
    ide_shared = os.path.islink(os.path.join(ide_profile, "conversations"))
    ide_cache = os.path.join(home, ".gemide", "cache", "antigravity-keyring-unavailable")
    if not os.path.isfile(ide_cache):
        ide_cache = os.path.join(home, ".gemini", "antigravity-ide", "cache", "antigravity-keyring-unavailable")

    ide_norm = _is_normal_ide(ide_cache, ide_launcher)
    if ide_norm and not os.path.isfile(ide_cache):
        try:
            os.makedirs(os.path.dirname(ide_cache), exist_ok=True); open(ide_cache, "a").close()
        except Exception: pass

    custom_ides = [p for p in sorted(glob.glob(os.path.join(home, ".antigravity-ide-profile-*"))) if ".bak" not in p and ".removed" not in p and os.path.isdir(p)]
    if os.path.isfile(ide_launcher) or os.path.isfile(ide_desktop) or (curr_ide and os.path.isdir(curr_ide)):
        clones.append({
            "id": "ide1", "name": "Antigravity IDE" if not custom_ides else "Antigravity IDE (Primary)", "type": "IDE", "role": "Primary IDE",
            "profile_dir": ide_profile, "launcher": ide_launcher if os.path.isfile(ide_launcher) else (curr_ide if os.path.isdir(curr_ide) else "Default binary"),
            "desktop": ide_desktop, "wm_class": "antigravity-ide",
            "history_mode": "Shared 3-Way Sync" if ide_shared else "Isolated Private",
            "skills_mode": "Master Shared", "accounts_mode": "Master Shared", "router_port": 41999,
            "keyring_mode": "Normal (File Storage)" if ide_norm else "GNOME Keyring",
            "status": "Running" if ide_running else "Stopped",
        })

    for p in custom_ides:
        cname = os.path.basename(p).replace(".antigravity-ide-profile-", "")
        c_running = subprocess.run(["pgrep", "-f", f"{os.path.basename(p)}"], capture_output=True).returncode == 0
        c_shared = os.path.islink(os.path.join(p, ".gemini", "antigravity-ide", "conversations")) or os.path.islink(os.path.join(p, ".gemini", "antigravity-ide"))
        c_cache = os.path.join(p, ".gemini", "cache", "antigravity-keyring-unavailable")
        c_lnch = os.path.join(local_bin, f"antigravity-ide-{cname}")
        c_skills, c_accts, c_port = _detect_ide_profile_modes(p, c_lnch)
        clones.append({
            "id": f"ide-{cname}", "name": f"Antigravity IDE ({cname})", "type": "IDE Clone",
            "role": f"Custom IDE ({cname})", "profile_dir": p, "launcher": c_lnch,
            "desktop": os.path.join(local_apps, f"antigravity-ide-{cname}.desktop"),
            "wm_class": f"antigravity-ide-{cname}", "history_mode": "Shared 3-Way Sync" if c_shared else "Isolated Private",
            "skills_mode": c_skills, "accounts_mode": c_accts, "router_port": c_port,
            "keyring_mode": "Normal (File Storage)" if _is_normal_ide(c_cache, c_lnch) else "GNOME Keyring",
            "status": "Running" if c_running else "Stopped",
        })

    return clones

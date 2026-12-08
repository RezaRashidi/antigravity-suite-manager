"""
Installation path hygiene evaluator for detecting non-standard user extractions
(e.g. ~/Downloads, ~/Desktop, ~/Documents, /tmp, home root) and suggesting clean target paths.
"""

from __future__ import annotations

import os
from typing import Any, Dict, List, Optional


_NON_STANDARD_DIR_NAMES = {"downloads", "desktop", "documents", "tmp", "temp", "trash"}


def _norm_real(p: str) -> str:
    return os.path.realpath(os.path.expanduser(p)) if p else ""


def get_standard_roots(real_home: Optional[str] = None) -> List[str]:
    rh = _norm_real(real_home or os.environ.get("REAL_HOME") or os.path.expanduser("~"))
    return [
        "/opt",
        "/usr/share",
        "/usr/local/share",
        os.path.join(rh, ".local", "share"),
        os.path.join(rh, "opt"),
    ]


def suggest_standard_path(install_type: str, real_home: Optional[str] = None) -> str:
    """Returns the best standard installation directory (prefers /opt if writable, else ~/.local/share)."""
    rh = _norm_real(real_home or os.environ.get("REAL_HOME") or os.path.expanduser("~"))
    is_ide = "ide" in str(install_type or "").lower()
    sys_cand = "/opt/antigravity-ide" if is_ide else "/opt/Antigravity-x64"
    user_cand = os.path.join(rh, ".local", "share", "antigravity-ide" if is_ide else "antigravity")

    if os.path.isdir(sys_cand) and os.access(sys_cand, os.W_OK):
        return sys_cand
    if not os.path.exists(sys_cand) and os.path.isdir("/opt") and os.access("/opt", os.W_OK):
        return sys_cand
    return user_cand


def evaluate_install_path(
    install_type: str,
    install_path: str,
    real_home: Optional[str] = None,
) -> Dict[str, Any]:
    """Classifies whether an installation path is standard or non-standard and recommends a target."""
    rh = _norm_real(real_home or os.environ.get("REAL_HOME") or os.path.expanduser("~"))
    rp = _norm_real(install_path)
    suggested = suggest_standard_path(install_type, real_home=rh)

    if not rp:
        return {"is_non_standard": False, "reason": "", "suggested_path": suggested}

    std_roots = get_standard_roots(rh)
    for root in std_roots:
        r_norm = _norm_real(root)
        if rp == r_norm or rp.startswith(r_norm + os.sep):
            return {"is_non_standard": False, "reason": "", "suggested_path": suggested}

    # Check common manual extraction folders under HOME (Downloads, Desktop, Documents, home root)
    rel_home: Optional[str] = None
    try:
        rel = os.path.relpath(rp, rh)
        if not rel.startswith(".."):
            rel_home = rel
    except Exception:
        rel_home = None

    if rel_home and rel_home != ".":
        parts = [p for p in rel_home.split(os.sep) if p]
        if parts:
            first_lower = parts[0].lower()
            if first_lower in _NON_STANDARD_DIR_NAMES:
                return {
                    "is_non_standard": True,
                    "reason": f"Extracted in ~/{parts[0]}",
                    "suggested_path": suggested,
                }
            if len(parts) == 1 and parts[0].lower() not in {"opt"} and not parts[0].startswith("."):
                return {
                    "is_non_standard": True,
                    "reason": "Extracted directly under home root",
                    "suggested_path": suggested,
                }

    if rp.startswith("/tmp/") or rp == "/tmp" or rp.startswith("/var/tmp/"):
        return {
            "is_non_standard": True,
            "reason": "Extracted inside temporary directory",
            "suggested_path": suggested,
        }

    return {
        "is_non_standard": True,
        "reason": "Installed outside standard locations (/opt, /usr/share, ~/.local/share)",
        "suggested_path": suggested,
    }

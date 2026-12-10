"""
Patch Version Registry & Manifest Inspection for Antigravity App and IDE Targets.
"""

from __future__ import annotations

import json
import os
import struct
from pathlib import Path
from typing import Any, Dict, List, Optional

G, Y, R, B, C, NC, BOLD = (
    "\033[1;32m",
    "\033[1;33m",
    "\033[1;31m",
    "\033[1;38;5;75m",
    "\033[1;36m",
    "\033[0m",
    "\033[1m",
)

_DEFAULT_PATCHES: Dict[str, Dict[str, Any]] = {
    "rtl": {"label": "RTL Typography", "version": "2.1.0", "targets": ["app", "ide"]},
    "selector": {"label": "Multi-Account & Router", "version": "3.2.0", "targets": ["app", "ide"]},
    "experiments": {"label": "Experiment Flags & UI", "version": "3.0.0", "targets": ["app", "ide"]},
    "fork": {"label": "Conversation Forking", "version": "1.2.0", "targets": ["app", "ide"]},
    "open_ide": {"label": "Open in IDE Button", "version": "1.1.0", "targets": ["app"]},
    "context_cost": {"label": "Context, Cost & Defaults", "version": "1.0.0", "targets": ["app", "ide"]},
    "share": {"label": "LAN Chat Share & Server", "version": "1.0.0", "targets": ["app", "ide"]},
    "models": {"label": "Custom Models UI/Bridge", "version": "1.3.0", "targets": ["app", "ide"]},
    "window_bounds": {"label": "X11 Window Bounds", "version": "1.1.0", "targets": ["app"]},
    "auto_updater": {"label": "In-App Auto-Updater", "version": "1.0.0", "targets": ["app", "ide"]},
}


def _find_registry_path() -> Optional[Path]:
    here = Path(__file__).resolve()
    candidates = [
        here.parents[3] / "bin" / "lib" / "patch" / "patch_versions.json",
        Path(os.environ.get("ANTIGRAVITY_SUITE_DIR", "")) / "bin" / "lib" / "patch" / "patch_versions.json",
        Path(os.environ.get("REAL_HOME", os.path.expanduser("~"))) / ".local" / "bin" / "lib" / "patch" / "patch_versions.json",
    ]
    for c in candidates:
        if c and c.is_file():
            return c
    return None


def load_patch_registry() -> Dict[str, Dict[str, Any]]:
    rp = _find_registry_path()
    if rp:
        try:
            data = json.loads(rp.read_text(encoding="utf-8"))
            patches = data.get("patches")
            if isinstance(patches, dict) and patches:
                return patches
        except Exception:
            pass
    return dict(_DEFAULT_PATCHES)


def read_asar_entry(asar_path: str, parts: List[str]) -> Optional[bytes]:
    if not asar_path or not os.path.isfile(asar_path):
        return None
    try:
        with open(asar_path, "rb") as f:
            hdr_prefix = f.read(16)
            if len(hdr_prefix) < 16:
                return None
            _magic, header_size, _header_obj_size, json_len = struct.unpack("<IIII", hdr_prefix)
            if json_len <= 0 or json_len > 32 * 1024 * 1024:
                return None
            node: Any = json.loads(f.read(json_len).decode("utf-8"))
            for part in parts:
                if not isinstance(node, dict):
                    return None
                node = node.get("files", {}).get(part)
                if not node:
                    return None
            if "offset" not in node or "size" not in node:
                return None
            f.seek(8 + header_size + int(node["offset"]))
            return f.read(int(node["size"]))
    except Exception:
        return None


def _asar_contains(asar_path: str, needle: bytes) -> bool:
    if not asar_path or not os.path.isfile(asar_path) or not needle:
        return False
    try:
        overlap = max(0, len(needle) - 1)
        tail = b""
        with open(asar_path, "rb") as f:
            while True:
                chunk = f.read(8 * 1024 * 1024)
                if not chunk:
                    break
                buf = tail + chunk
                if needle in buf:
                    return True
                tail = buf[-overlap:] if overlap else b""
    except Exception:
        pass
    return False


def _read_json_dict(path: str) -> Dict[str, Any]:
    if not path or not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _read_subagent_policy_version(real_home: Optional[str] = None) -> Optional[str]:
    rh = real_home or os.environ.get("REAL_HOME") or os.path.expanduser("~")
    policy = _read_json_dict(os.path.join(rh, ".config", "antigravity", "accounts", "subagent_policy.json"))
    if policy.get("enabled") is True:
        return str(policy.get("version") or "legacy")
    return None


def _detect_ide_models_bridge(real_home: Optional[str] = None) -> bool:
    rh = real_home or os.environ.get("REAL_HOME") or os.path.expanduser("~")
    for cfg in [
        os.path.join(rh, ".config", "Antigravity IDE", "User", "settings.json"),
        os.path.join(rh, ".config", "antigravity-ide", "User", "settings.json"),
    ]:
        data = _read_json_dict(cfg)
        if not data:
            continue
        blob = json.dumps(data)
        if "50998" in blob or "antigravity-model-proxy" in blob or "127.0.0.1:50998" in blob:
            return True
    return False


def _normalize_target(target_type: str) -> str:
    return "ide" if "ide" in str(target_type or "").lower() else "app"


def inspect_target_patches(
    target_type: str,
    install_dir: str,
    real_home: Optional[str] = None,
) -> List[Dict[str, Any]]:
    kind = _normalize_target(target_type)
    registry = load_patch_registry()
    manifest_patches: Dict[str, Any] = {}
    ext_patches: Dict[str, Any] = {}
    asar_path = ""
    out_dir = ""

    if kind == "app":
        asar_path = os.path.join(install_dir or "", "resources", "app.asar")
        raw_manifest = read_asar_entry(asar_path, ["dist", "suite_patches.json"])
        if raw_manifest:
            try:
                manifest_patches = json.loads(raw_manifest.decode("utf-8")).get("patches", {}) or {}
            except Exception:
                manifest_patches = {}
        ext_patches = _read_json_dict(os.path.join(install_dir or "", "resources", "suite_patches.json")).get("patches", {}) or {}
    else:
        cand1 = os.path.join(install_dir or "", "resources", "app", "out")
        cand2 = os.path.join(install_dir or "", "out")
        out_dir = cand1 if os.path.isdir(cand1) else (cand2 if os.path.isdir(cand2) else "")
        if out_dir:
            manifest_patches = _read_json_dict(os.path.join(out_dir, "suite_patches.json")).get("patches", {}) or {}

    results: List[Dict[str, Any]] = []
    subagent_ver = _read_subagent_policy_version(real_home)

    for pid, meta in registry.items():
        if kind not in (meta.get("targets") or []):
            continue
        latest = str(meta.get("version") or "1.0.0")
        rec = manifest_patches.get(pid) or ext_patches.get(pid)
        installed: Optional[str] = str(rec["version"]) if isinstance(rec, dict) and rec.get("version") else None

        if not installed:
            if kind == "app" and os.path.isfile(asar_path):
                if pid == "subagents":
                    if subagent_ver and (manifest_patches or _asar_contains(asar_path, b"ANTIGRAVITY_SUITE_SELECTOR_PATCH_V1")):
                        installed = subagent_ver
                else:
                    for mk_key in ("appMarker", "legacyAppMarker"):
                        mk = meta.get(mk_key)
                        if mk and _asar_contains(asar_path, str(mk).encode("utf-8")):
                            installed = "legacy"
                            break
            elif kind == "ide" and out_dir:
                if pid == "models":
                    if _detect_ide_models_bridge(real_home):
                        installed = "legacy"
                elif pid == "subagents":
                    if subagent_ver:
                        installed = subagent_ver
                else:
                    mfile = meta.get("ideMarkerFile")
                    lfile = meta.get("legacyIdeFile")
                    if (mfile and os.path.isfile(os.path.join(out_dir, mfile))) or (lfile and os.path.isfile(os.path.join(out_dir, lfile))):
                        installed = "legacy"

        if not installed:
            status = "inactive"
        elif installed == latest:
            status = "active"
        else:
            status = "outdated"

        results.append(
            {
                "id": pid,
                "label": str(meta.get("label") or pid),
                "target": kind,
                "installed_version": installed,
                "latest_version": latest,
                "status": status,
            }
        )
    return results


def get_patch_status(target_type: str, install_dir: str, patch_id: str, real_home: Optional[str] = None) -> Dict[str, Any]:
    for row in inspect_target_patches(target_type, install_dir, real_home=real_home):
        if row["id"] == patch_id:
            return row
    reg = load_patch_registry()
    meta = reg.get(patch_id, {})
    return {
        "id": patch_id,
        "label": str(meta.get("label") or patch_id),
        "target": _normalize_target(target_type),
        "installed_version": None,
        "latest_version": str(meta.get("version") or "1.0.0"),
        "status": "inactive",
    }


def is_patch_up_to_date(target_type: str, install_dir: str, patch_id: str, real_home: Optional[str] = None) -> bool:
    return get_patch_status(target_type, install_dir, patch_id, real_home=real_home)["status"] == "active"


def format_patch_summary(target_type: str, install_dir: str, real_home: Optional[str] = None) -> str:
    items = inspect_target_patches(target_type, install_dir, real_home=real_home)
    total = len(items)
    active_list = [p for p in items if p["status"] != "inactive"]
    outdated_cnt = sum(1 for p in items if p["status"] == "outdated")
    if not active_list:
        return f"{Y}0/{total} active{NC}"
    names = ", ".join(
        f"{p['id']} v{p['installed_version']}" if p["status"] == "active" else f"{p['id']} {p['installed_version']}->v{p['latest_version']}"
        for p in active_list
    )
    out_note = f" {Y}({outdated_cnt} outdated){NC}" if outdated_cnt else ""
    return f"{G}{len(active_list)}/{total} active{NC}{out_note} [{names}]"


def format_single_patch_badge(row: Dict[str, Any]) -> str:
    st = row["status"]
    if st == "active":
        return f"{G}v{row['installed_version']}{NC}"
    if st == "outdated":
        cur = row["installed_version"] if row["installed_version"] == "legacy" else f"v{row['installed_version']}"
        return f"{Y}{cur} -> v{row['latest_version']}{NC}"
    return f"{R}Off{NC}"


def render_target_patches_lines(target_type: str, install_dir: str, real_home: Optional[str] = None) -> List[str]:
    items = inspect_target_patches(target_type, install_dir, real_home=real_home)
    lines: List[str] = []
    for p in items:
        badge = format_single_patch_badge(p)
        lines.append(f"    - {p['label']:<26} {badge}")
    return lines

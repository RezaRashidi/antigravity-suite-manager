#!/usr/bin/env bash
# Detached background worker for in-App / in-IDE auto-updates with auto-repatch & relaunch.
set -u

TARGET="${1:-app}"
MODE="${2:-full}"
INSTALL_DIR="${3:-}"

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SUITE_DIR="${ANTIGRAVITY_SUITE_DIR:-$(cd -P "${SCRIPT_DIR}/.." && pwd)}"
REAL_HOME="${REAL_HOME:-$HOME}"
CACHE_DIR="${ANTIGRAVITY_CACHE_DIR:-${REAL_HOME}/.cache/antigravity-suite}"
STATUS_FILE="${CACHE_DIR}/updater_status_${TARGET}.json"
LOG_FILE="${CACHE_DIR}/updater_${TARGET}.log"
MANAGE_SH="${SUITE_DIR}/bin/manage-antigravity.sh"

mkdir -p "$CACHE_DIR" 2>/dev/null || true

write_status() {
    local updating="$1" stage="$2" msg="$3" progress="${4:-0}" err="${5:-}"
    python3 - "$STATUS_FILE" "$updating" "$stage" "$msg" "$progress" "$err" <<'PY' 2>/dev/null || true
import json, os, sys
from datetime import datetime, timezone
fp, up, st, msg, prog, err = sys.argv[1:7]
tmp = fp + f".{os.getpid()}.tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump({
        "updating": up.lower() == "true",
        "stage": st,
        "message": msg,
        "progress": int(prog or 0),
        "error": err,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }, f, indent=2)
os.replace(tmp, fp)
PY
}

fail_and_exit() {
    local msg="$1"
    echo "[ERROR] $msg" >> "$LOG_FILE"
    write_status "false" "error" "Update failed" "0" "$msg"
    exit 1
}

relaunch_target() {
    local tgt="$1"
    local launcher=""
    if [ "$tgt" = "ide" ]; then
        for cand in "${REAL_HOME}/.local/bin/antigravity-ide" "${INSTALL_DIR}/antigravity-ide"; do
            [ -x "$cand" ] && { launcher="$cand"; break; }
        done
    else
        for cand in "${REAL_HOME}/.local/bin/antigravity-1" "${REAL_HOME}/.local/bin/antigravity" "${INSTALL_DIR}/antigravity"; do
            [ -x "$cand" ] && { launcher="$cand"; break; }
        done
    fi
    if [ -n "$launcher" ]; then
        nohup "$launcher" </dev/null >>"$LOG_FILE" 2>&1 &
    fi
}

echo "=== Auto-Updater Started: target=$TARGET mode=$MODE dir=$INSTALL_DIR ===" > "$LOG_FILE"
write_status "true" "syncing_repo" "Syncing suite repository..." "10" ""

export ANTIGRAVITY_NO_AUTO_UPDATE=1
if [ -d "${SUITE_DIR}/.git" ] && command -v git >/dev/null 2>&1; then
    if [ -z "$(git -C "$SUITE_DIR" -c core.fileMode=false status --porcelain --untracked-files=no 2>/dev/null)" ]; then
        timeout 8 git -C "$SUITE_DIR" -c core.fileMode=false pull --ff-only --quiet origin "$(git -C "$SUITE_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)" >>"$LOG_FILE" 2>&1 || true
    fi
fi
if [ -f "${SUITE_DIR}/bin/lib/sh/turbo_install.sh" ]; then
    source "${SUITE_DIR}/bin/lib/sh/turbo_install.sh" 2>/dev/null || true
    declare -f migrate_legacy_suite_to_turbo >/dev/null 2>&1 && migrate_legacy_suite_to_turbo "$SUITE_DIR" "${REAL_HOME}/.local/bin" "${REAL_HOME}/.config/antigravity" 1 >>"$LOG_FILE" 2>&1 || true
fi

if [ "$MODE" = "patches" ]; then
    write_status "true" "patching" "Applying latest suite patches..." "45" ""
    if [ "$TARGET" = "ide" ]; then
        pkill -f "${INSTALL_DIR}/antigravity-ide" 2>/dev/null || true
        sleep 1.2
        if ! bash "$MANAGE_SH" --no-auto-update patch-all ide ${INSTALL_DIR:+--ide-dir "$INSTALL_DIR"} --force >>"$LOG_FILE" 2>&1; then
            fail_and_exit "Failed to re-apply IDE patches. See ${LOG_FILE}"
        fi
    else
        pkill -f "${INSTALL_DIR}/antigravity" 2>/dev/null || true
        pkill -f "${INSTALL_DIR}/resources/bin/language_server" 2>/dev/null || true
        sleep 1.2
        if ! bash "$MANAGE_SH" --no-auto-update patch-all app ${INSTALL_DIR:+--app-dir "$INSTALL_DIR"} --force >>"$LOG_FILE" 2>&1; then
            fail_and_exit "Failed to re-apply App patches. See ${LOG_FILE}"
        fi
    fi
else
    # Full update: pre-download archive while app/IDE stays open so failures leave user unaffected.
    write_status "true" "downloading" "Downloading and verifying latest release..." "25" ""
    # Source installer env + urls + download helpers to cache package first
    LIB_SH="${SUITE_DIR}/bin/lib/sh"
    if [ -f "${LIB_SH}/env.sh" ]; then
        set +e
        source "${LIB_SH}/env.sh"
        for f in urls.sh package_download.sh; do
            [ -f "${LIB_SH}/${f}" ] && source "${LIB_SH}/${f}"
        done
        declare -f resolve_dynamic_urls >/dev/null 2>&1 && resolve_dynamic_urls >>"$LOG_FILE" 2>&1 || true
        if [ "$TARGET" = "ide" ] && [ -n "${IDE_URL:-}" ] && declare -f get_or_download_package >/dev/null 2>&1; then
            dl_out=$(get_or_download_package "Antigravity-IDE" "$IDE_URL" "${TARGET_IDE_VER:-}" 2>>"$LOG_FILE" | tail -n1)
            [ -z "$dl_out" ] || [ ! -f "$dl_out" ] && fail_and_exit "Download failed before install (IDE unchanged)."
        elif [ "$TARGET" = "app" ] && [ -n "${APP_URL:-}" ] && declare -f get_or_download_package >/dev/null 2>&1; then
            dl_out=$(get_or_download_package "Antigravity-App" "$APP_URL" "${TARGET_APP_VER:-}" 2>>"$LOG_FILE" | tail -n1)
            [ -z "$dl_out" ] || [ ! -f "$dl_out" ] && fail_and_exit "Download failed before install (App unchanged)."
        fi
    fi

    write_status "true" "installing" "Installing update and re-applying active patches..." "65" ""
    if [ "$TARGET" = "ide" ]; then
        if ! bash "$MANAGE_SH" --no-auto-update update-ide ${INSTALL_DIR:+--ide-dir "$INSTALL_DIR"} --force >>"$LOG_FILE" 2>&1; then
            fail_and_exit "IDE update failed. See ${LOG_FILE}"
        fi
    else
        if ! bash "$MANAGE_SH" --no-auto-update update-app ${INSTALL_DIR:+--app-dir "$INSTALL_DIR"} --force >>"$LOG_FILE" 2>&1; then
            fail_and_exit "App update failed. See ${LOG_FILE}"
        fi
    fi
fi

write_status "true" "relaunching" "Relaunching updated Antigravity..." "90" ""
relaunch_target "$TARGET"
sleep 1
write_status "false" "completed" "Update & auto-patch complete." "100" ""
exit 0

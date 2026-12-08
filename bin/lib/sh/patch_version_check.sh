#!/usr/bin/env bash
# Shared version-aware patch status check & external manifest recording helpers

_find_patch_manifest_js() {
    local cand
    for cand in \
        "${ANTIGRAVITY_SUITE_DIR:-}/bin/lib/patch/patch_manifest.js" \
        "${SCRIPT_DIR:-}/bin/lib/patch/patch_manifest.js" \
        "${SCRIPT_DIR:-}/lib/patch/patch_manifest.js" \
        "${LOCAL_BIN:-}/lib/patch/patch_manifest.js"; do
        [ -n "$cand" ] && [ -f "$cand" ] && { echo "$cand"; return 0; }
    done
    return 1
}

is_target_patch_current() {
    local target_kind="$1" install_dir="$2" patch_id="$3"
    [ -z "$install_dir" ] && return 1
    if command -v python3 >/dev/null 2>&1; then
        python3 - "$target_kind" "$install_dir" "$patch_id" 2>/dev/null <<'PY'
import sys
from antigravity_suite.patch.manifest import is_patch_up_to_date
sys.exit(0 if is_patch_up_to_date(sys.argv[1], sys.argv[2], sys.argv[3]) else 1)
PY
        return $?
    fi
    local mjs; mjs="$(_find_patch_manifest_js 2>/dev/null || true)"
    [ -n "$mjs" ] && node "$mjs" is-up-to-date "$target_kind" "$install_dir" "$patch_id" 2>/dev/null
}

record_target_patch_manifest() {
    local target_kind="$1" install_dir="$2" patch_id="$3"
    local mjs; mjs="$(_find_patch_manifest_js 2>/dev/null || true)"
    [ -n "$mjs" ] && [ -d "$install_dir" ] && node "$mjs" record "$target_kind" "$install_dir" "$patch_id" >/dev/null 2>&1 || true
}

remove_target_patch_manifest() {
    local target_kind="$1" install_dir="$2" patch_id="$3"
    local mjs; mjs="$(_find_patch_manifest_js 2>/dev/null || true)"
    [ -n "$mjs" ] && [ -d "$install_dir" ] && node "$mjs" remove "$target_kind" "$install_dir" "$patch_id" >/dev/null 2>&1 || true
}

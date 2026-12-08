#!/usr/bin/env bash
# Standalone patcher for Subagent Dynamic Multi-Account Allocator & Swarm

sync_subagent_plugin() {
    local r_dir="${ANTIGRAVITY_SUITE_DIR:-}"
    if [ -z "$r_dir" ] || [ ! -d "$r_dir" ]; then
        r_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." 2>/dev/null && pwd)"
    fi
    for base in "${REAL_HOME:-$HOME}/.gemini" "${REAL_HOME:-$HOME}/.gemide"; do
        mkdir -p "${base}/config/plugins" 2>/dev/null || true
        if [ -d "${r_dir}/plugins" ]; then
            for pl in "${r_dir}/plugins"/*; do
                [ -d "$pl" ] && cp -rf "$pl" "${base}/config/plugins/" 2>/dev/null || true
            done
        fi
    done
}

set_subagent_config() {
    local en="${1:-true}" pro="${2:-true}"
    local acc_dir="${REAL_HOME:-$HOME}/.config/antigravity/accounts"
    local sa_ver="1.2.0"
    local reg_f="${ANTIGRAVITY_SUITE_DIR:-${SCRIPT_DIR:-}}/bin/lib/patch/patch_versions.json"
    if [ -f "$reg_f" ] && command -v python3 >/dev/null 2>&1; then
        sa_ver=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["patches"]["subagents"]["version"])' "$reg_f" 2>/dev/null || echo "1.2.0")
    fi
    mkdir -p "$acc_dir" 2>/dev/null || true
    cat <<EOF > "${acc_dir}/subagent_policy.json"
{
  "enabled": ${en},
  "proactive_mode": ${pro},
  "version": "${sa_ver}",
  "updated_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
}

patch_subagents() {
    log_info "Applying Subagent Dynamic Multi-Account & Swarm patch..."
    set_subagent_config true true
    sync_subagent_plugin

    # If App is installed and patch_selector_app is available, refresh router in asar
    if [ -f "${APP_INSTALL_DIR}/resources/app.asar" ] && declare -f patch_selector_app >/dev/null 2>&1; then
        FORCE_INSTALL=true patch_selector_app >/dev/null 2>&1 || true
        record_target_patch_manifest "app" "${APP_INSTALL_DIR}" "subagents" 2>/dev/null || true
    fi
    # If IDE is installed and patch_selector_ide is available, refresh router in IDE out
    if [ -d "${IDE_INSTALL_DIR}/resources/app/out" ] && declare -f patch_selector_ide >/dev/null 2>&1; then
        FORCE_INSTALL=true patch_selector_ide >/dev/null 2>&1 || true
        record_target_patch_manifest "ide" "${IDE_INSTALL_DIR}" "subagents" 2>/dev/null || true
    fi

    log_success "Subagent Dynamic Multi-Account & Swarm patch active."
    log_info "Idle accounts will be dynamically assigned to subagents; proactive swarm enabled."
}

subagent_status() {
    local acc_dir="${REAL_HOME:-$HOME}/.config/antigravity/accounts"
    local p_file="${acc_dir}/subagent_policy.json"
    if [ -f "$p_file" ]; then
        echo "Subagent Allocator Status:"
        cat "$p_file"
    else
        echo "Subagent Allocator Status: Default (Enabled)"
    fi
}

dispatch_subagents() {
    auto_detect_installations 2>/dev/null || true
    for arg in "$@"; do
        if [ "$arg" = "--status" ]; then subagent_status; return 0; fi
        if [ "$arg" = "--revert" ] || [ "$arg" = "--disable" ]; then unpatch_subagents "$@"; return 0; fi
        if [ "$arg" = "--help" ] || [ "$arg" = "-h" ]; then
            echo "Usage: manage-antigravity.sh subagents [--status|--disable|--revert]"
            return 0
        fi
    done
    patch_subagents "$@"
}

dispatch_unpatch_subagents() {
    auto_detect_installations 2>/dev/null || true
    unpatch_subagents "$@"
}

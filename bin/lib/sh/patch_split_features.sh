#!/usr/bin/env bash
# Modular Conversation Forking, Open in IDE, and Context/Cost/Defaults patch routines

_find_patch_script() {
    local name="$1"
    local cand
    for cand in \
        "${ANTIGRAVITY_SUITE_DIR:-}/bin/lib/patch/${name}" \
        "${SCRIPT_DIR:-}/bin/lib/patch/${name}" \
        "${SCRIPT_DIR:-}/lib/patch/${name}" \
        "${LOCAL_BIN:-}/lib/patch/${name}"; do
        [ -n "$cand" ] && [ -f "$cand" ] && { echo "$cand"; return 0; }
    done
    return 1
}

_run_app_js_patch() {
    local js_file="$1" patch_id="$2" label="$3" unpatch_flag="${4:-}"
    ensure_app_install_dir 2>/dev/null || auto_detect_installations 2>/dev/null || true
    local asar="${APP_INSTALL_DIR}/resources/app.asar"
    local p_js; p_js="$(_find_patch_script "$js_file")" || { log_err "${js_file} not found."; return 1; }
    [ ! -f "$asar" ] && { log_warn "app.asar not found at ${asar}. Skipping ${label}."; return 0; }

    if [ -z "$unpatch_flag" ] && [ "$FORCE_INSTALL" != true ] && is_target_patch_current "app" "${APP_INSTALL_DIR}" "$patch_id"; then
        log_info "${label} (latest version) already applied (${APP_INSTALL_DIR})."
        return 0
    fi

    fix_permissions "$APP_INSTALL_DIR"
    log_info "${unpatch_flag:+Removing }${unpatch_flag:-Applying }${label} to App (${APP_INSTALL_DIR})..."
    local orig="${asar}.orig"
    [ -z "$unpatch_flag" ] && [ ! -f "$orig" ] && cp -p "$asar" "$orig"

    local tmp; tmp=$(mktemp -d /tmp/asar_mod_XXXXXX)
    _AGY_TMP_CLEANUP="$tmp"
    trap 'rm -rf "${_AGY_TMP_CLEANUP:-}"' EXIT INT TERM
    if ! run_asar extract "$asar" "$tmp/unpacked"; then
        rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM; log_err "Failed to extract app.asar."; return 1
    fi
    local rc=0
    if [ -n "$unpatch_flag" ]; then
        node "$p_js" --app --unpatch "$tmp/unpacked" || rc=1
    else
        node "$p_js" --app "$tmp/unpacked" || rc=1
    fi
    if [ $rc -ne 0 ]; then
        rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM; log_err "${label} failed for App."; return 1
    fi
    if ! run_asar pack "$tmp/unpacked" "$tmp/app.asar.patched" --unpack "*.node"; then
        rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM; log_err "Failed to pack app.asar."; return 1
    fi
    cp --remove-destination "$tmp/app.asar.patched" "$asar" 2>/dev/null || mv -f "$tmp/app.asar.patched" "$asar"
    rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
    log_success "${label} ${unpatch_flag:+removed from }${unpatch_flag:-applied to }Antigravity App."
}

_run_ide_js_patch() {
    local js_file="$1" patch_id="$2" label="$3" unpatch_flag="${4:-}"
    ensure_ide_install_dir 2>/dev/null || auto_detect_installations 2>/dev/null || true
    check_ide_min_version "${IDE_INSTALL_DIR}" || return 1
    local p_js; p_js="$(_find_patch_script "$js_file")" || { log_err "${js_file} not found."; return 1; }
    [ ! -d "${IDE_INSTALL_DIR}/resources/app/out" ] && { log_warn "IDE out not found at ${IDE_INSTALL_DIR}."; return 0; }

    if [ -z "$unpatch_flag" ] && [ "$FORCE_INSTALL" != true ] && is_target_patch_current "ide" "${IDE_INSTALL_DIR}" "$patch_id"; then
        log_info "${label} (latest version) already applied to IDE (${IDE_INSTALL_DIR})."
        return 0
    fi

    fix_permissions "$IDE_INSTALL_DIR"
    if [ -n "$unpatch_flag" ]; then
        node "$p_js" --ide --unpatch "$IDE_INSTALL_DIR" || return 1
    else
        log_info "Applying ${label} to IDE (${IDE_INSTALL_DIR})..."
        node "$p_js" --ide "$IDE_INSTALL_DIR" || return 1
    fi
    declare -f fix_ide_checksums >/dev/null 2>&1 && fix_ide_checksums "$IDE_INSTALL_DIR" 2>/dev/null || true
    log_success "${label} ${unpatch_flag:+removed from }${unpatch_flag:-applied to }Antigravity IDE."
}

patch_fork_app() { _run_app_js_patch "patch_conversation_forking.js" "fork" "Conversation Forking patch"; }
unpatch_fork_app() { _run_app_js_patch "patch_conversation_forking.js" "fork" "Conversation Forking patch" "1"; }
patch_fork_ide() { _run_ide_js_patch "patch_conversation_forking.js" "fork" "Conversation Forking patch"; }
unpatch_fork_ide() { _run_ide_js_patch "patch_conversation_forking.js" "fork" "Conversation Forking patch" "1"; }

patch_open_ide_app() { _run_app_js_patch "patch_open_ide.js" "open_ide" "Open in IDE Button patch"; }
unpatch_open_ide_app() { _run_app_js_patch "patch_open_ide.js" "open_ide" "Open in IDE Button patch" "1"; }

patch_context_cost_app() { _run_app_js_patch "patch_context_cost.js" "context_cost" "Context, Cost & Defaults patch"; }
unpatch_context_cost_app() { _run_app_js_patch "patch_context_cost.js" "context_cost" "Context, Cost & Defaults patch" "1"; }
patch_context_cost_ide() { _run_ide_js_patch "patch_context_cost.js" "context_cost" "Context, Cost & Defaults patch"; }
unpatch_context_cost_ide() { _run_ide_js_patch "patch_context_cost.js" "context_cost" "Context, Cost & Defaults patch" "1"; }

dispatch_fork_only() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) patch_fork_app ;;
        ide) patch_fork_ide ;;
        all|*) patch_fork_app; patch_fork_ide ;;
    esac
}

dispatch_unpatch_fork_only() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) unpatch_fork_app ;;
        ide) unpatch_fork_ide ;;
        all|*) unpatch_fork_app; unpatch_fork_ide ;;
    esac
}

dispatch_open_ide_only() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    patch_open_ide_app
}

dispatch_unpatch_open_ide_only() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    unpatch_open_ide_app
}

dispatch_context_cost() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) patch_context_cost_app ;;
        ide) patch_context_cost_ide ;;
        all|*) patch_context_cost_app; patch_context_cost_ide ;;
    esac
}

dispatch_unpatch_context_cost() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) unpatch_context_cost_app ;;
        ide) unpatch_context_cost_ide ;;
        all|*) unpatch_context_cost_app; unpatch_context_cost_ide ;;
    esac
}

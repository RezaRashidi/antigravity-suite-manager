#!/usr/bin/env bash
# Modular In-App / In-IDE Auto-Updater patch routines

_get_auto_updater_patch_js() {
    local cand
    for cand in \
        "${ANTIGRAVITY_SUITE_DIR:-}/bin/lib/patch/patch_auto_updater.js" \
        "${SCRIPT_DIR:-}/bin/lib/patch/patch_auto_updater.js" \
        "${SCRIPT_DIR:-}/lib/patch/patch_auto_updater.js" \
        "${LOCAL_BIN:-}/lib/patch/patch_auto_updater.js"; do
        [ -n "$cand" ] && [ -f "$cand" ] && { echo "$cand"; return 0; }
    done
    return 1
}

patch_auto_updater_app() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --force|-f) FORCE_INSTALL=true; shift ;;
            --app-dir)
                [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != -* ]] || { log_err "Option '$1' requires a directory path."; return 1; }
                APP_INSTALL_DIR="$2"; shift 2 ;;
            --app-dir=*) APP_INSTALL_DIR="${1#*=}"; shift ;;
            *) shift ;;
        esac
    done
    ensure_app_install_dir 2>/dev/null || auto_detect_installations 2>/dev/null || true
    local asar="${APP_INSTALL_DIR}/resources/app.asar"
    local p_js; p_js="$(_get_auto_updater_patch_js)" || { log_err "patch_auto_updater.js not found."; return 1; }
    [ ! -f "$asar" ] && { log_warn "app.asar not found at ${asar}. Skipping Auto-Updater patch."; return 0; }

    if [ "$FORCE_INSTALL" != true ] && is_target_patch_current "app" "${APP_INSTALL_DIR}" "auto_updater"; then
        log_info "In-App Auto-Updater patch (latest version) already applied (${APP_INSTALL_DIR})."
        return 0
    fi

    fix_permissions "$APP_INSTALL_DIR"
    log_info "Applying In-App Auto-Updater patch to App (${APP_INSTALL_DIR})..."
    local tmp; tmp=$(mktemp -d /tmp/asar_updater_XXXXXX)
    _AGY_TMP_CLEANUP="$tmp"
    trap 'rm -rf "${_AGY_TMP_CLEANUP:-}"' EXIT INT TERM
    if ! run_asar extract "$asar" "$tmp/unpacked"; then
        rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM; log_err "Failed to extract app.asar."; return 1
    fi
    if ! node "$p_js" --app "$tmp/unpacked"; then
        rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM; log_err "Auto-Updater App patch failed."; return 1
    fi
    if ! run_asar pack "$tmp/unpacked" "$tmp/app.asar.patched" --unpack "*.node"; then
        rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM; log_err "Failed to pack app.asar."; return 1
    fi
    cp --remove-destination "$tmp/app.asar.patched" "$asar" 2>/dev/null || mv -f "$tmp/app.asar.patched" "$asar"
    rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
    log_success "In-App Auto-Updater patch applied to Antigravity App."
}

unpatch_auto_updater_app() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --app-dir)
                [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != -* ]] || { log_err "Option '$1' requires a directory path."; return 1; }
                APP_INSTALL_DIR="$2"; shift 2 ;;
            --app-dir=*) APP_INSTALL_DIR="${1#*=}"; shift ;;
            *) shift ;;
        esac
    done
    ensure_app_install_dir 2>/dev/null || auto_detect_installations 2>/dev/null || true
    local asar="${APP_INSTALL_DIR}/resources/app.asar"
    local p_js; p_js="$(_get_auto_updater_patch_js)" || return 1
    [ ! -f "$asar" ] && return 0

    fix_permissions "$APP_INSTALL_DIR"
    log_info "Removing In-App Auto-Updater patch from App (${APP_INSTALL_DIR})..."
    local tmp; tmp=$(mktemp -d /tmp/asar_updater_XXXXXX)
    _AGY_TMP_CLEANUP="$tmp"
    trap 'rm -rf "${_AGY_TMP_CLEANUP:-}"' EXIT INT TERM
    local rc=0
    run_asar extract "$asar" "$tmp/unpacked" && node "$p_js" --app --unpatch "$tmp/unpacked" && run_asar pack "$tmp/unpacked" "$tmp/app.asar.patched" --unpack "*.node" || rc=$?
    if [ $rc -eq 0 ] && [ -f "$tmp/app.asar.patched" ]; then
        cp --remove-destination "$tmp/app.asar.patched" "$asar" 2>/dev/null || mv -f "$tmp/app.asar.patched" "$asar"
        log_success "In-App Auto-Updater patch removed from Antigravity App."
    fi
    rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
    return $rc
}

patch_auto_updater_ide() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --force|-f) FORCE_INSTALL=true; shift ;;
            --ide-dir)
                [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != -* ]] || { log_err "Option '$1' requires a directory path."; return 1; }
                IDE_INSTALL_DIR="$2"; shift 2 ;;
            --ide-dir=*) IDE_INSTALL_DIR="${1#*=}"; shift ;;
            *) shift ;;
        esac
    done
    ensure_ide_install_dir 2>/dev/null || auto_detect_installations 2>/dev/null || true
    check_ide_min_version "${IDE_INSTALL_DIR}" || return 1
    local p_js; p_js="$(_get_auto_updater_patch_js)" || { log_err "patch_auto_updater.js not found."; return 1; }
    [ ! -d "${IDE_INSTALL_DIR}/resources/app/out" ] && { log_warn "IDE out not found at ${IDE_INSTALL_DIR}."; return 0; }

    if [ "$FORCE_INSTALL" != true ] && is_target_patch_current "ide" "${IDE_INSTALL_DIR}" "auto_updater"; then
        log_info "In-App Auto-Updater patch (latest version) already applied to IDE (${IDE_INSTALL_DIR})."
        return 0
    fi

    fix_permissions "$IDE_INSTALL_DIR"
    log_info "Applying In-App Auto-Updater patch to IDE (${IDE_INSTALL_DIR})..."
    node "$p_js" --ide "$IDE_INSTALL_DIR" || return 1
    declare -f fix_ide_checksums >/dev/null 2>&1 && fix_ide_checksums "$IDE_INSTALL_DIR" 2>/dev/null || true
    log_success "In-App Auto-Updater patch applied to Antigravity IDE."
}

unpatch_auto_updater_ide() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --ide-dir)
                [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != -* ]] || { log_err "Option '$1' requires a directory path."; return 1; }
                IDE_INSTALL_DIR="$2"; shift 2 ;;
            --ide-dir=*) IDE_INSTALL_DIR="${1#*=}"; shift ;;
            *) shift ;;
        esac
    done
    ensure_ide_install_dir 2>/dev/null || auto_detect_installations 2>/dev/null || true
    local p_js; p_js="$(_get_auto_updater_patch_js)" || return 1
    [ ! -d "${IDE_INSTALL_DIR}/resources/app/out" ] && return 0

    fix_permissions "$IDE_INSTALL_DIR"
    node "$p_js" --ide --unpatch "$IDE_INSTALL_DIR" || return 1
    declare -f fix_ide_checksums >/dev/null 2>&1 && fix_ide_checksums "$IDE_INSTALL_DIR" 2>/dev/null || true
    log_success "In-App Auto-Updater patch removed from Antigravity IDE."
}

dispatch_patch_updater() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) patch_auto_updater_app "${PATCH_DISPATCH_ARGS[@]}" ;;
        ide) patch_auto_updater_ide "${PATCH_DISPATCH_ARGS[@]}" ;;
        all|*) patch_auto_updater_app "${PATCH_DISPATCH_ARGS[@]}"; patch_auto_updater_ide "${PATCH_DISPATCH_ARGS[@]}" ;;
    esac
}

dispatch_unpatch_updater() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) unpatch_auto_updater_app "${PATCH_DISPATCH_ARGS[@]}" ;;
        ide) unpatch_auto_updater_ide "${PATCH_DISPATCH_ARGS[@]}" ;;
        all|*) unpatch_auto_updater_app "${PATCH_DISPATCH_ARGS[@]}"; unpatch_auto_updater_ide "${PATCH_DISPATCH_ARGS[@]}" ;;
    esac
}

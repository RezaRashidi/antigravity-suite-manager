#!/usr/bin/env bash
# Antigravity App patch and unpatch routines for account selector

patch_selector_app() {
    ensure_selector_dirs
    ensure_keyring_decoupled
    local asar="${APP_INSTALL_DIR}/resources/app.asar"
    local p_js; p_js="$(get_selector_patch_js)"

    if [ ! -f "$asar" ]; then
        log_warn "app.asar not found at ${asar:-'<undefined>'}. Skipping App selector patch."
        return 1
    fi
    if [ -z "$p_js" ] || [ ! -f "$p_js" ]; then
        log_err "antigravity-selector-patch.js not found."
        return 1
    fi

    if [ "$FORCE_INSTALL" != true ] && is_target_patch_current "app" "${APP_INSTALL_DIR}" "selector"; then
        log_info "Account selector (latest version) already applied to app.asar (${APP_INSTALL_DIR})."
        return 0
    fi
    log_info "Applying account selector to Antigravity App at ${APP_INSTALL_DIR}..."
    fix_permissions "$APP_INSTALL_DIR"

    local orig="${asar}.orig"
    [ ! -f "$orig" ] && cp -p "$asar" "$orig"

    local tmp; tmp=$(mktemp -d /tmp/asar_patch_XXXXXX)
    _AGY_TMP_CLEANUP="$tmp"
    trap 'rm -rf "${_AGY_TMP_CLEANUP:-}"' EXIT INT TERM
    if ! run_asar extract "$asar" "$tmp/unpacked"; then
        log_err "Failed to extract ${asar}."
        rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
        return 1
    fi

    if ! node "$p_js" --app "$tmp/unpacked"; then
        log_err "Selector patch script failed for App."
        rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
        return 1
    fi

    if ! run_asar pack "$tmp/unpacked" "$tmp/app.asar.patched" --unpack "*.node"; then
        log_err "Failed to pack patched app.asar."
        rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
        return 1
    fi

    cp --remove-destination "$tmp/app.asar.patched" "$asar" 2>/dev/null || mv -f "$tmp/app.asar.patched" "$asar"
    if [ -d "$tmp/app.asar.patched.unpacked" ]; then
        mkdir -p "${asar}.unpacked"
        cp -a "$tmp/app.asar.patched.unpacked/." "${asar}.unpacked/" 2>/dev/null || true
    fi
    rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
    sync_selector_skills
    log_success "Account selector applied to Antigravity App (${APP_INSTALL_DIR})."
}

unpatch_selector_app() {
    ensure_selector_dirs
    local asar="${APP_INSTALL_DIR}/resources/app.asar"
    local p_js; p_js="$(get_selector_patch_js)"

    if [ ! -f "$asar" ]; then
        log_warn "app.asar not found at ${asar:-'<undefined>'}."
        return 1
    fi
    if [ -z "$p_js" ] || [ ! -f "$p_js" ]; then
        log_err "antigravity-selector-patch.js not found."
        return 1
    fi

    log_info "Removing account selector from Antigravity App at ${APP_INSTALL_DIR}..."
    fix_permissions "$APP_INSTALL_DIR"

    local tmp; tmp=$(mktemp -d /tmp/asar_patch_XXXXXX)
    _AGY_TMP_CLEANUP="$tmp"
    trap 'rm -rf "${_AGY_TMP_CLEANUP:-}"' EXIT INT TERM
    if ! run_asar extract "$asar" "$tmp/unpacked"; then
        log_err "Failed to extract ${asar}."
        rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
        return 1
    fi

    if ! node "$p_js" --app --unpatch "$tmp/unpacked"; then
        log_err "Selector unpatch script failed for App."
        rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
        return 1
    fi

    if ! run_asar pack "$tmp/unpacked" "$tmp/app.asar.patched" --unpack "*.node"; then
        log_err "Failed to pack unpatched app.asar."
        rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
        return 1
    fi

    cp --remove-destination "$tmp/app.asar.patched" "$asar" 2>/dev/null || mv -f "$tmp/app.asar.patched" "$asar"
    if [ -d "$tmp/app.asar.patched.unpacked" ]; then
        mkdir -p "${asar}.unpacked"
        cp -a "$tmp/app.asar.patched.unpacked/." "${asar}.unpacked/" 2>/dev/null || true
    fi
    rm -rf "$tmp"; _AGY_TMP_CLEANUP=""; trap - EXIT INT TERM
    log_success "Account selector removed from Antigravity App (${APP_INSTALL_DIR})."
}

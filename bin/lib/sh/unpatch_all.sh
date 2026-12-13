#!/usr/bin/env bash
# Revert all patches from Antigravity App and/or IDE in reverse dependency order

unpatch_all_app() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --app-dir)
                [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != -* ]] || { log_err "Option '$1' requires a directory path."; return 1; }
                APP_INSTALL_DIR="$2"; CLI_APP_DIR_SPECIFIED=true; shift 2 ;;
            --app-dir=*) APP_INSTALL_DIR="${1#*=}"; CLI_APP_DIR_SPECIFIED=true; shift ;;
            *) shift ;;
        esac
    done
    ensure_rtl_dirs 2>/dev/null || auto_detect_installations 2>/dev/null || true
    log_info "Reverting all patches from Antigravity App (${APP_INSTALL_DIR})..."

    log_info "[1/12] In-App Auto-Updater patch..."
    unpatch_auto_updater_app || log_warn "Auto-Updater App unpatch skipped or failed."
    log_info "[2/12] X11 Window Bounds fix..."
    unpatch_window_bounds_app || log_warn "Window Bounds unpatch skipped or failed."
    log_info "[3/12] LAN Chat Share & Server Mode patch..."
    unpatch_share_app || log_warn "LAN Chat Share unpatch skipped or failed."
    log_info "[4/12] Context, Cost & Defaults patch..."
    unpatch_context_cost_app || log_warn "Context & Cost unpatch skipped or failed."
    log_info "[5/12] Open in IDE Button patch..."
    unpatch_open_ide_app || log_warn "Open in IDE unpatch skipped or failed."
    log_info "[6/12] Conversation Forking patch..."
    unpatch_fork_app || log_warn "Conversation Forking unpatch skipped or failed."
    log_info "[7/12] Experiment Flags & UI patch..."
    unpatch_experiments_app || log_warn "Experiments unpatch skipped or failed."
    dispatch_addon_unpatch "gemini_key" app 2>/dev/null || true
    dispatch_addon_unpatch "codex" app 2>/dev/null || true
    log_info "[8/12] In-App Custom Models UI patch..."
    dispatch_addon_unpatch "models" app 2>/dev/null || unpatch_models_app || log_warn "Custom Models unpatch skipped or failed."
    log_info "[9/12] Prompt-bar Multi-Account Selector patch..."
    unpatch_selector_app || log_warn "Selector unpatch skipped or failed."
    log_info "[10/12] RTL Typography patch..."
    unpatch_rtl_app || log_warn "RTL unpatch skipped or failed."

    log_success "All patches reverted from Antigravity App (${APP_INSTALL_DIR})."
}

unpatch_all_ide() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --ide-dir)
                [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != -* ]] || { log_err "Option '$1' requires a directory path."; return 1; }
                IDE_INSTALL_DIR="$2"; CLI_IDE_DIR_SPECIFIED=true; shift 2 ;;
            --ide-dir=*) IDE_INSTALL_DIR="${1#*=}"; CLI_IDE_DIR_SPECIFIED=true; shift ;;
            *) shift ;;
        esac
    done
    ensure_rtl_dirs 2>/dev/null || auto_detect_installations 2>/dev/null || true
    log_info "Reverting all patches from Antigravity IDE (${IDE_INSTALL_DIR})..."

    log_info "[1/11] In-IDE Auto-Updater patch..."
    unpatch_auto_updater_ide || log_warn "Auto-Updater IDE unpatch skipped or failed."
    log_info "[2/11] LAN Chat Share & Server Mode patch..."
    unpatch_share_ide || log_warn "LAN Chat Share IDE unpatch skipped or failed."
    log_info "[3/11] Context, Cost & Defaults patch..."
    unpatch_context_cost_ide || log_warn "Context & Cost IDE unpatch skipped or failed."
    log_info "[4/11] Conversation Forking patch..."
    unpatch_fork_ide || log_warn "Conversation Forking IDE unpatch skipped or failed."
    log_info "[5/11] Experiment Flags & UI patch..."
    unpatch_experiments_ide || log_warn "Experiments IDE unpatch skipped or failed."
    dispatch_addon_unpatch "gemini_key" ide 2>/dev/null || true
    dispatch_addon_unpatch "codex" ide 2>/dev/null || true
    log_info "[6/11] Custom Models IDE bridge patch..."
    dispatch_addon_unpatch "models" ide 2>/dev/null || unpatch_models_ide || log_warn "Custom Models IDE unpatch skipped or failed."
    log_info "[7/11] Multi-Account Selector patch..."
    unpatch_selector_ide || log_warn "Selector IDE unpatch skipped or failed."
    log_info "[8/11] RTL Typography patch..."
    unpatch_rtl_ide || log_warn "RTL IDE unpatch skipped or failed."
    log_info "[9/11] Fixing IDE workbench checksums..."
    fix_ide_checksums "${IDE_INSTALL_DIR}" || true

    log_success "All patches reverted from Antigravity IDE (${IDE_INSTALL_DIR})."
}

unpatch_all() {
    local target="all"
    local pass_args=()
    local has_app_dir=false has_ide_dir=false
    while [ $# -gt 0 ]; do
        case "$1" in
            app) target="app"; shift ;;
            ide) target="ide"; shift ;;
            all) target="all"; shift ;;
            --app-dir)
                [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != -* ]] || { log_err "Option '$1' requires a directory path."; return 1; }
                has_app_dir=true; pass_args+=("$1" "$2"); shift 2 ;;
            --app-dir=*) has_app_dir=true; pass_args+=("$1"); shift ;;
            --ide-dir)
                [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != -* ]] || { log_err "Option '$1' requires a directory path."; return 1; }
                has_ide_dir=true; pass_args+=("$1" "$2"); shift 2 ;;
            --ide-dir=*) has_ide_dir=true; pass_args+=("$1"); shift ;;
            *) pass_args+=("$1"); shift ;;
        esac
    done
    if [ "$target" = "all" ]; then
        if [ "$has_app_dir" = true ] && [ "$has_ide_dir" = false ]; then
            target="app"
        elif [ "$has_ide_dir" = true ] && [ "$has_app_dir" = false ]; then
            target="ide"
        fi
    fi
    case "$target" in
        app) unpatch_all_app "${pass_args[@]}" ;;
        ide) unpatch_all_ide "${pass_args[@]}" ;;
        all|*) unpatch_all_app "${pass_args[@]}"; unpatch_all_ide "${pass_args[@]}" ;;
    esac
}

unpatch_antigravity() {
    unpatch_all "$@"
}

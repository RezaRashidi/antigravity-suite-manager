#!/usr/bin/env bash
# Revert all patches from Antigravity App and/or IDE in reverse dependency order

unpatch_all_app() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --app-dir) APP_INSTALL_DIR="$2"; CLI_APP_DIR_SPECIFIED=true; shift 2 ;;
            *) shift ;;
        esac
    done
    ensure_rtl_dirs 2>/dev/null || auto_detect_installations 2>/dev/null || true
    log_info "Reverting all patches from Antigravity App (${APP_INSTALL_DIR})..."

    log_info "[1/6] In-App Auto-Updater patch..."
    unpatch_auto_updater_app || log_warn "Auto-Updater App unpatch skipped or failed."
    log_info "[2/6] X11 Window Bounds fix..."
    unpatch_window_bounds_app || log_warn "Window Bounds unpatch skipped or failed."
    log_info "[3/6] Unified Experiments, Forking, Cost & Open-IDE patch..."
    unpatch_experiments_app || log_warn "Unified Experiments unpatch skipped or failed."
    log_info "[4/6] Prompt-bar Multi-Account Selector patch..."
    unpatch_selector_app || log_warn "Selector unpatch skipped or failed."
    log_info "[5/6] RTL Typography patch..."
    unpatch_rtl_app || log_warn "RTL unpatch skipped or failed."
    if [ -f "$(get_models_deploy_script 2>/dev/null)" ]; then
        log_info "[6/6] In-App Custom Models UI patch..."
        unpatch_models_app || log_warn "Custom Models unpatch skipped or failed."
    fi

    log_success "All patches reverted from Antigravity App (${APP_INSTALL_DIR})."
}

unpatch_all_ide() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --ide-dir) IDE_INSTALL_DIR="$2"; CLI_IDE_DIR_SPECIFIED=true; shift 2 ;;
            *) shift ;;
        esac
    done
    ensure_rtl_dirs 2>/dev/null || auto_detect_installations 2>/dev/null || true
    log_info "Reverting all patches from Antigravity IDE (${IDE_INSTALL_DIR})..."

    log_info "[1/7] In-IDE Auto-Updater patch..."
    unpatch_auto_updater_ide || log_warn "Auto-Updater IDE unpatch skipped or failed."
    log_info "[2/7] Subagent Dynamic Multi-Account & Swarm patch..."
    unpatch_subagents || log_warn "Subagents unpatch skipped or failed."
    log_info "[3/7] Unified Experiments, Forking & Cost patch..."
    unpatch_experiments_ide || log_warn "Unified Experiments IDE unpatch skipped or failed."
    log_info "[4/7] Multi-Account Selector patch..."
    unpatch_selector_ide || log_warn "Selector IDE unpatch skipped or failed."
    log_info "[5/7] RTL Typography patch..."
    unpatch_rtl_ide || log_warn "RTL IDE unpatch skipped or failed."
    log_info "[6/7] Custom Models IDE bridge patch..."
    unpatch_models_ide || log_warn "Custom Models IDE unpatch skipped or failed."
    log_info "[7/7] Fixing IDE workbench checksums..."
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
            --app-dir) has_app_dir=true; pass_args+=("$1" "${2:-}"); shift 2 ;;
            --ide-dir) has_ide_dir=true; pass_args+=("$1" "${2:-}"); shift 2 ;;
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

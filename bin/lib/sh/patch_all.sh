#!/usr/bin/env bash
# Apply all patches to Antigravity App and/or IDE in dependency order

patch_all_app() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --force|-f) FORCE_INSTALL=true; shift ;;
            --app-dir) APP_INSTALL_DIR="$2"; CLI_APP_DIR_SPECIFIED=true; shift 2 ;;
            *) shift ;;
        esac
    done
    ensure_rtl_dirs 2>/dev/null || auto_detect_installations 2>/dev/null || true
    log_info "Applying all patches to Antigravity App (${APP_INSTALL_DIR})..."

    if [ -f "$(get_models_deploy_script 2>/dev/null)" ]; then
        log_info "[1/10] Custom Models UI/Bridge patch..."
        FORCE_INSTALL=true patch_models_app || log_warn "Custom Models patch skipped or failed."
    fi
    log_info "[2/10] RTL Typography patch..."
    FORCE_INSTALL=true patch_rtl_app || log_warn "RTL patch skipped or failed."
    log_info "[3/10] Prompt-bar Multi-Account Selector patch..."
    FORCE_INSTALL=true patch_selector_app || log_warn "Selector patch skipped or failed."
    log_info "[4/10] Experiment Flags & UI patch..."
    FORCE_INSTALL=true patch_experiments_app || log_warn "Experiments patch skipped or failed."
    log_info "[5/10] Conversation Forking patch..."
    FORCE_INSTALL=true patch_fork_app || log_warn "Conversation Forking patch skipped or failed."
    log_info "[6/10] Open in IDE Button patch..."
    FORCE_INSTALL=true patch_open_ide_app || log_warn "Open in IDE patch skipped or failed."
    log_info "[7/10] Context, Cost & Defaults patch..."
    FORCE_INSTALL=true patch_context_cost_app || log_warn "Context & Cost patch skipped or failed."
    log_info "[8/10] LAN Chat Share & Server Mode patch..."
    FORCE_INSTALL=true patch_share_app || log_warn "LAN Chat Share patch skipped or failed."
    log_info "[9/10] X11 Window Bounds maximize/resize fix..."
    FORCE_INSTALL=true patch_window_bounds_app || log_warn "Window Bounds patch skipped or failed."
    log_info "[10/10] In-App Auto-Updater patch..."
    FORCE_INSTALL=true patch_auto_updater_app || log_warn "Auto-Updater App patch skipped or failed."

    log_success "All patches applied to Antigravity App (${APP_INSTALL_DIR})."
}

patch_all_ide() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --force|-f) FORCE_INSTALL=true; shift ;;
            --ide-dir) IDE_INSTALL_DIR="$2"; CLI_IDE_DIR_SPECIFIED=true; shift 2 ;;
            *) shift ;;
        esac
    done
    ensure_rtl_dirs 2>/dev/null || auto_detect_installations 2>/dev/null || true
    check_ide_min_version "${IDE_INSTALL_DIR}" || return 1
    log_info "Applying all patches to Antigravity IDE (${IDE_INSTALL_DIR})..."

    log_info "[1/9] Custom Models IDE bridge patch..."
    FORCE_INSTALL=true patch_models_ide || log_warn "Custom Models IDE patch skipped or failed."
    log_info "[2/9] RTL Typography patch..."
    FORCE_INSTALL=true patch_rtl_ide || log_warn "RTL patch skipped or failed."
    log_info "[3/9] Multi-Account Selector patch..."
    FORCE_INSTALL=true patch_selector_ide || log_warn "Selector patch skipped or failed."
    log_info "[4/9] Experiment Flags & UI patch..."
    FORCE_INSTALL=true patch_experiments_ide || log_warn "Experiments IDE patch skipped or failed."
    log_info "[5/9] Conversation Forking patch..."
    FORCE_INSTALL=true patch_fork_ide || log_warn "Conversation Forking IDE patch skipped or failed."
    log_info "[6/9] Context, Cost & Defaults patch..."
    FORCE_INSTALL=true patch_context_cost_ide || log_warn "Context & Cost IDE patch skipped or failed."
    log_info "[7/9] LAN Chat Share & Server Mode patch..."
    FORCE_INSTALL=true patch_share_ide || log_warn "LAN Chat Share IDE patch skipped or failed."
    log_info "[8/9] In-IDE Auto-Updater patch..."
    FORCE_INSTALL=true patch_auto_updater_ide || log_warn "Auto-Updater IDE patch skipped or failed."
    log_info "[9/9] Fixing IDE workbench checksums..."
    fix_ide_checksums "${IDE_INSTALL_DIR}" || true

    log_success "All patches applied to Antigravity IDE (${IDE_INSTALL_DIR})."
}

patch_all() {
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
        app) patch_all_app "${pass_args[@]}" ;;
        ide) patch_all_ide "${pass_args[@]}" ;;
        all|*) patch_all_app "${pass_args[@]}"; patch_all_ide "${pass_args[@]}" ;;
    esac
}

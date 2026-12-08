#!/usr/bin/env bash
# Full suite update orchestrator

reapply_detected_app_patches() {
    if [ "$HAD_APP_MODELS" != true ] && [ "$HAD_APP_RTL" != true ] && \
       [ "$HAD_APP_SELECTOR" != true ] && [ "$HAD_APP_EXPERIMENTS" != true ] && \
       [ "$HAD_APP_WINDOW_BOUNDS" != true ] && [ "$HAD_APP_AUTO_UPDATER" != true ]; then
        return 0
    fi
    terminate_running_app
    log_info "Re-applying previously applied App patches..."
    if [ "$HAD_APP_MODELS" = true ]; then
        log_info "Re-applying Custom Models UI patch to App..."
        FORCE_INSTALL=true patch_models_app
    fi
    if [ "$HAD_APP_RTL" = true ] && [ "$SKIP_RTL" != true ]; then
        log_info "Re-applying RTL patch to App..."
        FORCE_INSTALL=true patch_rtl_app --force
    fi
    if [ "$HAD_APP_SELECTOR" = true ]; then
        log_info "Re-applying Multi-Account Selector to App..."
        FORCE_INSTALL=true patch_selector_app
    fi
    if [ "$HAD_APP_EXPERIMENTS" = true ]; then
        log_info "Re-applying Unified Experiments, Forking, Cost & Open-IDE to App..."
        FORCE_INSTALL=true patch_experiments_app
    fi
    if [ "$HAD_APP_WINDOW_BOUNDS" = true ]; then
        log_info "Re-applying X11 Window Bounds patch to App..."
        FORCE_INSTALL=true patch_window_bounds_app
    fi
    if [ "$HAD_APP_AUTO_UPDATER" = true ]; then
        log_info "Re-applying In-App Auto-Updater patch to App..."
        FORCE_INSTALL=true patch_auto_updater_app
    fi
}

reapply_detected_ide_patches() {
    if [ "$HAD_IDE_RTL" != true ] && [ "$HAD_IDE_SELECTOR" != true ] && \
       [ "$HAD_IDE_EXPERIMENTS" != true ] && [ "$HAD_IDE_AUTO_UPDATER" != true ]; then
        return 0
    fi
    terminate_running_ide
    log_info "Re-applying previously applied IDE patches..."
    if [ "$HAD_IDE_RTL" = true ] && [ "$SKIP_RTL" != true ]; then
        log_info "Re-applying RTL patch to IDE..."
        FORCE_INSTALL=true patch_rtl_ide --force
    fi
    if [ "$HAD_IDE_SELECTOR" = true ]; then
        log_info "Re-applying Multi-Account Selector to IDE..."
        FORCE_INSTALL=true patch_selector_ide
    fi
    if [ "$HAD_IDE_EXPERIMENTS" = true ]; then
        log_info "Re-applying Unified Experiments, Forking & Cost patch to IDE..."
        FORCE_INSTALL=true patch_experiments_ide
    fi
    if [ "$HAD_IDE_AUTO_UPDATER" = true ]; then
        log_info "Re-applying In-IDE Auto-Updater patch to IDE..."
        FORCE_INSTALL=true patch_auto_updater_ide
    fi
    fix_ide_checksums "${IDE_INSTALL_DIR}"
}

reapply_detected_patches() {
    log_info "Re-applying previously applied patches..."
    reapply_detected_app_patches
    reapply_detected_ide_patches
}

update_all() {
    auto_detect_installations
    resolve_dynamic_urls
    log_info "Inspecting pre-update status & patches..."
    check_status

    detect_active_app_patches
    detect_active_ide_patches
    log_info "Pre-update active patch detection:"
    log_info "  • App: Selector=${HAD_APP_SELECTOR}, RTL=${HAD_APP_RTL}, Experiments/Fork/OpenIDE=${HAD_APP_EXPERIMENTS}, WinBounds=${HAD_APP_WINDOW_BOUNDS}, Models=${HAD_APP_MODELS}, AutoUpdater=${HAD_APP_AUTO_UPDATER}"
    log_info "  • IDE: Selector=${HAD_IDE_SELECTOR}, RTL=${HAD_IDE_RTL}, Experiments/Fork=${HAD_IDE_EXPERIMENTS}, AutoUpdater=${HAD_IDE_AUTO_UPDATER}"

    log_info "Starting full suite update..."
    log_info "User configs, databases, keys, and history will be preserved."

    terminate_running_app
    install_binary "Antigravity-App" "$APP_URL" "$TARGET_APP_VER" "$APP_INSTALL_DIR"
    setup_account_1
    if [ -d "$PROFILE2_DIR" ] && [ -f "${LOCAL_BIN}/antigravity-acc2" ]; then
        setup_account_2
    fi
    reapply_detected_app_patches

    terminate_running_ide
    install_binary "Antigravity-IDE" "$IDE_URL" "$TARGET_IDE_VER" "$IDE_INSTALL_DIR"
    setup_ide_shortcuts
    reapply_detected_ide_patches

    log_info "Verifying post-update status & patches..."
    check_status
    log_success "Full suite update routine complete!"
}

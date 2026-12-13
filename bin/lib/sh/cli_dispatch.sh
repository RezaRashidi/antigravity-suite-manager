#!/usr/bin/env bash
# Command execution dispatcher

run_wizard_flow() {
    if declare -f run_installer_workflow >/dev/null 2>&1; then
        STEP_BY_STEP=true; START_STEP=1; run_installer_workflow
    else handle_wizard_command; fi
}

run_installer_step() {
    local s="$1"
    if declare -f run_step >/dev/null 2>&1; then
        STEP_BY_STEP=true; START_STEP="$(get_step_num "$s")"; run_installer_workflow
    else handle_wizard_command "--step" "$s"; fi
}

run_installer_only_step() {
    local s="$1"
    if declare -f run_step >/dev/null 2>&1; then
        ONLY_STEP="$(get_step_num "$s")"; run_installer_workflow
    else handle_wizard_command "--only-step" "$s"; fi
}

dispatch_command() {
    if [ -z "$COMMAND" ] || [ "$COMMAND" = "center" ] || [ "$COMMAND" = "control-center" ]; then
        interactive_menu; return 0
    fi
    case "$COMMAND" in
        gui|turbo)
            local tb=""
            if declare -f turbo_find_binary >/dev/null 2>&1; then
                tb=$(turbo_find_binary 2>/dev/null || true)
                [ -z "$tb" ] && tb=$(migrate_legacy_suite_to_turbo "${ANTIGRAVITY_SUITE_DIR:-}" "${LOCAL_BIN}" "${REAL_HOME}/.config/antigravity" 0 2>/dev/null || true)
            fi
            if [ -n "$tb" ] && [ -x "$tb" ]; then
                exec "$tb" gui "${CMD_ARGS[@]}"
            fi
            log_err "antigravity-turbo binary not found; falling back to terminal control center."
            ANTIGRAVITY_TUI=1 interactive_menu
            ;;
        classic-menu) show_classic_menu ;;
        wizard) run_wizard_flow ;;
        wizard_step) run_installer_step "$START_STEP" ;;
        only_step) run_installer_only_step "$ONLY_STEP" ;;
        detect) auto_detect_installations; detect_installations ;;
        relocate) handle_relocate_command ;;
        install) dispatch_install ;;
        keyring) dispatch_keyring ;;
        paths) handle_paths_command ;;
        status) resolve_dynamic_urls; check_status ;;
        all) install_antigravity_all ;;
        app) install_antigravity_app ;;
        ide) install_antigravity_ide ;;
        app1) setup_account_1 ;;
        app2) setup_account_2 ;;
        ide-shortcuts) setup_ide_shortcuts ;;
        set-icons|icons)
            if [ "$CLI_ICON_GIVEN" = true ]; then apply_icons_config
            else configure_icons_interactive "$SUB_COMMAND"; fi ;;
        cloud-sync) dispatch_cloud_sync "${CMD_ARGS[@]}" ;;
        custom-models|models) dispatch_custom_models "${CMD_ARGS[@]}" ;;
        migrate-chats) dispatch_migrate_chats "${CMD_ARGS[@]}" ;;
        export-history|export-chats) export_history "${CMD_ARGS[@]}" ;;
        import-history|import-chats) import_history "${CMD_ARGS[@]}" ;;
        export-suite|export-config) export_suite "${CMD_ARGS[@]}" ;;
        import-suite|import-config) import_suite "${CMD_ARGS[@]}" ;;
        export-all|export) export_all "${CMD_ARGS[@]}" ;;
        import-all|import) import_all "${CMD_ARGS[@]}" ;;
        backups|backup) manage_backups "${CMD_ARGS[@]}" ;;
        create-instance) create_instance "${CMD_ARGS[@]}" ;;
        list-instances) list_instances ;;
        set-history) set_history_mode "${CMD_ARGS[@]}" ;;
        set-skills) set_skills_mode "${CMD_ARGS[@]}" ;;
        set-accounts) set_accounts_mode "${CMD_ARGS[@]}" ;;
        remove-instance) remove_instance "${CMD_ARGS[@]}" ;;
        clean-data|delete-data|purge-data) dispatch_clean_data "${CMD_ARGS[@]}" ;;
        uninstall) dispatch_uninstall "${CMD_ARGS[@]}" ;;
        rtl|patch-rtl) FORCE_INSTALL=true dispatch_rtl "${CMD_ARGS[@]}" ;;
        unpatch-rtl) dispatch_unpatch_rtl "${CMD_ARGS[@]}" ;;
        update-rtl) update_rtl ;;
        checksums|fix-checksums|patch-checksums) fix_ide_checksums "${IDE_INSTALL_DIR:-/opt/antigravity}" ;;
        benchmark|bench|speed-test) dispatch_benchmark "${CMD_ARGS[@]}" ;;
        usage|tokens|usage-report|costs) dispatch_usage "${CMD_ARGS[@]}" ;;
        multi-account|multiaccount|accounts) dispatch_multi_account "${CMD_ARGS[@]}" ;;
        patch-selector|selector|patch-accounts) FORCE_INSTALL=true dispatch_selector "${CMD_ARGS[@]}" ;;
        unpatch-selector|unpatch-accounts) dispatch_unpatch_selector "${CMD_ARGS[@]}" ;;
        patch-codex|codex-patch) FORCE_INSTALL=true dispatch_addon_patch "codex" "${CMD_ARGS[@]}" ;;
        unpatch-codex) dispatch_addon_unpatch "codex" "${CMD_ARGS[@]}" ;;
        patch-gemini-key|gemini-key-patch) FORCE_INSTALL=true dispatch_addon_patch "gemini_key" "${CMD_ARGS[@]}" ;;
        unpatch-gemini-key) dispatch_addon_unpatch "gemini_key" "${CMD_ARGS[@]}" ;;
        experiments|patch-experiments|flags) FORCE_INSTALL=true dispatch_experiments "${CMD_ARGS[@]}" ;;
        unpatch-experiments|unpatch-flags) dispatch_unpatch_experiments "${CMD_ARGS[@]}" ;;
        fork|patch-fork) FORCE_INSTALL=true dispatch_fork_only "${CMD_ARGS[@]}" ;;
        unpatch-fork) dispatch_unpatch_fork_only "${CMD_ARGS[@]}" ;;
        open-ide|patch-open-ide) FORCE_INSTALL=true dispatch_open_ide_only "${CMD_ARGS[@]}" ;;
        unpatch-open-ide) dispatch_unpatch_open_ide_only "${CMD_ARGS[@]}" ;;
        context-cost|patch-context-cost|cost-patch) FORCE_INSTALL=true dispatch_context_cost "${CMD_ARGS[@]}" ;;
        unpatch-context-cost) dispatch_unpatch_context_cost "${CMD_ARGS[@]}" ;;
        share|patch-share) FORCE_INSTALL=true dispatch_share "${CMD_ARGS[@]}" ;;
        unpatch-share) dispatch_unpatch_share "${CMD_ARGS[@]}" ;;
        window-bounds|patch-window-bounds|patch-window|fix-window) dispatch_window_bounds "${CMD_ARGS[@]}" ;;
        unpatch-window-bounds|unpatch-window) dispatch_unpatch_window_bounds "${CMD_ARGS[@]}" ;;
        patch-models|models-patch) dispatch_patch_models "${CMD_ARGS[@]}" ;;
        unpatch-models) dispatch_unpatch_models "${CMD_ARGS[@]}" ;;
        patch-updater) FORCE_INSTALL=true dispatch_patch_updater "${CMD_ARGS[@]}" ;;
        unpatch-updater) dispatch_unpatch_updater "${CMD_ARGS[@]}" ;;
        patch-all|apply-all|patch-everything) FORCE_INSTALL=true dispatch_patch_all "${CMD_ARGS[@]}" ;;
        unpatch-all|all-unpatch|unpatch|restore|revert-patch) dispatch_unpatch_all "${CMD_ARGS[@]}" ;;
        traffic|trace|monitor) dispatch_traffic ;;
        update) dispatch_update "${CMD_ARGS[@]}" ;;
        downgrade) dispatch_downgrade "${CMD_ARGS[@]}" ;;
        update-repo|self-update|update-self) update_suite_repo ;;
        restart-services|restart-service|restart-daemon|restart-daemons) restart_suite_services ;;
        clean-cache) clean_cache ;;
        help) show_help ;;
    esac
}

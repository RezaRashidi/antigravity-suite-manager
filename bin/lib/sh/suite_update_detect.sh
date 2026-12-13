#!/usr/bin/env bash
# Detection of active patches and process management for updates

terminate_running_app() {
    local running
    running=$(pgrep -f "${APP_INSTALL_DIR}/antigravity" || true)
    if [ -n "$running" ]; then
        log_info "Stopping active Antigravity App processes before update..."
        pkill -f "${APP_INSTALL_DIR}/antigravity" 2>/dev/null || true
        pkill -f "${APP_INSTALL_DIR}/resources/bin/language_server" 2>/dev/null || true
        sleep 1.2
    fi
}

terminate_running_ide() {
    local running
    running=$(pgrep -f "${IDE_INSTALL_DIR}/antigravity-ide" || true)
    if [ -n "$running" ]; then
        log_info "Stopping active Antigravity IDE processes before update..."
        pkill -f "${IDE_INSTALL_DIR}/antigravity-ide" 2>/dev/null || true
        sleep 1.2
    fi
}

detect_active_app_patches() {
    ensure_app_install_dir
    local asar="${APP_INSTALL_DIR}/resources/app.asar"
    HAD_APP_SELECTOR=false
    HAD_APP_RTL=false
    HAD_APP_WINDOW_BOUNDS=false
    HAD_APP_MODELS=false
    HAD_APP_CODEX=false
    HAD_APP_GEMINI_KEY=false
    HAD_APP_EXPERIMENTS=false
    HAD_APP_FORK=false
    HAD_APP_OPEN_IDE=false
    HAD_APP_CONTEXT_COST=false
    HAD_APP_SHARE=false
    HAD_APP_AUTO_UPDATER=false

    [ ! -f "$asar" ] && return 0

    if grep -qa "multi_account_ui" "$asar" 2>/dev/null || grep -qa "ANTIGRAVITY_SUITE_SELECTOR_PATCH" "$asar" 2>/dev/null; then
        HAD_APP_SELECTOR=true
    fi
    if grep -qa "ANTIGRAVITY_SUITE_RTL" "$asar" 2>/dev/null || grep -qa "ANTIGRAVITY RTL PATCH" "$asar" 2>/dev/null; then
        HAD_APP_RTL=true
    fi
    if grep -qa "ANTIGRAVITY_SUITE_EXPERIMENTS_PATCH" "$asar" 2>/dev/null; then
        HAD_APP_EXPERIMENTS=true
    fi
    if grep -qa "ANTIGRAVITY_SUITE_FORK_PATCH" "$asar" 2>/dev/null || grep -qa "FORK_EXP_PRELOAD_START" "$asar" 2>/dev/null; then
        HAD_APP_FORK=true
    fi
    if grep -qa "ANTIGRAVITY_SUITE_OPEN_IDE_PATCH" "$asar" 2>/dev/null || grep -qa "OPEN_IDE_PRELOAD_START" "$asar" 2>/dev/null; then
        HAD_APP_OPEN_IDE=true
    fi
    if grep -qa "ANTIGRAVITY_SUITE_CONTEXT_COST_PATCH" "$asar" 2>/dev/null || grep -qa "SUITE_DEV_UI_START" "$asar" 2>/dev/null; then
        HAD_APP_CONTEXT_COST=true
    fi
    if grep -qa "ANTIGRAVITY_SUITE_SHARE_PATCH_V1" "$asar" 2>/dev/null || grep -qa "share_app_hook" "$asar" 2>/dev/null; then
        HAD_APP_SHARE=true
    fi
    if grep -qa "ANTIGRAVITY_SUITE_WINDOW_BOUNDS_PATCH" "$asar" 2>/dev/null; then
        HAD_APP_WINDOW_BOUNDS=true
    fi
    if grep -qa "antigravity-model-patch" "$asar" 2>/dev/null; then
        HAD_APP_MODELS=true
    fi
    if grep -qa "ANTIGRAVITY_SUITE_CODEX_PATCH" "$asar" 2>/dev/null; then
        HAD_APP_CODEX=true
    fi
    if grep -qa "ANTIGRAVITY_SUITE_GEMINI_KEY_PATCH" "$asar" 2>/dev/null; then
        HAD_APP_GEMINI_KEY=true
    fi
    if grep -qa "ANTIGRAVITY_SUITE_AUTO_UPDATER_PATCH_V1" "$asar" 2>/dev/null; then
        HAD_APP_AUTO_UPDATER=true
    fi
}

detect_active_ide_patches() {
    ensure_ide_install_dir 2>/dev/null || ensure_rtl_dirs 2>/dev/null || true
    local wb_js="${IDE_INSTALL_DIR}/resources/app/out/vs/workbench/workbench.desktop.main.js"
    local main_js="${IDE_INSTALL_DIR}/resources/app/out/main.js"
    local sel_marker="${IDE_INSTALL_DIR}/resources/app/out/antigravity_ide_selector_patch.marker"
    local fork_marker="${IDE_INSTALL_DIR}/resources/app/out/antigravity_fork_patch.marker"
    local exp_marker="${IDE_INSTALL_DIR}/resources/app/out/antigravity_ide_experiments_patch.marker"
    HAD_IDE_SELECTOR=false
    HAD_IDE_RTL=false
    HAD_IDE_MODELS=false
    HAD_IDE_CODEX=false
    HAD_IDE_GEMINI_KEY=false
    HAD_IDE_EXPERIMENTS=false
    HAD_IDE_FORK=false
    HAD_IDE_CONTEXT_COST=false
    HAD_IDE_SHARE=false
    HAD_IDE_AUTO_UPDATER=false

    [ ! -d "$IDE_INSTALL_DIR" ] && return 0

    if [ -f "$sel_marker" ] || \
       ([ -f "$main_js" ] && (grep -qa "antigravity-multi-account-ide.js" "$main_js" 2>/dev/null || grep -qa "AGY_CLOUDCODE_DAILY" "$main_js" 2>/dev/null)) || \
       ([ -f "$wb_js" ] && (grep -qa "antigravity-multi-account-ide.js" "$wb_js" 2>/dev/null || grep -qa "MULTI_ACCOUNT_IDE_PATCH" "$wb_js" 2>/dev/null)); then
        HAD_IDE_SELECTOR=true
    fi
    if [ -f "${IDE_INSTALL_DIR}/resources/app/out/antigravity_rtl_patch.marker" ] || ([ -f "$main_js" ] && (grep -qa "antigravity-rtl-main.js" "$main_js" 2>/dev/null || [ -f "${main_js}.rtl-bak" ])); then
        HAD_IDE_RTL=true
    fi
    if [ -f "$exp_marker" ] || ([ -f "$main_js" ] && grep -qa "antigravity-experiments-main.js" "$main_js" 2>/dev/null); then
        HAD_IDE_EXPERIMENTS=true
    fi
    if [ -f "$fork_marker" ] || ([ -f "$wb_js" ] && grep -qa "FORK_EXP" "$wb_js" 2>/dev/null); then
        HAD_IDE_FORK=true
    fi
    if [ -f "${IDE_INSTALL_DIR}/resources/app/out/antigravity_context_cost_patch.marker" ] || [ -f "${IDE_INSTALL_DIR}/resources/app/out/jetskiAgent/main.js.costctx-bak" ]; then
        HAD_IDE_CONTEXT_COST=true
    fi
    if [ -f "${IDE_INSTALL_DIR}/resources/app/out/antigravity_share_patch.marker" ] || ([ -f "$main_js" ] && grep -qa "antigravity-share-main.js" "$main_js" 2>/dev/null); then
        HAD_IDE_SHARE=true
    fi
    if [ -f "${IDE_INSTALL_DIR}/resources/app/out/antigravity_models_patch.marker" ]; then
        HAD_IDE_MODELS=true
    fi
    if [ -f "${IDE_INSTALL_DIR}/resources/app/out/antigravity_codex_patch.marker" ]; then
        HAD_IDE_CODEX=true
    fi
    if [ -f "${IDE_INSTALL_DIR}/resources/app/out/antigravity_gemini_key_patch.marker" ]; then
        HAD_IDE_GEMINI_KEY=true
    fi
    if [ -f "${IDE_INSTALL_DIR}/resources/app/out/antigravity_auto_updater_patch.marker" ] || ([ -f "$main_js" ] && grep -qa "antigravity-auto-updater-main.js" "$main_js" 2>/dev/null); then
        HAD_IDE_AUTO_UPDATER=true
    fi
}

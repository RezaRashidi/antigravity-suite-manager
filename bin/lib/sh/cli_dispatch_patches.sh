#!/usr/bin/env bash
# Helper dispatchers for patch management commands

# Resolve patch target without letting leading flags (e.g. --app-dir) clobber SUB_COMMAND.
_resolve_patch_target_and_args() {
    PATCH_DISPATCH_TARGET="${SUB_COMMAND:-all}"
    PATCH_DISPATCH_ARGS=()
    if [ $# -gt 0 ]; then
        case "$1" in
            app|ide|all)
                PATCH_DISPATCH_TARGET="$1"
                shift
                ;;
        esac
    fi
    PATCH_DISPATCH_ARGS=("$@")
    if [ "$PATCH_DISPATCH_TARGET" = "all" ]; then
        local has_app_dir=false has_ide_dir=false arg
        for arg in "${PATCH_DISPATCH_ARGS[@]}"; do
            [[ "$arg" == "--app-dir" || "$arg" == --app-dir=* ]] && has_app_dir=true
            [[ "$arg" == "--ide-dir" || "$arg" == --ide-dir=* ]] && has_ide_dir=true
        done
        if [ "$has_app_dir" = true ] && [ "$has_ide_dir" = false ]; then
            PATCH_DISPATCH_TARGET="app"
        elif [ "$has_ide_dir" = true ] && [ "$has_app_dir" = false ]; then
            PATCH_DISPATCH_TARGET="ide"
        fi
    fi
}

dispatch_rtl() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) patch_rtl_app "${PATCH_DISPATCH_ARGS[@]}" ;;
        ide) patch_rtl_ide "${PATCH_DISPATCH_ARGS[@]}" ;;
        all|*) patch_rtl_all "${PATCH_DISPATCH_ARGS[@]}" ;;
    esac
}

dispatch_unpatch_rtl() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) unpatch_rtl_app "${PATCH_DISPATCH_ARGS[@]}" ;;
        ide) unpatch_rtl_ide "${PATCH_DISPATCH_ARGS[@]}" ;;
        all|*) unpatch_rtl_all "${PATCH_DISPATCH_ARGS[@]}" ;;
    esac
}

dispatch_selector() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) patch_selector_app "${PATCH_DISPATCH_ARGS[@]}" ;;
        ide) patch_selector_ide "${PATCH_DISPATCH_ARGS[@]}" ;;
        all|*) patch_selector "${PATCH_DISPATCH_ARGS[@]}" ;;
    esac
}

dispatch_unpatch_selector() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) unpatch_selector_app "${PATCH_DISPATCH_ARGS[@]}" ;;
        ide) unpatch_selector_ide "${PATCH_DISPATCH_ARGS[@]}" ;;
        all|*) unpatch_selector "${PATCH_DISPATCH_ARGS[@]}" ;;
    esac
}

_turbo_addon_cmd() {
    [ $# -ge 2 ] || return 1
    local action="$1" addon="$2"; shift 2
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    local tbin="" c
    for c in "${HOME}/.local/bin/antigravity-turbo" "${ANTIGRAVITY_SUITE_DIR}/antigravity-turbo"; do
        [ -x "$c" ] && { tbin="$c"; break; }
    done
    [ -z "$tbin" ] && { log_err "antigravity-turbo binary not found to ${action} add-on '${addon}'."; return 1; }
    local extra=()
    local has_app=false has_ide=false has_force=false arg
    for arg in "${PATCH_DISPATCH_ARGS[@]}"; do
        [[ "$arg" == "--app-dir" || "$arg" == --app-dir=* ]] && has_app=true
        [[ "$arg" == "--ide-dir" || "$arg" == --ide-dir=* ]] && has_ide=true
        [[ "$arg" == "--force" || "$arg" == "-f" ]] && has_force=true
    done
    [ "$has_app" = false ] && [ -n "${APP_INSTALL_DIR:-}" ] && extra+=(--app-dir "${APP_INSTALL_DIR}")
    [ "$has_ide" = false ] && [ -n "${IDE_INSTALL_DIR:-}" ] && extra+=(--ide-dir "${IDE_INSTALL_DIR}")
    [ "$action" = "patch" ] && [ "${FORCE_INSTALL:-false}" = "true" ] && [ "$has_force" = false ] && extra+=(--force)
    "$tbin" "$action" "$PATCH_DISPATCH_TARGET" --only "$addon" "${PATCH_DISPATCH_ARGS[@]}" "${extra[@]}"
}

dispatch_addon_patch() { local a="$1"; shift; _turbo_addon_cmd patch "$a" "$@"; }
dispatch_addon_unpatch() { local a="$1"; shift; _turbo_addon_cmd unpatch "$a" "$@"; }

dispatch_experiments() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) patch_experiments_app "${PATCH_DISPATCH_ARGS[@]}" ;;
        ide) patch_experiments_ide "${PATCH_DISPATCH_ARGS[@]}" ;;
        all|*) patch_experiments_all "${PATCH_DISPATCH_ARGS[@]}" ;;
    esac
}

dispatch_unpatch_experiments() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) unpatch_experiments_app "${PATCH_DISPATCH_ARGS[@]}" ;;
        ide) unpatch_experiments_ide "${PATCH_DISPATCH_ARGS[@]}" ;;
        all|*) unpatch_experiments_all "${PATCH_DISPATCH_ARGS[@]}" ;;
    esac
}

dispatch_window_bounds() {
    auto_detect_installations
    patch_window_bounds_app "$@"
}

dispatch_unpatch_window_bounds() {
    auto_detect_installations
    unpatch_window_bounds_app "$@"
}

dispatch_patch_models() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) patch_models_app "${PATCH_DISPATCH_ARGS[@]}" ;;
        ide) patch_models_ide "${PATCH_DISPATCH_ARGS[@]}" ;;
        all|*) patch_models_all "${PATCH_DISPATCH_ARGS[@]}" ;;
    esac
}

dispatch_unpatch_models() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    case "$PATCH_DISPATCH_TARGET" in
        app) unpatch_models_app "${PATCH_DISPATCH_ARGS[@]}" ;;
        ide) unpatch_models_ide "${PATCH_DISPATCH_ARGS[@]}" ;;
        all|*) unpatch_models_all "${PATCH_DISPATCH_ARGS[@]}" ;;
    esac
}

dispatch_patch_all() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    patch_all "$PATCH_DISPATCH_TARGET" "${PATCH_DISPATCH_ARGS[@]}"
}

dispatch_unpatch_all() {
    auto_detect_installations
    _resolve_patch_target_and_args "$@"
    unpatch_all "$PATCH_DISPATCH_TARGET" "${PATCH_DISPATCH_ARGS[@]}"
}


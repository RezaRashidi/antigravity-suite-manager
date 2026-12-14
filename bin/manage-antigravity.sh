#!/usr/bin/env bash
# Antigravity & Antigravity IDE Suite Manager — Thin Go CLI Shim (v4.0)
set -euo pipefail

[ "${XDG_SESSION_TYPE:-}" = "wayland" ] || [ -n "${WAYLAND_DISPLAY:-}" ] && export ELECTRON_OZONE_PLATFORM_HINT="wayland" || {
    [ -n "${DISPLAY:-}" ] && export ELECTRON_OZONE_PLATFORM_HINT="x11" || export ELECTRON_OZONE_PLATFORM_HINT="auto"
}

SCRIPT_DIR="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || echo "${BASH_SOURCE[0]}")")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." 2>/dev/null && pwd || true)"

find_turbo_bin() {
    local c
    for c in "${ANTIGRAVITY_TURBO_BIN:-}" \
             "${REAL_HOME:-$HOME}/.local/bin/antigravity-turbo" \
             "${REAL_HOME:-$HOME}/.config/antigravity/bin/antigravity-turbo" \
             "$(command -v antigravity-turbo 2>/dev/null || true)"; do
        [ -n "$c" ] && [ -x "$c" ] && { echo "$c"; return 0; }
    done
    if [ -n "$REPO_DIR" ] && [ -f "${REPO_DIR}/go.mod" ] && command -v go >/dev/null 2>&1; then
        mkdir -p "${HOME}/.local/bin" 2>/dev/null || true
        (cd "$REPO_DIR" && bash "${REPO_DIR}/scripts/build-turbo.sh" "$(go env GOOS)" "$(go env GOARCH)" "${HOME}/.local/bin/antigravity-turbo")
        [ -x "${HOME}/.local/bin/antigravity-turbo" ] && { "${HOME}/.local/bin/antigravity-turbo" admin-rpc --op extract-daemon >/dev/null 2>&1 || true; echo "${HOME}/.local/bin/antigravity-turbo"; return 0; }
    fi
    return 1
}

TURBO_BIN="$(find_turbo_bin)" || { echo "Error: antigravity-turbo binary not found in PATH or ~/.local/bin." >&2; exit 1; }
while [ "${1:-}" = "--no-auto-update" ]; do shift; done
CMD="${1:-gui}"
shift || true

case "$CMD" in
    center|control-center|turbo|gui) exec "$TURBO_BIN" gui "$@" ;;
    patch-all|apply-all|patch-everything) exec "$TURBO_BIN" patch --force "$@" ;;
    unpatch-all|all-unpatch|unpatch|restore|revert-patch) exec "$TURBO_BIN" unpatch "$@" ;;
    rtl|patch-rtl) exec "$TURBO_BIN" patch --force --only rtl "$@" ;;
    unpatch-rtl) exec "$TURBO_BIN" unpatch --only rtl "$@" ;;
    patch-selector|selector|patch-accounts) exec "$TURBO_BIN" patch --force --only selector "$@" ;;
    unpatch-selector|unpatch-accounts) exec "$TURBO_BIN" unpatch --only selector "$@" ;;
    patch-codex|codex-patch) exec "$TURBO_BIN" patch --force --only codex "$@" ;;
    unpatch-codex) exec "$TURBO_BIN" unpatch --only codex "$@" ;;
    patch-gemini-key|gemini-key-patch) exec "$TURBO_BIN" patch --force --only gemini_key "$@" ;;
    unpatch-gemini-key) exec "$TURBO_BIN" unpatch --only gemini_key "$@" ;;
    experiments|patch-experiments|flags) exec "$TURBO_BIN" patch --force --only experiments "$@" ;;
    unpatch-experiments|unpatch-flags) exec "$TURBO_BIN" unpatch --only experiments "$@" ;;
    fork|patch-fork) exec "$TURBO_BIN" patch --force --only fork "$@" ;;
    unpatch-fork) exec "$TURBO_BIN" unpatch --only fork "$@" ;;
    open-ide|patch-open-ide) exec "$TURBO_BIN" patch --force --only open_ide "$@" ;;
    unpatch-open-ide) exec "$TURBO_BIN" unpatch --only open_ide "$@" ;;
    context-cost|patch-context-cost|cost-patch) exec "$TURBO_BIN" patch --force --only context_cost "$@" ;;
    unpatch-context-cost) exec "$TURBO_BIN" unpatch --only context_cost "$@" ;;
    share|patch-share) exec "$TURBO_BIN" patch --force --only share "$@" ;;
    unpatch-share) exec "$TURBO_BIN" unpatch --only share "$@" ;;
    window-bounds|patch-window-bounds|patch-window|fix-window) exec "$TURBO_BIN" patch --force --only window_bounds "$@" ;;
    unpatch-window-bounds|unpatch-window) exec "$TURBO_BIN" unpatch --only window_bounds "$@" ;;
    patch-models|models-patch) exec "$TURBO_BIN" patch --force --only models "$@" ;;
    unpatch-models) exec "$TURBO_BIN" unpatch --only models "$@" ;;
    patch-updater) exec "$TURBO_BIN" patch --force --only auto_updater "$@" ;;
    unpatch-updater) exec "$TURBO_BIN" unpatch --only auto_updater "$@" ;;
    downgrade|all|app|ide) exec "$TURBO_BIN" install "$CMD" "$@" ;;
    bench|speed-test|benchmark) exec "$TURBO_BIN" benchmark "$@" ;;
    backup|backups) exec "$TURBO_BIN" backups "$@" ;;
    migrate-chats) exec "$TURBO_BIN" history migrate "$@" ;;
    merge-history) exec "$TURBO_BIN" history merge "$@" ;;
    history) exec "$TURBO_BIN" history "$@" ;;
    fix-checksums|patch-checksums|checksums) exec "$TURBO_BIN" checksums --fix "$@" ;;
    create-instance) exec "$TURBO_BIN" instances create "$@" ;;
    list-instances) exec "$TURBO_BIN" instances list "$@" ;;
    remove-instance) exec "$TURBO_BIN" instances remove "$@" ;;
    set-history) exec "$TURBO_BIN" instances set-history "$@" ;;
    set-skills) exec "$TURBO_BIN" instances set-skills "$@" ;;
    set-accounts) exec "$TURBO_BIN" instances set-accounts "$@" ;;
    detect|usage|clean-data|models) exec "$TURBO_BIN" "$CMD" "$@" ;;
    multi-account|multiaccount|accounts) exec "$TURBO_BIN" accounts "$@" ;;
    update-repo|self-update|update-self) exec "$TURBO_BIN" self-update "$@" ;;
    help|-h|--help) exec "$TURBO_BIN" --help ;;
    *) exec "$TURBO_BIN" "$CMD" "$@" ;;
esac

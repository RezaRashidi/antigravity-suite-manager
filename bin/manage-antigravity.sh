#!/usr/bin/env bash
# Antigravity & Antigravity IDE Suite Manager
# Main modular CLI entry point
set -e

# Wayland / X11 desktop environment auto-detection
if [ "${XDG_SESSION_TYPE:-}" = "wayland" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
    export ELECTRON_OZONE_PLATFORM_HINT="wayland"
elif [ -n "${DISPLAY:-}" ]; then
    export ELECTRON_OZONE_PLATFORM_HINT="x11"
else
    export ELECTRON_OZONE_PLATFORM_HINT="auto"
fi

SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || echo "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(cd -P "$(dirname "$SCRIPT_PATH")" && pwd)"

# Discover Suite repository root and export PYTHONPATH
if [ -z "$ANTIGRAVITY_SUITE_DIR" ]; then
    for cand in "${SCRIPT_DIR}/.." "${SCRIPT_DIR}" "${REAL_HOME:-$HOME}/.antigravity-suite-manager" "/opt/antigravity-suite-manager"; do
        if [ -d "${cand}/src/antigravity_suite" ]; then
            export ANTIGRAVITY_SUITE_DIR="$(cd "$cand" && pwd)"
            break
        fi
    done
fi
if [ -n "$ANTIGRAVITY_SUITE_DIR" ] && [ -d "${ANTIGRAVITY_SUITE_DIR}/src" ]; then
    export PYTHONPATH="${ANTIGRAVITY_SUITE_DIR}/src:${PYTHONPATH:-}"
fi

# Self-heal symlinks to repository so PATH commands are always live
if [ -n "$ANTIGRAVITY_SUITE_DIR" ] && [ -d "${ANTIGRAVITY_SUITE_DIR}/bin" ]; then
    mkdir -p "${HOME}/.local/bin" 2>/dev/null || true
    [ "$(readlink "${HOME}/.local/bin/manage-antigravity.sh" 2>/dev/null)" = "${ANTIGRAVITY_SUITE_DIR}/bin/manage-antigravity.sh" ] || \
        ln -sfn "${ANTIGRAVITY_SUITE_DIR}/bin/manage-antigravity.sh" "${HOME}/.local/bin/manage-antigravity.sh" 2>/dev/null || true
    if [ "$(readlink "${HOME}/.local/bin/lib" 2>/dev/null)" != "${ANTIGRAVITY_SUITE_DIR}/bin/lib" ]; then
        [ ! -L "${HOME}/.local/bin/lib" ] && rm -rf "${HOME}/.local/bin/lib" 2>/dev/null || true
        ln -sfn "${ANTIGRAVITY_SUITE_DIR}/bin/lib" "${HOME}/.local/bin/lib" 2>/dev/null || true
    fi
fi

LIB_SH_DIR=""
for cand in "${ANTIGRAVITY_SUITE_DIR}/bin/lib/sh" "${SCRIPT_DIR}/lib/sh" "/usr/local/bin/lib/sh" "${HOME}/.local/bin/lib/sh"; do
    if [ -n "$cand" ] && [ -d "$cand" ]; then
        LIB_SH_DIR="$cand"
        break
    fi
done

if [ -z "$LIB_SH_DIR" ]; then
    echo "Error: Antigravity bash library not found (searched ${SCRIPT_DIR}/lib/sh)" >&2
    exit 1
fi

LIB_INSTALLER_DIR=""
for cand in "${ANTIGRAVITY_SUITE_DIR}/bin/lib/installer" "${SCRIPT_DIR}/lib/installer" "/usr/local/bin/lib/installer" "${HOME}/.local/bin/lib/installer"; do
    if [ -n "$cand" ] && [ -d "$cand" ]; then
        LIB_INSTALLER_DIR="$cand"
        break
    fi
done

# Source environment definitions first
# shellcheck source=/dev/null
source "${LIB_SH_DIR}/env.sh"

# Automatically pull latest suite updates before loading the rest of the runtime
if [ -f "${LIB_SH_DIR}/repo_update.sh" ]; then
    # shellcheck source=/dev/null
    source "${LIB_SH_DIR}/repo_update.sh"
    auto_update_suite_repo "$SCRIPT_PATH" "$@"
fi

# Source installer step modules if available
if [ -n "$LIB_INSTALLER_DIR" ]; then
    for mod in "${LIB_INSTALLER_DIR}"/*.sh; do
        [ -f "$mod" ] || continue
        case "$(basename "$mod")" in
            env.sh|bootstrap.sh|cli.sh) continue ;;
            *)
                # shellcheck source=/dev/null
                source "$mod" 2>/dev/null || true
                ;;
        esac
    done
fi

# Source all management sub-scripts
for mod in "${LIB_SH_DIR}"/*.sh; do
    [ -f "$mod" ] || continue
    [ "$(basename "$mod")" = "env.sh" ] && continue
    # shellcheck source=/dev/null
    source "$mod"
done

# Parse CLI arguments and dispatch command
parse_cli_args "$@"
dispatch_command

#!/usr/bin/env bash
# Antigravity Suite Manager repository self-update engine

find_suite_repo_root() {
    local candidate
    for candidate in \
        "$SCRIPT_DIR" \
        "${SCRIPT_DIR}/.." \
        "$PWD" \
        "${PWD}/.." \
        "${REAL_HOME}/.antigravity-suite-manager" \
        "${REAL_HOME}/antigravity-suite-manager" \
        "${REAL_HOME}/PhpstormProjects/antigravity-suite-manager" \
        "${REAL_HOME}/projects/antigravity-suite-manager" \
        "${REAL_HOME}/src/antigravity-suite-manager" \
        "/opt/antigravity-suite-manager"; do
        if [ -d "${candidate}/.git" ]; then
            echo "$(cd -P "$candidate" && pwd)"
            return 0
        fi
    done
    local py_repo
    py_repo=$(python3 -c "import antigravity_suite, os; print(os.path.abspath(os.path.join(os.path.dirname(antigravity_suite.__file__), '..', '..')))" 2>/dev/null || true)
    if [ -n "$py_repo" ] && [ -d "${py_repo}/.git" ]; then
        echo "$py_repo"
        return 0
    fi
    return 1
}

redeploy_suite_links() {
    local repo_dir="$1"
    [ -z "$repo_dir" ] || [ ! -d "$repo_dir" ] && return 1
    if [ -d "${repo_dir}/bin" ]; then
        mkdir -p "${LOCAL_BIN}" 2>/dev/null || true
        for f in "${repo_dir}/bin"/*; do
            [ -f "$f" ] || continue
            ln -sfn "$f" "${LOCAL_BIN}/$(basename "$f")" 2>/dev/null || cp -f "$f" "${LOCAL_BIN}/" 2>/dev/null || true
            chmod +x "${LOCAL_BIN}/$(basename "$f")" 2>/dev/null || true
        done
        if [ -d "${repo_dir}/bin/lib" ]; then
            [ ! -L "${LOCAL_BIN}/lib" ] && rm -rf "${LOCAL_BIN}/lib" 2>/dev/null || true
            ln -sfn "${repo_dir}/bin/lib" "${LOCAL_BIN}/lib" 2>/dev/null || true
        fi
    fi
    if [ -f "${repo_dir}/install.sh" ]; then
        cp -f "${repo_dir}/install.sh" "${LOCAL_BIN}/" 2>/dev/null || true
        chmod +x "${LOCAL_BIN}/install.sh" 2>/dev/null || true
        ln -sfn "${LOCAL_BIN}/install.sh" "${REAL_HOME}/install.sh" 2>/dev/null || true
    fi
    local py_ver
    py_ver=$(python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")' 2>/dev/null || echo "3")
    local user_sp="${REAL_HOME}/.local/lib/python${py_ver}/site-packages"
    mkdir -p "$user_sp" 2>/dev/null || true
    echo "${repo_dir}/src" > "${user_sp}/antigravity_suite.pth" 2>/dev/null || true
    ln -sfn "${LOCAL_BIN}/manage-antigravity.sh" "${LOCAL_BIN}/manage-antigravity" 2>/dev/null || true
    ln -sfn "${LOCAL_BIN}/manage-antigravity.sh" "${LOCAL_BIN}/antigravity-suite" 2>/dev/null || true
    ln -sfn "${LOCAL_BIN}/manage-antigravity.sh" "${REAL_HOME}/manage-antigravity.sh" 2>/dev/null || true
    ln -sfn "${LOCAL_BIN}/manage-antigravity.sh" "${REAL_HOME}/manage-antigravity" 2>/dev/null || true
    if [ -w "/usr/local/bin" ]; then
        ln -sfn "${LOCAL_BIN}/manage-antigravity.sh" "/usr/local/bin/manage-antigravity" 2>/dev/null || true
        ln -sfn "${LOCAL_BIN}/manage-antigravity.sh" "/usr/local/bin/manage-antigravity.sh" 2>/dev/null || true
        ln -sfn "${LOCAL_BIN}/manage-antigravity.sh" "/usr/local/bin/antigravity-suite" 2>/dev/null || true
    elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
        sudo -n ln -sfn "${LOCAL_BIN}/manage-antigravity.sh" "/usr/local/bin/manage-antigravity" 2>/dev/null || true
        sudo -n ln -sfn "${LOCAL_BIN}/manage-antigravity.sh" "/usr/local/bin/manage-antigravity.sh" 2>/dev/null || true
        sudo -n ln -sfn "${LOCAL_BIN}/manage-antigravity.sh" "/usr/local/bin/antigravity-suite" 2>/dev/null || true
    fi
}

auto_update_suite_repo() {
    local script_path="$1"; shift || true
    [ "${ANTIGRAVITY_NO_AUTO_UPDATE:-0}" = "1" ] && return 0
    [ "${ANTIGRAVITY_AUTO_UPDATED:-0}" = "1" ] && return 0
    [ "${ANTIGRAVITY_TEST:-0}" = "1" ] && return 0

    local arg
    for arg in "$@"; do
        case "$arg" in
            --no-auto-update|-h|--help|update-repo|self-update|update-self) return 0 ;;
        esac
    done

    local repo_dir
    repo_dir=$(find_suite_repo_root 2>/dev/null || true)
    [ -z "$repo_dir" ] || [ ! -d "${repo_dir}/.git" ] && return 0
    command -v git >/dev/null 2>&1 || return 0

    local dirty
    dirty=$(git -C "$repo_dir" -c core.fileMode=false status --porcelain --untracked-files=no 2>/dev/null || true)
    if [ -n "$dirty" ]; then
        log_warn "Suite git auto-update skipped (uncommitted local modifications in ${repo_dir})."
        return 0
    fi

    local branch head_before head_after
    branch=$(git -C "$repo_dir" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "main")
    [ "$branch" = "HEAD" ] && return 0
    head_before=$(git -C "$repo_dir" rev-parse HEAD 2>/dev/null || true)

    local pull_rc=0
    if command -v timeout >/dev/null 2>&1; then
        GIT_TERMINAL_PROMPT=0 GIT_HTTP_LOW_SPEED_LIMIT=1000 GIT_HTTP_LOW_SPEED_TIME=4 \
            timeout "${ANTIGRAVITY_GIT_TIMEOUT:-5}" git -C "$repo_dir" -c core.fileMode=false pull --ff-only --quiet origin "$branch" >/dev/null 2>&1 || pull_rc=$?
    else
        GIT_TERMINAL_PROMPT=0 GIT_HTTP_LOW_SPEED_LIMIT=1000 GIT_HTTP_LOW_SPEED_TIME=4 \
            git -C "$repo_dir" -c core.fileMode=false pull --ff-only --quiet origin "$branch" >/dev/null 2>&1 || pull_rc=$?
    fi

    if [ "$pull_rc" -ne 0 ]; then
        log_warn "Suite git auto-update offline or non-fast-forward (continuing with current version)."
        return 0
    fi

    head_after=$(git -C "$repo_dir" rev-parse HEAD 2>/dev/null || true)
    if [ -n "$head_before" ] && [ -n "$head_after" ] && [ "$head_before" != "$head_after" ]; then
        log_success "Suite updated automatically (${head_before:0:7}..${head_after:0:7}). Redeploying..."
        redeploy_suite_links "$repo_dir"
        if ! declare -f migrate_legacy_suite_to_turbo >/dev/null 2>&1; then
            if [ -f "${repo_dir}/bin/lib/sh/turbo_install.sh" ]; then
                # shellcheck source=/dev/null
                source "${repo_dir}/bin/lib/sh/turbo_install.sh" 2>/dev/null || true
            elif [ -n "${LIB_SH_DIR:-}" ] && [ -f "${LIB_SH_DIR}/turbo_install.sh" ]; then
                # shellcheck source=/dev/null
                source "${LIB_SH_DIR}/turbo_install.sh" 2>/dev/null || true
            fi
        fi
        if declare -f migrate_legacy_suite_to_turbo >/dev/null 2>&1; then
            migrate_legacy_suite_to_turbo "$repo_dir" "${LOCAL_BIN}" "${REAL_HOME}/.config/antigravity" 1 >/dev/null 2>&1 || true
        fi
        export ANTIGRAVITY_AUTO_UPDATED=1
        exec bash "$script_path" "$@"
    fi
    return 0
}

update_suite_repo() {
    log_info "Detecting Antigravity Suite Manager repository..."
    local repo_dir
    repo_dir=$(find_suite_repo_root) || {
        log_err "Failed to locate Antigravity Suite Manager git repository."
        return 1
    }
    log_info "Updating repository at ${repo_dir} via git pull..."
    local branch
    branch=$(git -C "$repo_dir" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "main")
    if [ "$(git -C "$repo_dir" rev-parse --is-shallow-repository 2>/dev/null)" = "true" ]; then
        log_info "Unshallowing repository to ensure complete history fetch..."
        git -C "$repo_dir" fetch --unshallow origin 2>/dev/null || true
    fi
    if ! git -C "$repo_dir" pull origin "$branch"; then
        log_err "Git pull failed for branch '$branch'."
        return 1
    fi
    log_success "Repository successfully updated from origin/${branch}."

    if [ -f "${repo_dir}/src/scale_icon.c" ]; then
        log_info "Recompiling Catmull-Rom resampler..."
        gcc -O3 -Wall "${repo_dir}/src/scale_icon.c" -lm -o "${LOCAL_BIN}/scale_icon" 2>/dev/null || true
        chmod +x "${LOCAL_BIN}/scale_icon" 2>/dev/null || true
    fi

    log_info "Redeploying suite scripts and libraries to ${LOCAL_BIN}..."
    redeploy_suite_links "$repo_dir"
    if declare -f migrate_legacy_suite_to_turbo >/dev/null 2>&1; then
        log_info "Updating Antigravity Turbo binary and Desktop shortcuts..."
        migrate_legacy_suite_to_turbo "$repo_dir" "${LOCAL_BIN}" "${REAL_HOME}/.config/antigravity" 1 >/dev/null || true
    fi
    log_info "Restarting background services with updated codebase..."
    restart_suite_services
    log_success "Antigravity Suite Manager repository update complete!"
}

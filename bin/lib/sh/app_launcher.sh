#!/usr/bin/env bash
# Unified dynamic App launcher and desktop entry generator for all instances.

write_dynamic_app_launcher() {
    local target="$1" prof="$2" udata="$3" wm="$4" desk="$5" icon="$6" tray="$7" pstore="$8" symlink="$9"
    local accounts_mode="${10:-shared}" router_port="${11:-41999}"

    local q_real_home q_prof q_udata q_wm q_desk q_icon q_tray q_app_dir q_local_bin q_pstore q_rport
    q_real_home="$(_sh_dq_escape "$REAL_HOME")"
    q_prof="$(_sh_dq_escape "$prof")"
    q_udata="$(_sh_dq_escape "$udata")"
    q_wm="$(_sh_dq_escape "$wm")"
    q_desk="$(_sh_dq_escape "$desk")"
    q_icon="$(_sh_dq_escape "$icon")"
    q_tray="$(_sh_dq_escape "$tray")"
    q_app_dir="$(_sh_dq_escape "$APP_INSTALL_DIR")"
    q_local_bin="$(_sh_dq_escape "$LOCAL_BIN")"
    q_pstore="$(_sh_dq_escape "${pstore%"${pstore##*[![:space:]]}"}")"
    q_rport="$(_sh_dq_escape "$router_port")"

    {
        printf '#!/usr/bin/env bash\n'
        printf 'set -e\n'
        printf 'export REAL_HOME="%s"\n' "$q_real_home"
        printf 'export PROFILE="%s"\n' "$q_prof"
        printf 'export HOME="${PROFILE}"\n'
        printf 'export XDG_CONFIG_HOME="${PROFILE}/.config"\n'
        printf 'export ANTIGRAVITY_DESKTOP_NAME="%s"\n' "$q_desk"
        printf 'export ANTIGRAVITY_APP_NAME="%s"\n' "$q_wm"
        printf 'export ANTIGRAVITY_ICON_PATH="%s"\n' "$q_icon"
        printf 'export ANTIGRAVITY_TRAY_ICON_PATH="%s"\n' "$q_tray"
        printf '_APP_INSTALL_DIR="%s"\n' "$q_app_dir"
        printf '_LOCAL_BIN="%s"\n' "$q_local_bin"
        printf '_UDATA_DIR="%s"\n' "$q_udata"
        printf '_WM_CLASS="%s"\n' "$q_wm"
        printf '_PSTORE_FLAG="%s"\n' "$q_pstore"
        if [ "$accounts_mode" = "isolated" ]; then
            printf 'export ANTIGRAVITY_ACCOUNTS_DIR="${PROFILE}/.config/antigravity/accounts"\n'
            printf 'export ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS="1"\n'
            printf 'export ANTIGRAVITY_ROUTER_PORT="%s"\n' "$q_rport"
            printf 'export ANTIGRAVITY_CLOUD_CODE_ENDPOINT="http://127.0.0.1:%s"\n' "$q_rport"
        else
            printf 'export ANTIGRAVITY_ACCOUNTS_DIR="%s/.config/antigravity/accounts"\n' "$q_real_home"
            printf 'export ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS="0"\n'
            printf 'export ANTIGRAVITY_ROUTER_PORT="41999"\n'
        fi
        cat <<'EOF'
if [ "${PROFILE}" != "${REAL_HOME}" ] && [ ! -L "${PROFILE}/.gemini/antigravity" ]; then
    export ANTIGRAVITY_PROFILE_ISOLATED_CHATS="1"
fi
EOF
        emit_launcher_ozone_detect
        cat <<'EOF'

if [ "$1" = "--restart" ] || [ "$1" = "-r" ]; then
    shift
    echo "[INFO] Terminating active instance (${_WM_CLASS})..."
    for p in $(pgrep -f "${_APP_INSTALL_DIR}/antigravity" 2>/dev/null || true); do
        [ "$p" = "$$" ] && continue
        if [ -r "/proc/$p/cmdline" ]; then
            cmd=$(tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null || true)
            [[ "$cmd" == *"antigravity-ide"* ]] && continue
            if [[ "$cmd" == *" --class=\"${_WM_CLASS}\""* ]] || [[ "$cmd" == *" --class=${_WM_CLASS} "* ]] || [[ "$cmd" == *" --class=${_WM_CLASS}" ]] || \
               [[ "$cmd" == *" --user-data-dir=\"${_UDATA_DIR}\""* ]] || [[ "$cmd" == *" --user-data-dir=${_UDATA_DIR} "* ]] || [[ "$cmd" == *" --user-data-dir=${_UDATA_DIR}" ]]; then
                kill -TERM "$p" 2>/dev/null || kill -9 "$p" 2>/dev/null || true
            fi
        fi
    done
    sleep 1.2
fi

# Detect stale instance running a deleted binary (updated on disk while running)
for p in $(pgrep -f "${_APP_INSTALL_DIR}/antigravity" || true); do
    if [ -L "/proc/$p/exe" ]; then
        exe_tgt=$(readlink "/proc/$p/exe" 2>/dev/null || true)
        if [[ "$exe_tgt" == *"(deleted)"* ]]; then
            echo "[INFO] Stale binary in RAM detected (app was updated on disk). Restarting..."
            kill -TERM "$p" 2>/dev/null || kill -9 "$p" 2>/dev/null || true
            sleep 1.2
            break
        fi
    fi
done

if [ $# -eq 0 ]; then
    running_pid=""
    for p in $(pgrep -f "${_APP_INSTALL_DIR}/antigravity" 2>/dev/null || true); do
        [ "$p" = "$$" ] && continue
        if [ -r "/proc/$p/cmdline" ]; then
            cmd=$(tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null || true)
            [[ "$cmd" == *"antigravity-ide"* ]] && continue
            if [[ "$cmd" == *" --class=\"${_WM_CLASS}\""* ]] || [[ "$cmd" == *" --class=${_WM_CLASS} "* ]] || [[ "$cmd" == *" --class=${_WM_CLASS}" ]] || \
               [[ "$cmd" == *" --user-data-dir=\"${_UDATA_DIR}\""* ]] || [[ "$cmd" == *" --user-data-dir=${_UDATA_DIR} "* ]] || [[ "$cmd" == *" --user-data-dir=${_UDATA_DIR}" ]]; then
                running_pid="$p"
                break
            fi
        fi
    done
    if [ -n "$running_pid" ] && [ "$running_pid" != "$$" ]; then
        echo "[INFO] ${_WM_CLASS} is already running (PID: ${running_pid}). Bringing to front..."
        [ "$OZONE_PLATFORM" = "x11" ] && python3 "${_LOCAL_BIN}/antigravity-apply-icon.py" --focus "${_WM_CLASS}" 2>/dev/null || true
        exit 0
    fi
fi

cd "${REAL_HOME}" || cd /tmp
[ "$OZONE_PLATFORM" = "x11" ] && ! pgrep -f "antigravity-apply-icon.py --daemon" >/dev/null 2>&1 && python3 "${_LOCAL_BIN}/antigravity-apply-icon.py" --daemon >/dev/null 2>&1 &
disown -a 2>/dev/null || true
[ -n "$_PSTORE_FLAG" ] && { mkdir -p "${PROFILE}/.gemini/cache"; touch "${PROFILE}/.gemini/cache/antigravity-keyring-unavailable"; }
if [ "${PROFILE}" != "${REAL_HOME}" ]; then
    mkdir -p "${PROFILE}/.config" "${PROFILE}/.gemini"
    if [ "${ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS:-0}" = "1" ]; then
        mkdir -p "${PROFILE}/.config/antigravity/accounts"
        chmod 700 "${PROFILE}/.config/antigravity" "${PROFILE}/.config/antigravity/accounts" 2>/dev/null || true
    else
        mkdir -p "${REAL_HOME}/.config/antigravity"
        if [ -L "${PROFILE}/.config/antigravity" ] || [ ! -e "${PROFILE}/.config/antigravity" ]; then
            ln -sfn "${REAL_HOME}/.config/antigravity" "${PROFILE}/.config/antigravity"
        fi
        [ -e "${REAL_HOME}/.gemini/jetski-standalone-oauth-token" ] && ln -sfn "${REAL_HOME}/.gemini/jetski-standalone-oauth-token" "${PROFILE}/.gemini/jetski-standalone-oauth-token"
    fi
    [ -e "${REAL_HOME}/.antigravity-rtl.json" ] && ln -sfn "${REAL_HOME}/.antigravity-rtl.json" "${PROFILE}/.antigravity-rtl.json"
fi

SANDBOX_FLAG=""
if [ -f "${_APP_INSTALL_DIR}/chrome-sandbox" ]; then
    sb_stat=$(stat -c "%u:%a" "${_APP_INSTALL_DIR}/chrome-sandbox" 2>/dev/null || true)
    if [ "$sb_stat" != "0:4755" ] && ! (sudo -n chown root:root "${_APP_INSTALL_DIR}/chrome-sandbox" 2>/dev/null && sudo -n chmod 4755 "${_APP_INSTALL_DIR}/chrome-sandbox" 2>/dev/null); then
        SANDBOX_FLAG="--no-sandbox"
    fi
fi

_LAUNCH_ARGS=()
[ -n "$SANDBOX_FLAG" ] && _LAUNCH_ARGS+=("$SANDBOX_FLAG")
if [ -n "${_PSTORE_FLAG:-}" ]; then
    read -r -a _PSTORE_PARTS <<< "$_PSTORE_FLAG"
    _LAUNCH_ARGS+=("${_PSTORE_PARTS[@]}")
fi
if [ -n "${OZONE_FLAG:-}" ]; then
    read -r -a _OZONE_PARTS <<< "$OZONE_FLAG"
    _LAUNCH_ARGS+=("${_OZONE_PARTS[@]}")
fi
EOF
        printf 'exec "%s/antigravity" "${_LAUNCH_ARGS[@]}" --user-data-dir="%s" --class="%s" --name="%s" "$@"\n' \
            "$q_app_dir" "$q_udata" "$q_wm" "$q_wm"
    } > "$target"
    chmod +x "$target"
    [ -n "$symlink" ] && ln -sfn "$target" "$symlink" || true
}

write_app_desktop_entry() {
    local target="$1" name="$2" comm="$3" exec_cmd="$4" icon="$5" wm="$6" restart_cmd="$7"
    cat <<EOF > "$target"
[Desktop Entry]
Name=${name}
GenericName=AI Pair Programmer
Comment=${comm}
Exec=${exec_cmd}
Terminal=false
Type=Application
Icon=${icon}
Categories=Development;IDE;
StartupWMClass=${wm}
MimeType=x-scheme-handler/antigravity;
StartupNotify=true
EOF
    if [ -n "$restart_cmd" ]; then
        cat <<EOF >> "$target"
Actions=Restart;

[Desktop Action Restart]
Name=Restart ${name}
Exec=${restart_cmd}
EOF
    fi
    chmod +x "$target"
}

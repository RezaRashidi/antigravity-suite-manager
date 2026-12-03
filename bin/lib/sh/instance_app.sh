#!/usr/bin/env bash
# Dynamic setup and configuration for Antigravity App instances (1, 2, N).

compute_clone_router_port() {
    local itype="${1:-app}" iid="${2:-2}"
    if [[ "$iid" =~ ^[0-9]+$ ]]; then
        local base=42000
        [ "$itype" = "ide" ] && base=42100
        local off=$(( iid % 99 ))
        [ "$off" -eq 0 ] && off=99
        echo "$(( base + off ))"
        return 0
    fi
    local h
    h=$(printf '%s:%s' "$itype" "$iid" | cksum | awk '{print $1}')
    echo "$(( 42200 + (h % 700) ))"
}

write_clone_metadata() {
    local prof="$1" itype="$2" iid="$3" hmode="${4:-shared}" smode="${5:-shared}" amode="${6:-shared}" rport="${7:-41999}"
    mkdir -p "$prof"
    cat <<EOF > "${prof}/.antigravity-clone.json"
{
  "type": "${itype}",
  "id": "${iid}",
  "history_mode": "${hmode}",
  "skills_mode": "${smode}",
  "accounts_mode": "${amode}",
  "router_port": ${rport}
}
EOF
}

setup_app_shared_config_links() {
    local prof="$1" skills_mode="${2:-shared}" accounts_mode="${3:-shared}"
    mkdir -p "${prof}/.gemini/cache" "${prof}/.local/share" "${prof}/.config"
    touch "${prof}/.gemini/cache/antigravity-keyring-unavailable"
    ln -sfn "$LOCAL_APPS" "${prof}/.local/share/applications"
    ln -sfn "$LOCAL_ICONS" "${prof}/.local/share/icons"

    if [ "$skills_mode" = "isolated" ]; then
        [ -L "${prof}/.gemini/config" ] && rm -f "${prof}/.gemini/config"
        mkdir -p "${prof}/.gemini/config/skills" "${prof}/.gemini/config/rules" "${prof}/.gemini/config/plugins" "${prof}/.gemini/config/hooks"
        [ -L "${prof}/.gemini/GEMINI.md" ] && rm -f "${prof}/.gemini/GEMINI.md"
        [ ! -f "${prof}/.gemini/GEMINI.md" ] && touch "${prof}/.gemini/GEMINI.md"
    else
        if [ -d "${prof}/.gemini/config" ] && [ ! -L "${prof}/.gemini/config" ]; then
            mv "${prof}/.gemini/config" "${prof}/.gemini/config.bak_$(date +%s)"
        fi
        ln -sfn "$SHARED_CONFIG_DIR" "${prof}/.gemini/config"
        if [ -f "$SHARED_GEMINI_DIR/GEMINI.md" ]; then
            if [ -f "${prof}/.gemini/GEMINI.md" ] && [ ! -L "${prof}/.gemini/GEMINI.md" ] && [ -s "${prof}/.gemini/GEMINI.md" ]; then
                mv "${prof}/.gemini/GEMINI.md" "${prof}/.gemini/GEMINI.md.bak_$(date +%s)"
            fi
            ln -sfn "$SHARED_GEMINI_DIR/GEMINI.md" "${prof}/.gemini/GEMINI.md"
        fi
    fi

    if [ "$accounts_mode" = "isolated" ]; then
        [ -L "${prof}/.config/antigravity" ] && rm -f "${prof}/.config/antigravity"
        mkdir -p "${prof}/.config/antigravity/accounts"
        chmod 700 "${prof}/.config/antigravity" "${prof}/.config/antigravity/accounts" 2>/dev/null || true
        [ -L "${prof}/.gemini/jetski-standalone-oauth-token" ] && rm -f "${prof}/.gemini/jetski-standalone-oauth-token"
    else
        mkdir -p "${REAL_HOME}/.config/antigravity"
        if [ -L "${prof}/.config/antigravity" ] || [ ! -e "${prof}/.config/antigravity" ]; then
            ln -sfn "${REAL_HOME}/.config/antigravity" "${prof}/.config/antigravity"
        fi
        if [ -e "${SHARED_GEMINI_DIR}/jetski-standalone-oauth-token" ]; then
            ln -sfn "${SHARED_GEMINI_DIR}/jetski-standalone-oauth-token" "${prof}/.gemini/jetski-standalone-oauth-token"
        fi
    fi

    if [ -e "${REAL_HOME}/.antigravity-rtl.json" ]; then
        ln -sfn "${REAL_HOME}/.antigravity-rtl.json" "${prof}/.antigravity-rtl.json"
    fi
    for sj in projects.json settings.json .env state.json trustedFolders.json; do
        if [ -f "$SHARED_GEMINI_DIR/$sj" ]; then
            if [ "$skills_mode" = "isolated" ] && [ "$sj" = "settings.json" ]; then
                continue
            fi
            ln -sfn "$SHARED_GEMINI_DIR/$sj" "${prof}/.gemini/$sj"
        fi
    done
    return 0
}

setup_app_isolated_profile() {
    local prof="$1" skills_mode="${2:-shared}" accounts_mode="${3:-shared}"
    setup_app_shared_config_links "$prof" "$skills_mode" "$accounts_mode"
    if [ -L "${prof}/.gemini/antigravity" ]; then
        rm -f "${prof}/.gemini/antigravity"
    fi
    mkdir -p "${prof}/.gemini/antigravity/conversations" "${prof}/.gemini/antigravity/brain"
    if [ "$skills_mode" != "isolated" ]; then
        for cj in mcp_config.json custom_models.json; do
            if [ -f "${SHARED_CONV_DIR}/${cj}" ]; then
                ln -sfn "${SHARED_CONV_DIR}/${cj}" "${prof}/.gemini/antigravity/${cj}"
            fi
        done
    else
        [ -L "${prof}/.gemini/antigravity/mcp_config.json" ] && rm -f "${prof}/.gemini/antigravity/mcp_config.json"
        if [ -f "${SHARED_CONV_DIR}/custom_models.json" ] && [ ! -e "${prof}/.gemini/antigravity/custom_models.json" ]; then
            ln -sfn "${SHARED_CONV_DIR}/custom_models.json" "${prof}/.gemini/antigravity/custom_models.json"
        fi
    fi
    return 0
}

setup_app_profile_symlinks() {
    local prof="$1" skills_mode="${2:-shared}" accounts_mode="${3:-shared}"
    setup_app_shared_config_links "$prof" "$skills_mode" "$accounts_mode"
    ln -sfn "$SHARED_CONV_DIR" "${prof}/.gemini/antigravity"
}

setup_app_instance() {
    local iid="${1:-1}"
    auto_detect_installations
    [ -z "$APP_INSTALL_DIR" ] && APP_INSTALL_DIR="/opt/antigravity2"
    apply_icons_config || true

    local prof udata wm desk title comm icon pass_store="" symlink="" r_cmd="" other=false
    if [ "$iid" = "1" ] || [ "$iid" = "primary" ]; then
        ([ -d "$PROFILE2_DIR" ] && [ -f "${LOCAL_BIN}/antigravity-acc2" ]) && other=true
        for p in "${REAL_HOME}"/.antigravity-profile-app-*; do [ -d "$p" ] && other=true; done
        wm="antigravity"; desk="antigravity.desktop"; title="Antigravity"; comm="Antigravity AI Platform"; icon="antigravity"
        [ "$other" = true ] && { wm="antigravity-1"; desk="antigravity-1.desktop"; title="Antigravity (Account 1)"; icon="antigravity-1"; }
        if [ "$KEYRING_MODE_APP1" = "normal" ]; then
            pass_store="--password-store=basic "
            mkdir -p "${REAL_HOME}/.gemini/cache"
            touch "${REAL_HOME}/.gemini/cache/antigravity-keyring-unavailable"
        fi
        prof="${REAL_HOME}"; udata="${REAL_HOME}/.config/Antigravity"; symlink="${LOCAL_BIN}/antigravity"
    elif [ "$iid" = "2" ] || [ "$iid" = "acc2" ]; then
        prof="${PROFILE2_DIR}"; udata="${PROFILE2_DIR}/.config/Antigravity"
        wm="antigravity-2"; desk="antigravity-2.desktop"; title="Antigravity (Account 2)"; comm="Antigravity AI Platform - Account 2"; icon="antigravity-acc2"
        [ "$KEYRING_MODE_APP2" = "normal" ] && pass_store="--password-store=basic "
        r_cmd="${LOCAL_BIN}/antigravity-acc2 --restart"
        setup_app_profile_symlinks "$prof"
    else
        prof="${REAL_HOME}/.antigravity-profile-app-${iid}"; udata="${prof}/.config/Antigravity"
        wm="antigravity-app-${iid}"; desk="${wm}.desktop"; title="Antigravity App (${iid})"; comm="Antigravity AI Platform - Instance ${iid}"; icon="${wm}"
        pass_store="--password-store=basic "
        r_cmd="${LOCAL_BIN}/${wm} --restart"
        setup_app_profile_symlinks "$prof"
    fi

    local target_bin="${LOCAL_BIN}/${wm}"
    [ "$iid" = "1" ] || [ "$iid" = "primary" ] && target_bin="${LOCAL_BIN}/antigravity-1"
    [ "$iid" = "2" ] || [ "$iid" = "acc2" ] && target_bin="${LOCAL_BIN}/antigravity-acc2"

    write_dynamic_app_launcher "$target_bin" "$prof" "$udata" "$wm" "$desk" "${LOCAL_ICONS}/${icon}.png" "${LOCAL_ICONS}/${icon}-tray.png" "$pass_store" "$symlink"
    write_app_desktop_entry "${LOCAL_APPS}/${desk}" "$title" "$comm" "${target_bin} %U" "${icon}" "$wm" "$r_cmd"
    if [ "$iid" = "1" ] || [ "$iid" = "primary" ]; then
        [ "$other" = true ] && rm -f "${LOCAL_APPS}/antigravity.desktop" 2>/dev/null || rm -f "${LOCAL_APPS}/antigravity-1.desktop" 2>/dev/null || true
        ensure_account1_icons "$icon"
        xdg-mime default "${desk}" x-scheme-handler/antigravity 2>/dev/null || true
    fi
    update-desktop-database "${LOCAL_APPS}" 2>/dev/null || true
    [ "$iid" != "1" ] && [ "$iid" != "primary" ] && setup_app_instance 1
    log_success "${title} configured."
}

setup_account_1() { setup_app_instance 1; }
setup_account_2() { setup_app_instance 2; }

#!/usr/bin/env bash
# Toggles history sharing mode (Shared vs Isolated) for any instance.

set_history_mode() {
    local itype="$1" iid="$2" target_mode="$3"
    [ -z "$itype" ] || [ -z "$iid" ] || [ -z "$target_mode" ] && {
        echo "Usage: $(basename "$0") set-history [app|ide] [instance_id] [shared|isolated]"; return 1;
    }
    itype=$(echo "$itype" | tr '[:upper:]' '[:lower:]')
    target_mode=$(echo "$target_mode" | tr '[:upper:]' '[:lower:]')

    local profile_gemini=""
    if [ "$itype" = "app" ]; then
        if [ "$iid" = "acc2" ] || { [ "$iid" = "2" ] && [ ! -d "${REAL_HOME}/.antigravity-profile-app-2" ] && [ -d "${PROFILE2_DIR:-${REAL_HOME}/.antigravity-profile2}" ]; }; then
            profile_gemini="${PROFILE2_DIR:-${REAL_HOME}/.antigravity-profile2}/.gemini/antigravity"
        else
            profile_gemini="${REAL_HOME}/.antigravity-profile-app-${iid}/.gemini/antigravity"
        fi
    elif [ "$itype" = "ide" ]; then
        profile_gemini="${REAL_HOME}/.gemini/antigravity-ide"
        [ "$iid" != "1" ] && [ "$iid" != "default" ] && profile_gemini="${REAL_HOME}/.antigravity-ide-profile-${iid}/.gemini/antigravity-ide"
    fi

    local parent_dir="$(dirname "$profile_gemini")"
    [ ! -d "$parent_dir" ] && { log_err "Instance dir for ${itype} '${iid}' missing (${parent_dir})."; return 1; }

    local mig_tool="${LOCAL_BIN}/antigravity-migration.py"
    [ ! -f "$mig_tool" ] && mig_tool="${SCRIPT_DIR}/bin/antigravity-migration.py"
    [ ! -f "$mig_tool" ] && mig_tool="${SCRIPT_DIR}/antigravity-migration.py"
    [ -f "$mig_tool" ] && python3 "$mig_tool" create-backup --category history --label "pre_set_history_${itype}_${iid}" >/dev/null 2>&1 || true

    if [ "$target_mode" = "shared" ]; then
        log_info "Switching ${itype} '${iid}' to SHARED history..."
        if [ "$itype" = "ide" ]; then
            local ide_conv="${profile_gemini}/conversations" ide_brain="${profile_gemini}/brain"
            mkdir -p "${SHARED_CONV_DIR}/conversations" "${SHARED_CONV_DIR}/brain"
            if [ -d "$profile_gemini" ] && [ ! -L "$profile_gemini" ]; then
                python3 "${LOCAL_BIN}/antigravity-merge-history.py" --source "$profile_gemini" --quiet 2>/dev/null || true
                [ -d "$ide_brain" ] && [ ! -L "$ide_brain" ] && { cp -rn "${ide_brain}"/* "${SHARED_CONV_DIR}/brain/" 2>/dev/null || true; mv "$ide_brain" "${ide_brain}.bak_$(date +%s)"; }
                [ -d "$ide_conv" ] && [ ! -L "$ide_conv" ] && mv "$ide_conv" "${ide_conv}.bak_$(date +%s)"
            fi
            ln -sfn "${SHARED_CONV_DIR}/conversations" "$ide_conv" && ln -sfn "${SHARED_CONV_DIR}/brain" "$ide_brain"
            ln -sfn "${SHARED_CONV_DIR}/conversation_summaries.db" "${profile_gemini}/conversation_summaries.db"
            [ -f "${SHARED_CONV_DIR}/agyhub_summaries_proto.pb" ] && ln -sfn "${SHARED_CONV_DIR}/agyhub_summaries_proto.pb" "${profile_gemini}/agyhub_summaries_proto.pb"
            merge_history
        else
            if [ -d "$profile_gemini" ] && [ ! -L "$profile_gemini" ]; then
                mkdir -p "${SHARED_CONV_DIR}/conversations" "${SHARED_CONV_DIR}/brain"
                python3 "${LOCAL_BIN}/antigravity-merge-history.py" --source "$profile_gemini" --quiet 2>/dev/null || true
                [ -d "${profile_gemini}/brain" ] && cp -rn "${profile_gemini}/brain"/* "${SHARED_CONV_DIR}/brain/" 2>/dev/null || true
                mv "$profile_gemini" "${profile_gemini}.bak_$(date +%s)"
            fi
            ln -sfn "$SHARED_CONV_DIR" "$profile_gemini" && merge_history
        fi
        log_success "${itype^^} '${iid}' is now linked to SHARED history."
    elif [ "$target_mode" = "isolated" ]; then
        log_info "Switching ${itype} '${iid}' to ISOLATED history..."
        if [ "$itype" = "ide" ]; then
            [ -L "$profile_gemini" ] && { rm -f "$profile_gemini"; mkdir -p "$profile_gemini"; }
            local ide_conv="${profile_gemini}/conversations" ide_brain="${profile_gemini}/brain"
            rm -f "$ide_conv" "$ide_brain" "${profile_gemini}/conversation_summaries.db" "${profile_gemini}/agyhub_summaries_proto.pb" 2>/dev/null || true
            mkdir -p "$ide_conv" "$ide_brain"
            cp -n "${SHARED_CONV_DIR}/conversations"/*.db* "$ide_conv/" 2>/dev/null || true
            cp -rn "${SHARED_CONV_DIR}/brain"/* "$ide_brain/" 2>/dev/null || true
            cp -n "${SHARED_CONV_DIR}"/*summaries* "${profile_gemini}/" 2>/dev/null || true
        else
            [ -L "$profile_gemini" ] && rm -f "$profile_gemini"
            mkdir -p "${profile_gemini}/conversations" "${profile_gemini}/brain"
            for cj in mcp_config.json custom_models.json; do
                [ -f "${SHARED_CONV_DIR}/${cj}" ] && ln -sfn "${SHARED_CONV_DIR}/${cj}" "${profile_gemini}/${cj}"
            done
        fi
        log_success "${itype^^} '${iid}' now has ISOLATED private history."
    else
        log_err "Unknown mode '${target_mode}'. Use 'shared' or 'isolated'."
        return 1
    fi
    _refresh_clone_metadata_from_disk "$itype" "$iid" "$(dirname "$parent_dir")" 2>/dev/null || true
}

_resolve_clone_profile_and_launcher() {
    local itype="$1" iid="$2"
    CLONE_PROFILE_DIR="" CLONE_LAUNCHER="" CLONE_WM_CLASS="" CLONE_DESK="" CLONE_ICON="" CLONE_TRAY="" CLONE_UDATA=""
    if [ "$itype" = "app" ]; then
        if [ "$iid" = "1" ] || [ "$iid" = "primary" ]; then
            return 2
        elif [ "$iid" = "acc2" ] || { [ "$iid" = "2" ] && [ ! -d "${REAL_HOME}/.antigravity-profile-app-2" ] && [ -d "${PROFILE2_DIR:-${REAL_HOME}/.antigravity-profile2}" ]; }; then
            CLONE_PROFILE_DIR="${PROFILE2_DIR:-${REAL_HOME}/.antigravity-profile2}"
            CLONE_LAUNCHER="${LOCAL_BIN}/antigravity-acc2"
            CLONE_WM_CLASS="antigravity-2"
            CLONE_DESK="antigravity-2.desktop"
            CLONE_ICON="${LOCAL_ICONS}/antigravity-acc2.png"
            CLONE_TRAY="${LOCAL_ICONS}/antigravity-acc2-tray.png"
        else
            CLONE_PROFILE_DIR="${REAL_HOME}/.antigravity-profile-app-${iid}"
            CLONE_LAUNCHER="${LOCAL_BIN}/antigravity-app-${iid}"
            CLONE_WM_CLASS="antigravity-app-${iid}"
            CLONE_DESK="${CLONE_WM_CLASS}.desktop"
            CLONE_ICON="${LOCAL_ICONS}/${CLONE_WM_CLASS}.png"
            CLONE_TRAY="${LOCAL_ICONS}/${CLONE_WM_CLASS}-tray.png"
        fi
        CLONE_UDATA="${CLONE_PROFILE_DIR}/.config/Antigravity"
    elif [ "$itype" = "ide" ]; then
        if [ "$iid" = "1" ] || [ "$iid" = "default" ]; then
            return 2
        fi
        CLONE_PROFILE_DIR="${REAL_HOME}/.antigravity-ide-profile-${iid}"
        CLONE_LAUNCHER="${LOCAL_BIN}/antigravity-ide-${iid}"
        CLONE_WM_CLASS="antigravity-ide-${iid}"
        CLONE_DESK="${CLONE_WM_CLASS}.desktop"
        CLONE_UDATA="${CLONE_PROFILE_DIR}/.config/Antigravity IDE"
    else
        return 1
    fi
    [ -d "$CLONE_PROFILE_DIR" ] || return 1
    return 0
}

_refresh_clone_metadata_from_disk() {
    local itype="$1" iid="$2" prof="$3"
    [ -d "$prof" ] || return 0
    local hmode="isolated" smode="isolated" amode="isolated" rport="41999"
    if [ "$itype" = "ide" ]; then
        [ -L "${prof}/.gemini/antigravity-ide/conversations" ] || [ -L "${prof}/.gemini/antigravity-ide" ] && hmode="shared"
    else
        [ -L "${prof}/.gemini/antigravity" ] && hmode="shared"
    fi
    [ -L "${prof}/.gemini/config" ] && smode="shared"
    if [ -L "${prof}/.config/antigravity" ]; then
        amode="shared"
    else
        amode="isolated"
        rport=$(compute_clone_router_port "$itype" "$iid")
    fi
    write_clone_metadata "$prof" "$itype" "$iid" "$hmode" "$smode" "$amode" "$rport"
}

set_skills_mode() {
    local itype="$1" iid="$2" target_mode="$3"
    [ -z "$itype" ] || [ -z "$iid" ] || [ -z "$target_mode" ] && {
        echo "Usage: $(basename "$0") set-skills [app|ide] [instance_id] [shared|isolated]"; return 1;
    }
    itype=$(echo "$itype" | tr '[:upper:]' '[:lower:]')
    target_mode=$(echo "$target_mode" | tr '[:upper:]' '[:lower:]')
    _resolve_clone_profile_and_launcher "$itype" "$iid"
    local rc=$?
    [ "$rc" -eq 2 ] && { log_warn "Primary ${itype^^} instance uses the master ~/.gemini/config pool and cannot be isolated."; return 1; }
    [ "$rc" -ne 0 ] && { log_err "Clone profile for ${itype} '${iid}' not found."; return 1; }

    local prof="$CLONE_PROFILE_DIR"
    mkdir -p "${prof}/.gemini"
    if [ "$target_mode" = "isolated" ]; then
        log_info "Switching ${itype^^} '${iid}' skills & rules to ISOLATED..."
        [ -L "${prof}/.gemini/config" ] && rm -f "${prof}/.gemini/config"
        mkdir -p "${prof}/.gemini/config/skills" "${prof}/.gemini/config/rules" "${prof}/.gemini/config/plugins" "${prof}/.gemini/config/hooks"
        [ -L "${prof}/.gemini/GEMINI.md" ] && rm -f "${prof}/.gemini/GEMINI.md"
        [ ! -f "${prof}/.gemini/GEMINI.md" ] && touch "${prof}/.gemini/GEMINI.md"
        if [ "$itype" = "app" ] && [ -L "${prof}/.gemini/antigravity/mcp_config.json" ]; then
            rm -f "${prof}/.gemini/antigravity/mcp_config.json"
        fi
        if [ "$itype" = "ide" ]; then
            mkdir -p "${prof}/.gemide"
            ln -sfn ../.gemini/config "${prof}/.gemide/config" 2>/dev/null || true
            ln -sfn ../.gemini/GEMINI.md "${prof}/.gemide/GEMINI.md" 2>/dev/null || true
        fi
        log_success "${itype^^} '${iid}' now has ISOLATED private skills & rules (${prof}/.gemini/config)."
    elif [ "$target_mode" = "shared" ]; then
        log_info "Switching ${itype^^} '${iid}' skills & rules to SHARED..."
        if [ -d "${prof}/.gemini/config" ] && [ ! -L "${prof}/.gemini/config" ]; then
            mv "${prof}/.gemini/config" "${prof}/.gemini/config.bak_$(date +%s)"
        fi
        ln -sfn "$SHARED_CONFIG_DIR" "${prof}/.gemini/config"
        if [ -f "${SHARED_GEMINI_DIR}/GEMINI.md" ]; then
            if [ -f "${prof}/.gemini/GEMINI.md" ] && [ ! -L "${prof}/.gemini/GEMINI.md" ] && [ -s "${prof}/.gemini/GEMINI.md" ]; then
                mv "${prof}/.gemini/GEMINI.md" "${prof}/.gemini/GEMINI.md.bak_$(date +%s)"
            fi
            ln -sfn "${SHARED_GEMINI_DIR}/GEMINI.md" "${prof}/.gemini/GEMINI.md"
        fi
        if [ "$itype" = "app" ] && [ ! -L "${prof}/.gemini/antigravity" ] && [ -f "${SHARED_CONV_DIR}/mcp_config.json" ]; then
            ln -sfn "${SHARED_CONV_DIR}/mcp_config.json" "${prof}/.gemini/antigravity/mcp_config.json"
        fi
        log_success "${itype^^} '${iid}' is now linked to SHARED skills & rules."
    else
        log_err "Unknown mode '${target_mode}'. Use 'shared' or 'isolated'."
        return 1
    fi
    _refresh_clone_metadata_from_disk "$itype" "$iid" "$prof"
}

set_accounts_mode() {
    local itype="$1" iid="$2" target_mode="$3"
    [ -z "$itype" ] || [ -z "$iid" ] || [ -z "$target_mode" ] && {
        echo "Usage: $(basename "$0") set-accounts [app|ide] [instance_id] [shared|isolated]"; return 1;
    }
    itype=$(echo "$itype" | tr '[:upper:]' '[:lower:]')
    target_mode=$(echo "$target_mode" | tr '[:upper:]' '[:lower:]')
    _resolve_clone_profile_and_launcher "$itype" "$iid"
    local rc=$?
    [ "$rc" -eq 2 ] && { log_warn "Primary ${itype^^} instance uses the master accounts vault and cannot be isolated."; return 1; }
    [ "$rc" -ne 0 ] && { log_err "Clone profile for ${itype} '${iid}' not found."; return 1; }

    local prof="$CLONE_PROFILE_DIR"
    local router_port="41999"
    mkdir -p "${prof}/.config" "${prof}/.gemini"
    if [ "$target_mode" = "isolated" ]; then
        router_port=$(compute_clone_router_port "$itype" "$iid")
        log_info "Switching ${itype^^} '${iid}' accounts to ISOLATED (router port ${router_port})..."
        [ -L "${prof}/.config/antigravity" ] && rm -f "${prof}/.config/antigravity"
        mkdir -p "${prof}/.config/antigravity/accounts"
        chmod 700 "${prof}/.config/antigravity" "${prof}/.config/antigravity/accounts" 2>/dev/null || true
        [ -L "${prof}/.gemini/jetski-standalone-oauth-token" ] && rm -f "${prof}/.gemini/jetski-standalone-oauth-token"
    elif [ "$target_mode" = "shared" ]; then
        log_info "Switching ${itype^^} '${iid}' accounts to SHARED (router port 41999)..."
        if [ -d "${prof}/.config/antigravity" ] && [ ! -L "${prof}/.config/antigravity" ]; then
            mv "${prof}/.config/antigravity" "${prof}/.config/antigravity.bak_$(date +%s)"
        fi
        mkdir -p "${REAL_HOME}/.config/antigravity"
        ln -sfn "${REAL_HOME}/.config/antigravity" "${prof}/.config/antigravity"
        [ -e "${SHARED_GEMINI_DIR}/jetski-standalone-oauth-token" ] && ln -sfn "${SHARED_GEMINI_DIR}/jetski-standalone-oauth-token" "${prof}/.gemini/jetski-standalone-oauth-token"
    else
        log_err "Unknown mode '${target_mode}'. Use 'shared' or 'isolated'."
        return 1
    fi

    auto_detect_installations 2>/dev/null || true
    APP_INSTALL_DIR="${APP_INSTALL_DIR:-/opt/Antigravity-x64}"
    IDE_INSTALL_DIR="${IDE_INSTALL_DIR:-/opt/antigravity-ide}"

    if [ "$itype" = "app" ]; then
        write_dynamic_app_launcher "$CLONE_LAUNCHER" "$prof" "$CLONE_UDATA" "$CLONE_WM_CLASS" "$CLONE_DESK" "$CLONE_ICON" "$CLONE_TRAY" "--password-store=basic " "" "$target_mode" "$router_port"
    elif [ "$itype" = "ide" ] && [ -f "$CLONE_LAUNCHER" ]; then
        python3 - "$CLONE_LAUNCHER" "$target_mode" "$router_port" "$REAL_HOME" <<'PYEOF'
import re, sys
lpath, mode, port, rhome = sys.argv[1:5]
txt = open(lpath, "r", encoding="utf-8", errors="ignore").read()
for pat in [
    r'^export ANTIGRAVITY_ACCOUNTS_DIR=.*\n?',
    r'^export ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS=.*\n?',
    r'^export ANTIGRAVITY_ROUTER_PORT=.*\n?',
    r'^export ANTIGRAVITY_CLOUD_CODE_ENDPOINT=.*\n?',
]:
    txt = re.sub(pat, '', txt, flags=re.M)
if mode == 'isolated':
    block = (
        'export ANTIGRAVITY_ACCOUNTS_DIR="${PROFILE}/.config/antigravity/accounts"\n'
        'export ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS="1"\n'
        f'export ANTIGRAVITY_ROUTER_PORT="{port}"\n'
        f'export ANTIGRAVITY_CLOUD_CODE_ENDPOINT="http://127.0.0.1:{port}"\n'
    )
else:
    block = (
        f'export ANTIGRAVITY_ACCOUNTS_DIR="{rhome}/.config/antigravity/accounts"\n'
        'export ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS="0"\n'
        'export ANTIGRAVITY_ROUTER_PORT="41999"\n'
    )
txt = re.sub(r'(export XDG_CONFIG_HOME=.*\n)', r'\1' + block, txt, count=1)
open(lpath, "w", encoding="utf-8").write(txt)
PYEOF
        chmod +x "$CLONE_LAUNCHER"
    fi
    _refresh_clone_metadata_from_disk "$itype" "$iid" "$prof"
    log_success "${itype^^} '${iid}' accounts mode set to ${target_mode^^} (Router port: ${router_port}). Restart this clone to apply."
}

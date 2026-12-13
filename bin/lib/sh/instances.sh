#!/usr/bin/env bash
# Interactive instance creation wizard orchestrator.

prompt_instance_type() {
    printf '%b\n' "${CYAN}=====================================================${NC}" >&2
    printf '%b\n' "${CYAN}         Create Antigravity Instance / Profile       ${NC}" >&2
    printf '%b\n' "${CYAN}=====================================================${NC}" >&2
    printf '%b\n' "Select Instance Type:\n  1) Antigravity App (Desktop App)\n  2) Antigravity IDE (VS Code Edition)" >&2
    read -rp "Enter choice [1-2]: " t_choice
    case "$t_choice" in 2|ide|IDE) echo "ide" ;; *) echo "app" ;; esac
}

prompt_history_mode() {
    printf '%b\n' "\nSelect Chats / History Mode:\n  1) Shared (Unified conversations & artifacts) [Default]\n  2) Isolated (Dedicated private conversations)" >&2
    read -rp "Enter choice [1-2]: " m_choice
    case "$m_choice" in 2|isolated|private) echo "isolated" ;; *) echo "shared" ;; esac
}

prompt_skills_mode() {
    printf '%b\n' "\nSelect Skills & Rules Mode:\n  1) Shared (Same ~/.gemini/config skills, rules & plugins) [Default]\n  2) Isolated (Dedicated private skills, rules, plugins & GEMINI.md)" >&2
    read -rp "Enter choice [1-2]: " s_choice
    case "$s_choice" in 2|isolated|private) echo "isolated" ;; *) echo "shared" ;; esac
}

prompt_accounts_mode() {
    printf '%b\n' "\nSelect Accounts Mode:\n  1) Shared (Same multi-account vault & router :41999) [Default]\n  2) Isolated (Dedicated private accounts vault & dedicated router port)" >&2
    read -rp "Enter choice [1-2]: " a_choice
    case "$a_choice" in 2|isolated|private) echo "isolated" ;; *) echo "shared" ;; esac
}

prompt_accent_hue() {
    printf '%b\n' "\nSelect Icon Accent Color / Recolor Glow:\n  1) Violet / Magenta (0.52)\n  2) Emerald Green (0.33)\n  3) Amber Orange (0.12)\n  4) Royal Sapphire Blue (0.60)\n  5) Ruby Rose (0.85)\n  6) Cyan / Teal (0.45)\n  7) Original Colors (No shift)" >&2
    read -rp "Enter choice [1-7, default: 1]: " h_choice
    case "$h_choice" in 2) echo "0.33" ;; 3) echo "0.12" ;; 4) echo "0.60" ;; 5) echo "0.85" ;; 6) echo "0.45" ;; 7) echo "" ;; *) echo "0.52" ;; esac
}

get_next_instance_id() {
    local itype="${1:-app}" max_id=1
    local p2="${PROFILE2_DIR:-${REAL_HOME}/.antigravity-profile2}"
    [ -d "$p2" ] && max_id=2
    for p in "${REAL_HOME}/.antigravity-profile-${itype}-"* "${REAL_HOME}/.antigravity-${itype}-profile-"*; do
        if [ -d "$p" ]; then
            local num="${p##*-}"
            if [[ "$num" =~ ^[0-9]+$ ]] && [ "$num" -gt "$max_id" ]; then
                max_id="$num"
            fi
        fi
    done
    echo "$((max_id + 1))"
}

create_instance() {
    local pos=() smode="" amode="" isolated_all=false
    while [ $# -gt 0 ]; do
        case "$1" in
            --skills|--skills-mode)
                [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != -* ]] || { log_err "Option '$1' requires a mode (shared|isolated)."; return 1; }
                smode="$2"; shift 2 ;;
            --skills=*|--skills-mode=*) smode="${1#*=}"; shift ;;
            --accounts|--accounts-mode)
                [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != -* ]] || { log_err "Option '$1' requires a mode (shared|isolated)."; return 1; }
                amode="$2"; shift 2 ;;
            --accounts=*|--accounts-mode=*) amode="${1#*=}"; shift ;;
            --isolated-all|--full-isolated) isolated_all=true; shift ;;
            *) pos+=("$1"); shift ;;
        esac
    done
    local itype="${pos[0]:-}" iid="${pos[1]:-}" imode="${pos[2]:-}" itheme="${pos[3]:-black}" ihue="${pos[4]:-}"
    if [ "$isolated_all" = true ]; then
        imode="${imode:-isolated}"
        smode="${smode:-isolated}"
        amode="${amode:-isolated}"
    fi
    auto_detect_installations
    APP_INSTALL_DIR="${APP_INSTALL_DIR:-/opt/Antigravity-x64}"
    IDE_INSTALL_DIR="${IDE_INSTALL_DIR:-/opt/antigravity-ide}"

    [ -z "$itype" ] && itype=$(prompt_instance_type)
    itype=$(echo "$itype" | tr '[:upper:]' '[:lower:]')
    if [ "$itype" != "app" ] && [ "$itype" != "ide" ]; then
        log_err "Invalid instance type '${itype}'. Must be 'app' or 'ide'."
        return 1
    fi

    if [ -z "$iid" ]; then
        local next_id
        next_id=$(get_next_instance_id "$itype")
        read -rp "Enter instance name or number [default: ${next_id}]: " iid
        iid="${iid:-$next_id}"
    fi
    iid=$(echo "$iid" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9_-]+/-/g; s/^-+|-+$//g')
    [ -z "$iid" ] && { log_err "Instance name cannot be empty."; return 1; }

    local interactive_flags=false
    [ -z "$imode" ] && interactive_flags=true
    [ -z "$imode" ] && imode=$(prompt_history_mode)
    imode=$(echo "$imode" | tr '[:upper:]' '[:lower:]')

    if [ -z "$smode" ]; then
        if [ "$interactive_flags" = true ]; then smode=$(prompt_skills_mode); else smode="shared"; fi
    fi
    smode=$(echo "$smode" | tr '[:upper:]' '[:lower:]')

    if [ -z "$amode" ]; then
        if [ "$interactive_flags" = true ]; then amode=$(prompt_accounts_mode); else amode="shared"; fi
    fi
    amode=$(echo "$amode" | tr '[:upper:]' '[:lower:]')

    [ -z "$ihue" ] && [ "$interactive_flags" = true ] && ihue=$(prompt_accent_hue)

    local rport="41999"
    [ "$amode" = "isolated" ] && rport=$(compute_clone_router_port "$itype" "$iid")

    log_info "Creating ${itype^^} instance '${iid}' [Chats: ${imode^^}, Skills: ${smode^^}, Accounts: ${amode^^}, Port: ${rport}]..."
    if [ "$itype" = "app" ]; then
        create_app_instance "$iid" "$imode" "$itheme" "$ihue" "$smode" "$amode"
    else
        create_ide_instance "$iid" "$imode" "$itheme" "$ihue" "$smode" "$amode"
    fi

    local prof_display="${REAL_HOME}/.antigravity-profile-app-${iid}"
    local bin_display="${APP_INSTALL_DIR}"
    [ "$itype" = "ide" ] && { prof_display="${REAL_HOME}/.antigravity-ide-profile-${iid}"; bin_display="${IDE_INSTALL_DIR}"; }

    log_success "Instance '${iid}' (${itype^^}) created successfully!"
    echo -e "  • Launcher:       ${BOLD}${LOCAL_BIN}/antigravity-${itype}-${iid}${NC}"
    echo -e "  • Desktop Entry:  ${BOLD}${LOCAL_APPS}/antigravity-${itype}-${iid}.desktop${NC}"
    echo -e "  • Profile Dir:    ${BOLD}${prof_display}${NC}"
    echo -e "  • Engine Binary:  ${BOLD}${bin_display}${NC} (shared patches)"
    echo -e "  • Chats Mode:     ${BOLD}${imode^^}${NC}"
    echo -e "  • Skills Mode:    ${BOLD}${smode^^}${NC}"
    echo -e "  • Accounts Mode:  ${BOLD}${amode^^}${NC} (Router port: ${rport})"
}

#!/usr/bin/env bash
# Interactive menu loop and routing

interactive_menu() {
    local sdir
    sdir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)"
    if [ "${ANTIGRAVITY_TUI:-0}" != "1" ] && declare -f turbo_has_display >/dev/null 2>&1 && turbo_has_display; then
        local turbo_bin=""
        turbo_bin=$(turbo_find_binary 2>/dev/null || true)
        if [ -z "$turbo_bin" ] && declare -f migrate_legacy_suite_to_turbo >/dev/null 2>&1; then
            local repo_dir="${ANTIGRAVITY_SUITE_DIR:-$sdir}"
            turbo_bin=$(migrate_legacy_suite_to_turbo "$repo_dir" "${LOCAL_BIN:-${REAL_HOME:-$HOME}/.local/bin}" "${REAL_HOME:-$HOME}/.config/antigravity" 0 2>/dev/null || true)
        fi
        if [ -n "$turbo_bin" ] && [ -x "$turbo_bin" ]; then
            launch_turbo_gui "$turbo_bin" 0
            return 0
        fi
    fi

    local detect_py="${sdir}/bin/antigravity-detect.py"
    [ ! -f "$detect_py" ] && detect_py="${sdir}/antigravity-detect.py"
    [ ! -f "$detect_py" ] && detect_py="${REAL_HOME}/.local/bin/antigravity-detect.py"

    if [ -f "$detect_py" ] && command -v python3 >/dev/null 2>&1; then
        set +e
        python3 "$detect_py" --control-center
        local code=$?
        set -e
        if [ "$code" -eq 10 ]; then run_wizard_flow; fi
        return 0
    fi
    show_classic_menu
}

show_classic_menu() {
    local has_acc2=false
    [ -d "$PROFILE2_DIR" ] && [ -f "${LOCAL_BIN}/antigravity-acc2" ] && has_acc2=true
    local app_opt="3) Install / Update Antigravity App"
    local acc2_opt="7) Create Secondary Account (Isolated Profile & Shared History)"
    if [ "$has_acc2" = true ]; then
        app_opt="3) Install / Update Antigravity App (Both Accounts)"
        acc2_opt="7) Configure / Repair Account 2 (Isolated Profile & Shared History)"
    fi
    echo -e "${CYAN}=====================================================${NC}"
    echo -e "${CYAN}   Antigravity & Antigravity IDE Suite Manager       ${NC}"
    echo -e "${CYAN}=====================================================${NC}"
    echo "1) Install Antigravity Suite (App + IDE + RTL)"
    echo "2) Smart Update All (Auto re-applies active patches) [Uses cache]"
    echo "$app_opt"
    echo "4) Install / Update Antigravity IDE"
    echo "5) Detect & Scan Installed Antigravity Instances"
    echo "6) Check Versions, Cache & Patch Statuses (Status Table)"
    echo "$acc2_opt"
    echo "8) Apply / Update Internal RTL Patcher (App & IDE)"
    echo "9) Revert / Unpatch RTL Patcher"
    echo "10) Configure Icons & Appearance Themes"
    echo "13) Migrate Legacy Chats (v2.5.5 -> v2.6.0 Unified Storage)"
    echo "14) Create New Instance (App or IDE with Shared/Isolated History)"
    echo "15) List All Instances & History Statuses"
    echo "16) Set / Toggle Instance History Mode (Shared vs Isolated)"
    echo "17) Configure / Switch Keyring Mode (GNOME Keyring vs Normal File Storage)"
    echo "18) Configure / Switch Antigravity Installation Paths & Targets"
    echo "19) Antigravity Control Center & Step-by-Step Setup Wizard"
    echo "20) Remove an Instance (Cloned Profile)"
    echo "21) Force Full Re-download & Reinstall Everything (--force)"
    echo "22) Clean Download Cache (/tmp/antigravity-cache)"
    echo "23) Export Suite or History Archive (Cross-System Migration)"
    echo "24) Import Suite or History Archive (Cross-System Restore/Merge)"
    echo "25) Manage Backups & Snapshots (App, IDE, History, All, Restore)"
    echo "26) Clean / Delete Antigravity Data (App, IDE, History, All)"
    echo "27) Uninstall Antigravity Apps (With or Without Data)"
    echo "28) Update Suite Manager Repository (git pull, build & deploy)"
    echo "29) Restart Background Services (Sync & Icon Daemon)"
    echo "30) Benchmark AI Response Speed, Network Latencies & Context Bloat"
    echo "31) Multi-Account Manager (Vault, Login, Bindings & Quotas)"
    echo "32) Apply Prompt-Bar Multi-Account Selector Patch"
    echo "33) Revert / Unpatch Prompt-Bar Multi-Account Selector Patch"
    echo "34) Apply Unified Experiments, Forking, Cost & Open-IDE Patch (App & IDE)"
    echo "35) Revert / Unpatch Unified Experiments, Forking & Open-IDE Patch"
    echo "38) Cloud Sync (Rclone Encrypted Cross-System Push/Pull)"
    echo "39) Custom Models (Multi-Provider, Discovery & Selection)"
    echo "40) Connect / Inject Custom Models Proxy & UI (App & IDE)"
    echo "41) Revert / Unpatch In-App Custom Models Settings UI (App & IDE)"
    echo "42) Apply All Patches to All Targets (App & IDE)"
    echo "43) Apply Subagent Dynamic Multi-Account & Swarm Patch"
    echo "44) Revert Subagent Dynamic Multi-Account & Swarm Patch"
    echo "45) Downgrade Antigravity App or IDE to Previous Version"
    echo "46) Apply X11 Window Bounds Fix Patch (App)"
    echo "47) Revert / Unpatch X11 Window Bounds Fix (App)"
    echo "48) Revert / Unpatch All Patches (App & IDE)"
    echo "0) Exit"
    echo -e "${CYAN}-----------------------------------------------------${NC}"
    read -rp "Select an option [0-48]: " choice
    execute_menu_choice "$choice"
}

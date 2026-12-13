#!/usr/bin/env bash
# CLI argument and flag parser

parse_cli_args() {
    COMMAND=""; SUB_COMMAND=""; CMD_ARGS=(); START_STEP=1; ONLY_STEP=0; NON_INTERACTIVE=false

    while [ $# -gt 0 ]; do
        local flag_shift=0
        parse_config_flag "$1" "${2:-}" || flag_shift=$?
        if [ "$flag_shift" -eq 255 ]; then
            exit 1
        elif [ "$flag_shift" -gt 0 ]; then
            if [ "$#" -lt "$flag_shift" ]; then
                log_err "Option '$1' requires an argument."
                exit 1
            fi
            shift "$flag_shift"
            continue
        fi

        case "$1" in
            custom-models|models) COMMAND="models"; shift; CMD_ARGS=("$@"); break ;;
            cloud-sync|cloud) COMMAND="cloud-sync"; shift; CMD_ARGS=("$@"); break ;;
            migrate-chats|migrate|migrator|merge-history|merge|merger) COMMAND="migrate-chats"; shift; CMD_ARGS=("$@"); break ;;
            export-history|export-chats) COMMAND="export-history"; shift; CMD_ARGS=("$@"); break ;;
            import-history|import-chats) COMMAND="import-history"; shift; CMD_ARGS=("$@"); break ;;
            export-suite|export-config) COMMAND="export-suite"; shift; CMD_ARGS=("$@"); break ;;
            import-suite|import-config) COMMAND="import-suite"; shift; CMD_ARGS=("$@"); break ;;
            export-all|export) COMMAND="export-all"; shift; CMD_ARGS=("$@"); break ;;
            import-all|import) COMMAND="import-all"; shift; CMD_ARGS=("$@"); break ;;
            backups|backup) COMMAND="backups"; shift; CMD_ARGS=("$@"); break ;;
            create-instance|add-instance|add) COMMAND="create-instance"; shift; CMD_ARGS=("$@"); break ;;
            list-instances|list) COMMAND="list-instances"; shift ;;
            set-history|toggle-history) COMMAND="set-history"; shift; CMD_ARGS=("$@"); break ;;
            set-skills|toggle-skills) COMMAND="set-skills"; shift; CMD_ARGS=("$@"); break ;;
            set-accounts|toggle-accounts) COMMAND="set-accounts"; shift; CMD_ARGS=("$@"); break ;;
            remove-instance|remove) COMMAND="remove-instance"; shift; CMD_ARGS=("$@"); break ;;
            detect|scan|find) COMMAND="detect"; shift ;;
            relocate|relocate-path|move-install) COMMAND="relocate"; shift; CMD_ARGS=("$@"); break ;;
            install) COMMAND="install"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi ;;
            install-all) COMMAND="install"; SUB_COMMAND="all"; shift ;;
            install-app) COMMAND="install"; SUB_COMMAND="app"; shift ;;
            install-ide) COMMAND="install"; SUB_COMMAND="ide"; shift ;;
            set-keyring|keyring) COMMAND="keyring"; shift; CMD_ARGS=("$@"); break ;;
            paths|set-paths) COMMAND="paths"; shift; CMD_ARGS=("$@"); break ;;
            wizard|setup) COMMAND="wizard"; shift; CMD_ARGS=("$@"); break ;;
            center|control-center|menu) COMMAND="center"; shift; CMD_ARGS=("$@"); break ;;
            gui|turbo) COMMAND="gui"; shift; CMD_ARGS=("$@"); break ;;
            tui) export ANTIGRAVITY_TUI=1; COMMAND="center"; shift; CMD_ARGS=("$@"); break ;;
            classic-menu) COMMAND="classic-menu"; shift; CMD_ARGS=("$@"); break ;;
            rtl|patch-rtl) COMMAND="rtl"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            unpatch-rtl) COMMAND="unpatch-rtl"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            selector|patch-selector|patch-accounts) COMMAND="patch-selector"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            unpatch-selector|unpatch-accounts) COMMAND="unpatch-selector"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            patch-codex|codex-patch) COMMAND="patch-codex"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            unpatch-codex) COMMAND="unpatch-codex"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            patch-gemini-key|gemini-key-patch) COMMAND="patch-gemini-key"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            unpatch-gemini-key) COMMAND="unpatch-gemini-key"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            checksums|fix-checksums|patch-checksums) COMMAND="checksums"; shift; CMD_ARGS=("$@"); break ;;
            experiments|patch-experiments|flags) COMMAND="experiments"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            fork|patch-fork) COMMAND="fork"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            open-ide|patch-open-ide) COMMAND="open-ide"; SUB_COMMAND="app"; shift; CMD_ARGS=("$@"); break ;;
            context-cost|patch-context-cost|cost-patch) COMMAND="context-cost"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            unpatch-experiments|unpatch-flags) COMMAND="unpatch-experiments"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            unpatch-fork) COMMAND="unpatch-fork"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            unpatch-open-ide) COMMAND="unpatch-open-ide"; SUB_COMMAND="app"; shift; CMD_ARGS=("$@"); break ;;
            unpatch-context-cost) COMMAND="unpatch-context-cost"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            share|patch-share) COMMAND="share"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            unpatch-share) COMMAND="unpatch-share"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            window-bounds|patch-window-bounds|patch-window|fix-window) COMMAND="window-bounds"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            unpatch-window-bounds|unpatch-window) COMMAND="unpatch-window-bounds"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            patch-models|models-patch) COMMAND="patch-models"; shift; CMD_ARGS=("$@"); break ;;
            unpatch-models) COMMAND="unpatch-models"; shift; CMD_ARGS=("$@"); break ;;
            patch-updater|updater|auto-updater|patch-auto-updater) COMMAND="patch-updater"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            unpatch-updater|unpatch-auto-updater) COMMAND="unpatch-updater"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            patch-all|apply-all|patch-everything) COMMAND="patch-all"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            unpatch-all|all-unpatch|unpatch|restore|revert-patch) COMMAND="unpatch-all"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            clean-data|delete-data|purge-data) COMMAND="clean-data"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            uninstall) COMMAND="uninstall"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            set-icons|icons) COMMAND="set-icons"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            update) COMMAND="update"; shift; if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then SUB_COMMAND="$1"; shift; fi; CMD_ARGS=("$@"); break ;;
            update-all) COMMAND="update"; SUB_COMMAND="all"; shift; CMD_ARGS=("$@"); break ;;
            update-app) COMMAND="update"; SUB_COMMAND="app"; shift; CMD_ARGS=("$@"); break ;;
            update-ide) COMMAND="update"; SUB_COMMAND="ide"; shift; CMD_ARGS=("$@"); break ;;
            downgrade)
                COMMAND="downgrade"; shift
                if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then
                    SUB_COMMAND="$1"; shift
                    if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then
                        TARGET_DOWNGRADE_VER="$1"; shift
                    fi
                fi
                ;;
            downgrade-all)
                COMMAND="downgrade"; SUB_COMMAND="all"; shift
                if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then
                    TARGET_DOWNGRADE_VER="$1"; shift
                fi
                ;;
            downgrade-app)
                COMMAND="downgrade"; SUB_COMMAND="app"; shift
                if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then
                    TARGET_DOWNGRADE_VER="$1"; shift
                fi
                ;;
            downgrade-ide)
                COMMAND="downgrade"; SUB_COMMAND="ide"; shift
                if [ -n "${1:-}" ] && [[ "$1" != -* ]]; then
                    TARGET_DOWNGRADE_VER="$1"; shift
                fi
                ;;
            update-repo|self-update|update-self|24) COMMAND="update-repo"; shift ;;
            benchmark|bench|speed-test|26) COMMAND="benchmark"; shift; CMD_ARGS=("$@"); break ;;
            usage|tokens|usage-report|costs) COMMAND="usage"; shift; CMD_ARGS=("$@"); break ;;
            multi-account|multiaccount|accounts|27) COMMAND="multi-account"; shift; CMD_ARGS=("$@"); break ;;
            trace|monitor|traffic) COMMAND="traffic"; shift; break ;;
            restart-services|restart-service|restart-daemon|25) COMMAND="restart-services"; shift ;;
            status|all|app|ide|app1|app2|ide-shortcuts|update-rtl|clean-cache|help) COMMAND="$1"; shift ;;
            -h|--help) show_help; exit 0 ;;
            *) log_err "Unknown argument: $1"; show_help; exit 1 ;;
        esac
    done
    if [ ${#CMD_ARGS[@]} -gt 0 ]; then
        apply_trailing_config_flags "${CMD_ARGS[@]}" || exit 1
    fi
}

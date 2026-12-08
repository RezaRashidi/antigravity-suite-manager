#!/usr/bin/env bash
# CLI wrapper for relocating non-standard Antigravity installations & repairing shortcuts

handle_relocate_command() {
    local detect_script
    detect_script="$(find_detect_script 2>/dev/null || true)"
    if [ -z "$detect_script" ]; then
        log_err "antigravity-detect.py not found."
        return 1
    fi
    local extra_args=("--relocate")
    local target_filter=""
    local from_dir="" to_dir=""
    local remove_old=false
    local i=0
    local args=("${CMD_ARGS[@]}")
    while [ $i -lt ${#args[@]} ]; do
        case "${args[$i]}" in
            app|ide) target_filter="${args[$i]}" ;;
            --from) i=$((i+1)); from_dir="${args[$i]:-}" ;;
            --to) i=$((i+1)); to_dir="${args[$i]:-}" ;;
            --remove-old) remove_old=true ;;
        esac
        i=$((i+1))
    done
    [ -n "$target_filter" ] && extra_args+=("--relocate-type" "$target_filter")
    [ -n "$from_dir" ] && extra_args+=("--from-dir" "$from_dir")
    [ -n "$to_dir" ] && extra_args+=("--to-dir" "$to_dir")
    [ "$remove_old" = true ] && extra_args+=("--remove-old")

    python3 "$detect_script" "${extra_args[@]}"
    if [ -f "$PATHS_CONF" ]; then
        # shellcheck source=/dev/null
        source "$PATHS_CONF"
    fi
}

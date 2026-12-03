#!/usr/bin/env bash
# Dedicated creator for custom Antigravity App instances and profiles.

create_app_instance() {
    local iid="$1" imode="$2" itheme="${3:-black}" ihue="$4" smode="${5:-shared}" amode="${6:-shared}"

    local profile_dir="${REAL_HOME}/.antigravity-profile-app-${iid}" wm_class="antigravity-app-${iid}"
    local launcher="${LOCAL_BIN}/antigravity-app-${iid}" desktop="${LOCAL_APPS}/antigravity-app-${iid}.desktop"
    local router_port="41999"
    [ "$amode" = "isolated" ] && router_port=$(compute_clone_router_port "app" "$iid")

    if [ "$imode" = "shared" ]; then
        log_info "Configuring shared conversation history [Skills: ${smode^^}, Accounts: ${amode^^}]..."
        setup_app_profile_symlinks "$profile_dir" "$smode" "$amode"
    else
        log_info "Configuring isolated private conversation history [Skills: ${smode^^}, Accounts: ${amode^^}]..."
        setup_app_isolated_profile "$profile_dir" "$smode" "$amode"
    fi

    write_clone_metadata "$profile_dir" "app" "$iid" "$imode" "$smode" "$amode" "$router_port"

    log_info "Generating dedicated icon for ${wm_class}..."
    local icon_args=(--custom-instance "$wm_class" --custom-theme "$itheme")
    [ -n "$ihue" ] && icon_args+=(--custom-hue "$ihue")
    python3 "${LOCAL_BIN}/antigravity-generate-icons.py" "${icon_args[@]}" >/dev/null 2>&1 || true

    write_dynamic_app_launcher \
        "$launcher" \
        "${profile_dir}" \
        "${profile_dir}/.config/Antigravity" \
        "$wm_class" \
        "${wm_class}.desktop" \
        "${LOCAL_ICONS}/${wm_class}.png" \
        "${LOCAL_ICONS}/${wm_class}-tray.png" \
        "--password-store=basic " \
        "" \
        "$amode" \
        "$router_port"

    write_app_desktop_entry \
        "$desktop" \
        "Antigravity App (${iid})" \
        "Google Antigravity AI Assistant - Instance ${iid}" \
        "${launcher} %U" \
        "${wm_class}" \
        "${wm_class}" \
        "${launcher} --restart"

    update-desktop-database "$LOCAL_APPS" 2>/dev/null || true
    setup_app_instance 1
}

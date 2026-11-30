#!/usr/bin/env bash
# Dedicated creator for custom Antigravity App instances and profiles.

create_app_instance() {
    local iid="$1" imode="$2" itheme="${3:-black}" ihue="$4"

    local profile_dir="${REAL_HOME}/.antigravity-profile-app-${iid}" wm_class="antigravity-app-${iid}"
    local launcher="${LOCAL_BIN}/antigravity-app-${iid}" desktop="${LOCAL_APPS}/antigravity-app-${iid}.desktop"

    if [ "$imode" = "shared" ]; then
        log_info "Configuring shared conversation history with master pool..."
        setup_app_profile_symlinks "$profile_dir"
    else
        log_info "Configuring isolated private conversation history (shared accounts)..."
        setup_app_isolated_profile "$profile_dir"
    fi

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
        ""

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

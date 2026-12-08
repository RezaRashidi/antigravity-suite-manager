#!/usr/bin/env bash
# Antigravity IDE launcher script and desktop entry generator.

write_ide_launcher_and_desktop() {
    local ide_pass_store="$1"

    cat <<EOF > "${LOCAL_BIN}/antigravity-ide"
#!/usr/bin/env bash
export REAL_HOME="${REAL_HOME}"
export ANTIGRAVITY_ACCOUNTS_DIR="${REAL_HOME}/.config/antigravity/accounts"
export ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS="0"
export ANTIGRAVITY_ROUTER_PORT="\${ANTIGRAVITY_ROUTER_PORT:-41999}"
$(emit_launcher_ozone_detect)

if [ "\$1" = "--restart" ] || [ "\$1" = "-r" ]; then
    shift
    echo "[INFO] Terminating active IDE instance..."
    for p in \$(pgrep -f "${IDE_INSTALL_DIR}/antigravity-ide" 2>/dev/null || true); do
        [ "\$p" = "\$\$" ] && continue
        kill -TERM "\$p" 2>/dev/null || kill -9 "\$p" 2>/dev/null || true
    done
    sleep 1.2
fi

[ "\$OZONE_PLATFORM" = "x11" ] && ! pgrep -f "antigravity-apply-icon.py --daemon" >/dev/null 2>&1 && python3 "${LOCAL_BIN}/antigravity-apply-icon.py" --daemon >/dev/null 2>&1 &
disown -a 2>/dev/null || true
[ -n "${ide_pass_store}" ] && { mkdir -p "${REAL_HOME}/.gemide/cache" "${REAL_HOME}/.gemini/antigravity-ide/cache"; touch "${REAL_HOME}/.gemide/cache/antigravity-keyring-unavailable" "${REAL_HOME}/.gemini/antigravity-ide/cache/antigravity-keyring-unavailable"; }

SANDBOX_FLAG=""
if [ -f "${IDE_INSTALL_DIR}/chrome-sandbox" ]; then
    sb_stat=\$(stat -c "%u:%a" "${IDE_INSTALL_DIR}/chrome-sandbox" 2>/dev/null || true)
    if [ "\$sb_stat" != "0:4755" ] && ! (sudo -n chown root:root "${IDE_INSTALL_DIR}/chrome-sandbox" 2>/dev/null && sudo -n chmod 4755 "${IDE_INSTALL_DIR}/chrome-sandbox" 2>/dev/null); then
        SANDBOX_FLAG="--no-sandbox "
    fi
fi

IDE_ARGS=()
for arg in "\$@"; do
    if [[ "\$arg" == antigravity-ide://file/* ]]; then
        tgt="\${arg#antigravity-ide://file}"
        IDE_ARGS+=("\$(printf '%b' "\${tgt//%/\\\\x}")")
    elif [[ "\$arg" == "antigravity-ide://?windowId=_blank" ]]; then
        IDE_ARGS+=("--new-window")
    else
        IDE_ARGS+=("\$arg")
    fi
done

exec "${IDE_INSTALL_DIR}/antigravity-ide" \${SANDBOX_FLAG}${ide_pass_store}\${OZONE_FLAG}--user-data-dir="${REAL_HOME}/.config/Antigravity IDE" --class="antigravity-ide" --name="antigravity-ide" "\${IDE_ARGS[@]}"
EOF
    chmod +x "${LOCAL_BIN}/antigravity-ide"

    cat <<EOF > "${LOCAL_APPS}/antigravity-ide.desktop"
[Desktop Entry]
Name=Antigravity IDE
GenericName=Code Editor
Comment=Google Antigravity AI IDE
Exec=${LOCAL_BIN}/antigravity-ide %U
Terminal=false
Type=Application
Icon=antigravity-ide
Categories=TextEditor;Development;IDE;
StartupWMClass=antigravity-ide
MimeType=x-scheme-handler/antigravity-ide;
StartupNotify=true
EOF
    chmod +x "${LOCAL_APPS}/antigravity-ide.desktop"

    if [ ! -f "${LOCAL_ICONS}/antigravity-ide.png" ]; then
        if [ -f "${LOCAL_ICONS}/antigravity-master-white.png" ]; then
            cp -f "${LOCAL_ICONS}/antigravity-master-white.png" "${LOCAL_ICONS}/antigravity-ide.png" 2>/dev/null || true
        elif [ -f "${LOCAL_ICONS}/antigravity-master-black.png" ]; then
            cp -f "${LOCAL_ICONS}/antigravity-master-black.png" "${LOCAL_ICONS}/antigravity-ide.png" 2>/dev/null || true
        fi
    fi

    update-desktop-database "${LOCAL_APPS}" 2>/dev/null || true
    xdg-mime default antigravity-ide.desktop x-scheme-handler/antigravity-ide 2>/dev/null || true
}

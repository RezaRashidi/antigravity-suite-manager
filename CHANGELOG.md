# Changelog

## 2.6.0 - 2026-12-10
- Migrate `Antigravity Turbo` standalone UI to native Gio GUI (`internal/gui`) with Material 3 / Antigravity-aligned Light & Dark themes, selectable copyable labels, and responsive layouts.
- Add Linux curl-to-Go auto-migration (`bin/lib/sh/turbo_install.sh`, wired into `install.sh`, `repo_update.sh`, `suite_update.sh`, `menu.sh`) and Windows PowerShell installer (`install.ps1`), plus Desktop & App-Menu/Start-Menu shortcuts (`internal/shortcut`).
- Separate `share` (`LAN Chat Share & Server`) and split `experiments` into `experiments`, `fork`, `open_ide`, and `context_cost` standalone patches.
- Enforce strict per-chat `/api/multi-account/bind` & active-stream pinning (`bindings.js`, `api.js`, `server.js`) and position the account switch toast/chip above the prompt input box (`multi_account_ui.js`, `styles.css`).
- Update `README.md` with Linux/Windows one-line install commands and direct GitHub Releases links at the top.

## 2.5.0 - 2026-12-10
- Introduce **Antigravity Turbo (`antigravity-turbo`)**: single self-contained `CGO_ENABLED=0` Pure-Go binary for Windows & Linux with embedded JS/CSS/font/icon patch assets (zero Python, Node.js, or Git/Bash dependency on Windows).
- Add standalone Desktop GUI (`go-webview2` on Windows, Chrome/Chromium app window / browser fallback on Linux) + full CLI (`status`, `install`, `releases`, `patch`, `unpatch`, `checksums`, `self-update`, `shortcut`, `fonts`, `net-probe`, `relaunch`, `detached-update`, `egress`).
- Add In-App & In-IDE `⚡ Turbo` topbar/statusbar button and interactive modal connected to local router `/api/turbo/*` endpoints.
- Switch upstream egress to Pure-Go HTTP/2 transparent forwarder (`go_egress` / `antigravity-turbo egress`) with per-account proxy/connection isolation and authentic client headers.

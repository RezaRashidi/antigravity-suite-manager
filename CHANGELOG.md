# Changelog

## 4.0.0 - 2026-12-13
- **Two-Layer Go Core + Thin TypeScript Architecture:** Retires all 279 legacy Python runtime modules (`src/antigravity_suite/`) and standalone `.py` scripts, porting GNOME D-Bus Keyring (`internal/keyring` via `godbus/dbus/v5`), SQLite/Protobuf Conversation History Merge & Migration (`internal/history` via `modernc.org/sqlite` + `protowire`), Cloud Sync (`internal/cloudsync`), and Network Benchmark (`internal/bench`) natively into `antigravity-turbo` with a ~60-line backward-compatible `bin/manage-antigravity.sh` thin shim.
- **Manifest v2 Patcher (`schema: 2`) & Anchor Preflight:** Adds declarative `ownedFiles`, reference-counted `sharedFiles`, `dataPaths`, and dry-run `anchors` across all 12 patches in `bin/lib/patch/patch_versions.json` (`internal/patcher/manifest_v2.go`), plus Addon Isolation Matrix verification (`isolation_matrix_test.go`).
- **Unified Go Sidecar & Share Firewall (`internal/gateway`, `internal/sharegw`, `internal/redact`):** Adds `antigravity-turbo daemon` with unified `ProviderAdapter` streaming (`OpenAI`, `Responses`, `Codex`, `Anthropic`, `Gemini BYOK`), streaming gzip/UTF-8 decoding, context-canceled abort handling, 256-bit `X-Agy-Session-Token` capability auth, typed ACL route table, `protowire`-verified Share traversal firewall, ban-preserving IP rate limiter, and `go test -fuzz` coverage across `safefs`, `netprobe`, `gateway`, and `sharegw`.
- **TypeScript `runtime-ts/` & Immutable GUI Snapshot:** Adds strict TypeScript + `esbuild` bundle pipeline (`runtime-ts/`) providing `DisposableScope` leak prevention, Trusted-Types Pure-DOM `el(...)`, and `sidecar_supervisor.js`, alongside lock-free `ViewSnapshot` publishing and DI ports in `internal/gui`.

## 3.0.1 - 2026-12-13
- **OpenAI Responses API (`/v1/responses`) for Custom Models:** Add `responses` format & `OpenAI Responses` preset (`vendor/antigravity-model-proxy`, Control Center, Go CLI/GUI) preserving `originator` strictly for `codex`, `parallel_tool_calls` gating, and `output_text` fallbacks without forcing `temperature: 0.7`.
- **Share Gateway HTTP/HTTPS Auto-Detection:** Replace hardcoded `https:` upstream assumption across `share_gateway*` and `ls_rpc.js` with cached loopback protocol probing (`resolveUpstreamProtocol`) and EPROTO/WRONG_VERSION_NUMBER auto-retry, plus regression tests without `upstreamProtocol` overrides.
- **RTL Queued Chats, Live Fonts & Artifact Performance:** Style and BiDi-align queued chat cards (`[data-queued-msg-id]`), add shared live OS font discovery + `data:` URI `@font-face` loading across App/IDE frames (`rtl_host_shared.cjs`, `/api/turbo/rtl-fonts`), optimize huge artifact tables (`>80` cells via CSS inheritance) & 169-turn DOM telemetry observers, and enable right-click file context menus on chat `[data-testid="artifact-card"]` items.
- **CI & Auto-Release Resilience:** Handle restricted OS directory `PermissionError` in `normalize_workspace_uri` and auto-recover/publish missing or post-fix releases cleanly in `release-turbo.yml`.

## 3.0.0 - 2026-12-13
- **Multi-Provider Add-Ons (`codex` & `gemini_key`):** Add ChatGPT Codex OAuth PKCE & `~/.codex/auth.json` CLI import, Codex prompt caching (`prompt_cache_key`, `session_id`, deterministic `call_id` attribution with `HIT`/`MISS`/`BELOW_MIN` live telemetry), detailed reasoning summaries with `400` fallback, protobuf numeric tool-schema coercion (`type: 3 -> integer`), empty-stream failover handling, and native/Developer API Gemini Key pools with `429` failover.
- **Per-Provider & Per-Model Context Windows + Failover Refresh:** Scope global `contextTarget` to Google OAuth while enabling independent account-level and per-model context window overrides across Codex, Gemini Key, and Custom Endpoints, plus automatic model list refresh and active-plan catalog scoping on router failover.
- **12-Patch Decoupling, Keep-Data Default & Inline UX:** Enforce strict independence across all 12 patches via manifest dependencies, preserve user data by default on unpatch (`--purge-data` / `Unpatch & Delete Data` opt-in), and move unpatch confirmations plus Custom Model provider editing/deleting inline inside the target row/card without scroll jumps.
- **Performance, Proxy Dark Mode, RTL Fonts & Security Hardening:** Add non-blocking Stale-While-Revalidate account switching, progress-aware thinking stall watchdogs, linear `O(N)` WebSocket framing, 3-layer Vazirmatn typography (`local` + bundled WOFF2 + Google Fonts CDN with aligned CSPs), dark-mode Proxy Settings with consolidated Direct/TUN mode, Fail-Closed Share WebSocket firewall, local Host/Origin DNS-rebinding protection, SHA-256 updater verification, full Windows CI test coverage, and modularized JS/Go packages (`<= 500` Go lines).

## 2.6.10 - 2026-12-12
- Add 256px multi-size plain ICO taskbar icons, Start Menu/Taskbar shortcut repair, FIFO GUI job queue, and Explorer launch fixes (`v2.6.1 - v2.6.10`).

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

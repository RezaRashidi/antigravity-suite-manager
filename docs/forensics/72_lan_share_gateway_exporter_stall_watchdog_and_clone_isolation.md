# Issue 70: LAN Chat Share Gateway, Clean MD/PDF Exporter, Thinking Stall Watchdog & 3-Axis Clone Isolation

## Summary
Delivered four major suite capabilities with full security hardening and automated verification across Antigravity App, IDE, router, and instance management scripts:
1. **LAN Chat Share Gateway & WebSocket RPC Firewall** (`share_gateway.js`, `ws_proxy.js`, `api.js`, `suite_features_ui.js`)
2. **Clean Copy & Markdown/PDF Exporter** (`response_exporter.js`, `experiments_app_hook.js`, `suite_features_ui.js`)
3. **Thinking Stall Watchdog & Accurate Decode Speed Telemetry** (`router/server.js`, `router/usage_live.js`, `experiments_catalog.js`)
4. **3-Axis Clone Isolation (`Chats` / `Skills` / `Accounts`) & Strict Patch Target Scoping** (`bin/lib/sh/*`, `src/antigravity_suite/detect/*`)

---

## Key Changes

### 1. LAN Chat Share Gateway & WebSocket Firewall (`bin/lib/patch/router/share_gateway.js`, `ws_proxy.js`)
- **Single-Chat & Full-Access Modes**: Exposes `POST /api/share/{create,update,revoke}` and `GET /api/share/list` behind `enable-lan-chat-share`. Single-chat links enforce Read-Only or Interactive mode with per-link toggles for `allowFiles`, `allowFileWrite`, `allowCommands`, and per-share `accountEmail` override. Full-Access links mint single-use Language Server bootstrap tokens (`mintLsBootstrapToken`).
- **NIC Binding & `0.0.0.0` All Networks**: Prioritizes physical LAN interfaces via `getLanInterfaces()`, rejects cross-interface connections via `isSocketAllowedForShare()`, and supports `0.0.0.0` All Networks with multi-NIC URL lists (`urls[]`).
- **Hardened Guest Isolation & RPC Firewall**:
  - Neutralizes `<script>` breakout XSS via `safeJsonForScript()`, strips master `x-codeium-csrf-token` headers on both HTTP and `/connect-websocket`, and blocks sensitive host paths (`.ssh`, `.aws`, `.config/antigravity/accounts`, other chat brain dirs) even across multi-pass percent-encoding and JSON unicode escapes.
  - Enforces strict UUID matching on state/file/command RPCs (`STRICT_UUID_REQUIRED_METHODS`), blocks dangerous empty-UUID lookups (`EMPTY_GUEST_SAFE_METHODS`), and filters `GetAllCascadeTrajectories` & `JetboxSubscribeToSummaries` WebSocket frames to the shared chat only.
  - Protects Full-Access endpoints with CSWSH/CSRF `Origin` & `Sec-Fetch-Site` checks, omits `activeShares` from `/healthz`, sets `X-Frame-Options`, `X-Content-Type-Options`, and `Referrer-Policy`, and rate-limits invalid `/s/` token probes (`429`).
- **1-Device Lock (`maxViewers: 1`) & One-Time Entry (`oneTime: true`)**:
  - Separates `/s/<token>` redemption from minted `HttpOnly; SameSite=Lax` `agy_share_sid` cookies stored in `_sessions`.
  - Binds guest sessions to source IP (`boundIp`) and `User-Agent` SHA-256 hash (`hashUserAgent`) on HTTP and WebSocket upgrades; evicts overflow viewers when `maxViewers` is lowered.
  - `oneTime: true` burns `/s/<token>` after the first real navigation (`entryConsumed = true`) while allowing guest page refreshes and WebSockets cleanly; `HEAD` and `Sec-Purpose`/`Purpose`/`X-Moz: prefetch` return `204` without consuming one-time links or device slots.
  - Live **Reset Lock** (`{ resetLock: true }`) revokes active cookies, closes WebSockets, and resets `entryConsumed`.

### 2. Clean Copy & Markdown/PDF Export (`bin/lib/patch/experiments/response_exporter.js`, `suite_features_ui.js`)
- **`enable-clean-copy-and-save`**: Strips agent tool-execution summaries (`Ran ...`, `Searched for ...`, `Viewed ...`, `Edited ...`, `Used MCP tool: ...`) from copied responses while keeping fenced code blocks intact (`stripToolExecutionText`, `extractCleanMarkdownFromSteps`).
- Adds a **Save** action next to **Copy** that writes UTF-8 Markdown and renders print-friendly RTL/LTR HTML (using bundled `Vazirmatn-Variable.woff2` and `javascript: false`) to PDF via Electron `BrowserWindow.printToPDF` into a private `/tmp` directory.

### 3. Thinking Stall Watchdog & Usage Speed Accuracy (`router/server.js`, `router/usage_live.js`)
- **`enable-thinking-stall-watchdog` (`thinkingStallTimeoutSec`, default `100s`)**: Monitors SSE chunks with `createThinkingLoopMonitor`, aborts thought-only hangs cleanly, retries silent TTFB timeouts automatically once, and provides manual cancellation via `POST /api/usage/abort-stream`.
- **`computeStreamTiming()`**: Separates buffered-after-wait flushes (`bufferedAfterWait`) and mid-stream thinking stalls (`stallMs`) from active decode `genMs`, and quarantines legacy polluted `router_timings.jsonl` rows.

### 4. 3-Axis Clone Isolation & Strict Patch Scoping (`bin/lib/sh/*`, `src/antigravity_suite/detect/*`)
- Adds strict `patch-all [app|ide|all]` scoping (`--app-dir`, `--ide-dir`) so patching App never touches IDE and vice versa.
- Adds independent `--skills` (`set-skills`) and `--accounts` (`set-accounts`) isolation modes alongside `--history` (`set-history`), tracking configuration in `.antigravity-clone.json`, setting `ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS="1"` (blocking `REAL_HOME` OAuth token inheritance in `router/accounts.js`), and assigning dedicated per-clone `ANTIGRAVITY_ROUTER_PORT` & `ANTIGRAVITY_CLOUD_CODE_ENDPOINT` values.

---

## Verification
- `node --test tests/*.js`: `35/35` tests passed (`fail 0`), including `tests/test_share_gateway.js`, `tests/test_response_copy_and_save.js`, and `tests/test_usage_speed_thinking_stall.js`.
- `PYTHONPATH=src python3 -m unittest discover -s tests`: `272` tests passed (`OK`), including `tests/test_patch_target_scoping.py`.
- `bash /home/reza/.antigravity-suite-manager/bin/manage-antigravity.sh patch-all`: exited `0` for both Antigravity App and Antigravity IDE.

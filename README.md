# Antigravity Suite Manager & Antigravity Turbo

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![OS: Linux & Windows](https://img.shields.io/badge/OS-Linux%20%7C%20Windows-E95420.svg)](#quick-install--direct-downloads)
[![Turbo GUI](https://img.shields.io/badge/Antigravity%20Turbo-Native%20Go%20GUI-00ADD8.svg)](#quick-install--direct-downloads)
[![Multi-Account](https://img.shields.io/badge/Multi--Account-Per--Chat%20Selector-success.svg)](#4-%EF%B8%8F-per-chat-multi-account-google-switching)
[![Custom Models](https://img.shields.io/badge/Custom%20Models-Claude%20%7C%20OpenAI%20%7C%20Ollama-blue.svg)](#5--custom-models--third-party-providers)

A powerful, all-in-one productivity suite and **native Go desktop app (`Antigravity Turbo`)** for **Google Antigravity** and **Antigravity IDE** on **Linux** and **Windows**. It eliminates quota bottlenecks, brings per-chat multi-account switching, unlocks external AI models, enables parallel subagent swarms, and ships as a single self-contained native GUI + CLI binary.

---

## ⚡ Quick Install & Direct Downloads

### 🐧 Linux — One-Line Install or Upgrade to Antigravity Turbo GUI
Run this command in your terminal (for both **fresh installs** and **automatic migration** from older bash/python versions — all accounts, bindings, custom models, and settings are preserved):

```bash
curl -fsSL https://raw.githubusercontent.com/RezaRashidi/antigravity-suite-manager/main/install.sh | bash
```

What this does automatically:
- Installs / upgrades the suite and downloads the native Go **`antigravity-turbo`** binary to `~/.local/bin/antigravity-turbo`
- Migrates legacy setups safely without touching your saved accounts, chats, or configs
- Creates the **`Antigravity Turbo`** Desktop shortcut (`~/Desktop/antigravity-turbo.desktop`) & Application Menu entry
- Launches the **Antigravity Turbo GUI** automatically (falls back cleanly to terminal Control Center over headless SSH)

### 🪟 Windows — One-Line Install or Upgrade (PowerShell)
Run in PowerShell (Windows 10/11 — no Python or Node.js installation required):

```powershell
irm https://raw.githubusercontent.com/RezaRashidi/antigravity-suite-manager/main/install.ps1 | iex
```

What this does automatically:
- Downloads `antigravity-turbo-windows-<amd64|arm64>.exe` from GitHub Releases and verifies `SHA256SUMS.txt`
- Installs into `%LOCALAPPDATA%\antigravity-turbo\antigravity-turbo.exe` and adds it to your User `PATH`
- Creates **`Antigravity Turbo`** Desktop & Start Menu shortcuts and launches the native GUI

### 📦 Direct Release Binaries (Linux & Windows)
- **Latest GitHub Release:** [https://github.com/RezaRashidi/antigravity-suite-manager/releases/latest](https://github.com/RezaRashidi/antigravity-suite-manager/releases/latest)

| Platform | Architecture | Direct Download |
| :--- | :--- | :--- |
| **Linux** | x86_64 (`amd64`) | [antigravity-turbo-linux-amd64](https://github.com/RezaRashidi/antigravity-suite-manager/releases/latest/download/antigravity-turbo-linux-amd64) |
| **Linux** | ARM64 (`arm64`) | [antigravity-turbo-linux-arm64](https://github.com/RezaRashidi/antigravity-suite-manager/releases/latest/download/antigravity-turbo-linux-arm64) |
| **Windows** | x86_64 (`amd64`) | [antigravity-turbo-windows-amd64.exe](https://github.com/RezaRashidi/antigravity-suite-manager/releases/latest/download/antigravity-turbo-windows-amd64.exe) |
| **Windows** | ARM64 (`arm64`) | [antigravity-turbo-windows-arm64.exe](https://github.com/RezaRashidi/antigravity-suite-manager/releases/latest/download/antigravity-turbo-windows-arm64.exe) |
| **Checksums** | All | [SHA256SUMS.txt](https://github.com/RezaRashidi/antigravity-suite-manager/releases/latest/download/SHA256SUMS.txt) |

---

## ✨ Core Features

### 1. ⚡ Antigravity Turbo Native GUI & Standalone CLI (Linux & Windows)
- **Zero-Runtime Desktop Control Center**: Built with Go + Gio UI into a single executable (`antigravity-turbo` / `antigravity-turbo.exe`) with Desktop & Start Menu shortcuts.
- **Full Parity With App & IDE Control Center**: Manage Control Center, Accounts & Quotas, Patch & Release Updates, RTL & Reading Typography, Experiment Flags, Backups, Network Proxy & Latency Benchmarks, and Structured Error Logs (`ERR-YYYYMMDD-XXXXXX`).
- **One-Click Self-Update & Patch Sync**: Check/update `antigravity-turbo`, official Antigravity App/IDE binaries, and suite patches (`patch-versions` aware) directly from the UI or CLI.

### 2. 🖥️ App Cloning & 3-Axis Multi-Instance Isolation (Linux)
- **Run Multiple Apps Side-by-Side**: Launch multiple independent Antigravity instances at the same time without process conflicts.
- **3-Axis Isolation (`Chats` / `Skills` / `Accounts`)**: Independently keep **Chats** shared or isolated (`--history`), **Skills/MCP configs** shared or isolated (`--skills`), and **Google Accounts & OAuth tokens** shared or isolated (`--accounts`, setting `ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS=1` and dedicated per-clone `ANTIGRAVITY_ROUTER_PORT`), with live toggles (`set-history`, `set-skills`, `set-accounts`).
- **Taskbar De-Grouping & Visual Themes**: Dedicated launcher shortcuts, distinct icon colors (Black / White), and clean window separation in your desktop dock.

### 3. 🔄 One-Shot Chat Migrator
- **Seamless Database Upgrade**: Upgrades legacy chat histories from older versions (v2.5.5 `state.vscdb`) into the modern unified v2.6.0+ SQLite database (`conversation_summaries.db`).
- **Zero Data Loss**: Automatically detects, validates, and transfers your conversations, titles, and trajectories with automated safety backups.

### 4. 🛡️ Per-Chat Multi-Account Google Switching
- **Use Multiple Google Accounts in One App**: Connect personal, work, and Google One AI Premium accounts simultaneously.
- **Per-Conversation Account Binding**: Pin Conversation A to Account 1, Conversation B to Account 2, or split active accounts between App and IDE independently.
- **In-Prompt Account Dropdown & Drag Reordering**: Pick your active account right next to the model selector inside the chat prompt bar and reorder priority via pointer drag.
- **Live Quota Display & Smart Failover**: View real-time weekly and 5-hour quota percentages/resets and switch automatically or manually on `403`/`429`.

### 5. 🤖 Custom Models, OpenAI Codex & Gemini Key (BYOK)
- **URL-Based Custom Endpoints (`models`)**: Connect OpenAI-compatible, Anthropic, Gemini, OpenRouter, or local Ollama endpoints via auto-discovery, toggle individual models, configure per-endpoint or per-model context windows, and edit or manage providers inline inside the card.
- **OpenAI Codex (`codex`)**: Authenticate via ChatGPT OAuth PKCE or import `~/.codex/auth.json`, track 5-hour/weekly quota buckets, configure per-account context limits, stream detailed reasoning summaries, and inspect live Prompt Cache status (`HIT`/`MISS`/`BELOW_MIN`).
- **Gemini API Key (`gemini_key`)**: Add native or custom Developer API Gemini keys with multi-key `429` pool failover, isolated utility-model routing rules, and independent context window limits.
- **Cross-Provider Isolation**: Active conversations and parallel subagents on different providers keep their model placeholders, utility rules, and context budgets isolated without interrupting other running chats.

### 6. 🐝 Subagent Swarms with Multi-Account Scaling
- **Parallel AI Workflows**: When launching autonomous subagents to write code, conduct research, or run background tests, the suite dynamically leases idle connected Google accounts so subagents don't exhaust your main conversation's quota.

### 7. 🧪 Modular Experiments, Forking, Open-IDE, Context/Cost & Telemetry
- **Independent Patch Modules**: `experiments`, `fork` (branching & historical step/worktree fork), `open_ide` (`Open in IDE` titlebar button), and `context_cost` (Context Ring, live `tok/s`, `TTFT`, `models.dev` cost repricing, `no-project` default, auth bypass) can each be patched or unpatched cleanly.
- **Stream Reliability, Zero-Token Retry & Auto-Recover**: Buffers `200 OK` headers until the first meaningful token arrives, retries hung connections on healthy accounts, detects thinking-stall loops (`100s` default), and provides safe UI auto-resume guards.
- **Productivity, Clean Export & Layout Controls**: Clean Copy & Save (Markdown + print-ready RTL PDF via `response_exporter.cjs`), Compact Layout, Full-Text Chat Search, Artifact Width, and `Chats / Project` limits.

### 8. 📊 Multi-Account Usage, Speed & Audit Analytics
- **Terminal & In-App Usage Analytics (`usage`)**: Read-only incremental scanner across `transcript.jsonl` trajectories and CLI sessions with account attribution, Cache Hit Rate, USD spend, E2E/Decode `tok/s`, 53-week SVG heatmap, and Session Audit tabs.

### 9. 🪟 X11 Window Bounds Fix & Display Auto-Detection
- **Automatic Wayland / X11 Detection**: Dynamically selects Chromium Ozone flags based on active session (`WAYLAND_DISPLAY` / `DISPLAY`).
- **X11 Maximize & Resize Viewport Fix (`window_bounds`)**: Standalone App ASAR patch fixing Linux App v2.30+ X11 `BaseWindow` bottom viewport cutoff.

### 10. ⇄ Internal Smart RTL & Typography Engine (`rtl`)
- **Zero-Dependency Self-Contained Patch**: First-character RTL detection for Persian/Arabic prose while preserving LTR code blocks, URLs, `@mention` pills, and table hosts (`md-table-host`), backed by a 3-layer font chain (`local` OS fonts + offline WOFF2 + Google Fonts Vazirmatn CDN) and aligned CSPs across App, IDE, Share Gateway, and HTML exports.

### 11. 🔌 Strict 12-Patch Decoupling & Keep-Data Default
- **Independent Add-Ons & Safe Removal**: Base (`selector`) and optional add-ons (`codex`, `gemini_key`, `models`, `rtl`, `experiments`, `fork`, `open_ide`, `context_cost`, `share`, `window_bounds`, `auto_updater`) install, update, and uninstall cleanly without breaking unrelated features; unpatching preserves user data by default unless `--purge-data` (or `Unpatch & Delete Data`) is explicitly chosen.

### 12. 🌐 LAN Chat Share, Server Mode & WebSocket Firewall (`share`)
- **3-Port Mode Isolation (`42999` / `43000` / `43001`)**: Independent standalone patch for Single Chat Guest Links, Full Access LAN Browser Workspace, and persistent password-authenticated Server Mode with remote Google OAuth Relay.

---

## ⌨️ Common Commands

### Standalone Binary (Linux & Windows)
```bash
antigravity-turbo                     # Open native Go GUI Control Center
antigravity-turbo status              # Show App/IDE & patch version status
antigravity-turbo patch --target all  # Apply all compatible patches
antigravity-turbo shortcut            # Create / repair Desktop & App Menu shortcuts
antigravity-turbo self-update         # Update antigravity-turbo binary from GitHub Releases
```

### Linux Suite Manager CLI
| Command | What it does |
| :--- | :--- |
| `~/manage-antigravity.sh` / `gui` | Launch **Antigravity Turbo** native Go GUI (auto-falls back to TUI on headless SSH) |
| `~/manage-antigravity.sh --tui` | Open the terminal Control Center dashboard |
| `~/manage-antigravity.sh update` | Upgrade Antigravity App + IDE + `antigravity-turbo`, re-applying active patches |
| `~/manage-antigravity.sh update-repo` | Pull latest suite code, update `antigravity-turbo` & Desktop shortcuts |
| `~/manage-antigravity.sh patch-all [app\|ide\|all]` | Apply all active patches in verified dependency order |
| `~/manage-antigravity.sh status` | Show installed versions, cache status, and active patches |
| `~/manage-antigravity.sh accounts` | Manage connected Google accounts, quotas & chat bindings |
| `~/manage-antigravity.sh usage` | Show multi-account token usage, Cache Hit Rate & USD spend |
| `~/manage-antigravity.sh unpatch` | Safely revert all patches back to original pristine state |

---

## 📄 License
This project is licensed under the [MIT License](LICENSE).

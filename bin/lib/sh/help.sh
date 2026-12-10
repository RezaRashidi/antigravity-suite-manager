#!/usr/bin/env bash
# Help and usage documentation for Antigravity Suite Manager

show_help() {
    cat <<EOF
Antigravity & Antigravity IDE Suite Manager

Usage:
  $(basename "$0") [command|options]

Interactive Modes:
  (no args)     Launch Antigravity Turbo native Go GUI (falls back to TUI in headless SSH)
  gui | turbo   Launch Antigravity Turbo native Go GUI explicitly
  --tui         Open the terminal Control Center (alias: tui, --classic-menu)
  --menu        Open the modern Control Center (launches GUI if display available)
  -w, --wizard  Launch the interactive step-by-step setup wizard (prompts after each step)
  -s, --step <N|name>      Start execution from step N (1-8 or alias e.g. paths, icons)
  -o, --only-step <N|name> Execute only step N and exit (1-8 or alias e.g. paths, icons)

Commands:
  status        Check installed vs target versions, patch statuses, and cache
  detect        Scan and identify all installed Antigravity instances on system (aliases: scan, find)
  install       Install Antigravity suite [all|app|ide] (default: all)
  all           Install / update Antigravity Suite (App, IDE, and RTL)
  app           Install / update Antigravity App (RTL patch)
  ide           Install / update Antigravity IDE and RTL patch
  app1          Configure Primary App launcher and desktop shortcut
  app2          Configure Account 2 isolated profile, shared history, and shortcuts (optional)
  ide-shortcuts Configure Antigravity IDE launcher and desktop shortcut
  set-icons     Configure or re-apply icons (Black/White and Acc 2 Recolor)
  cloud         Encrypted cloud sync for cross-system chat continuation (push/pull/status)
  migrate-chats Migrate legacy chats (v2.5.5 -> v2.6.0) into unified storage (alias: migrate)
  keyring       Configure & switch credential storage (GNOME Keyring vs Normal File Storage)
  paths         Configure & switch Antigravity installation paths (interactive or CLI)
  wizard        Launch the interactive step-by-step setup wizard (alias: setup)
  create-instance Create arbitrary App or IDE instances with shared/isolated history (alias: add)
  list-instances  Show all created App and IDE instances and their history status (alias: list)
  set-history     Toggle instance history between 'shared' and 'isolated'
  remove-instance Delete an App or IDE instance and archive its profile (alias: remove)
  selector      Apply prompt-bar account selector & multi-account patch (alias: patch-selector)
  unpatch-selector Revert prompt-bar account selector patch
  experiments   Apply Experiment Flags & UI Features patch (alias: flags) [all|app|ide]
  unpatch-experiments Revert Experiment Flags & UI Features patch
  fork          Apply Conversation Forking patch (alias: patch-fork) [all|app|ide]
  unpatch-fork  Revert Conversation Forking patch
  open-ide      Apply Open in IDE titlebar button patch (App only)
  unpatch-open-ide Revert Open in IDE titlebar button patch
  context-cost  Apply Context, Cost, No-Project & Auth Bypass patch [all|app|ide]
  unpatch-context-cost Revert Context, Cost & Defaults patch
  share         Apply standalone LAN Chat Share & Server Mode patch (alias: patch-share) [all|app|ide]
  unpatch-share Revert LAN Chat Share & Server Mode patch [all|app|ide]
  patch-window  Fix X11 BaseWindow maximize/resize bottom cutoff in App (alias: window-bounds, fix-window)
  unpatch-window Revert X11 Window Bounds patch (alias: unpatch-window-bounds)
  models        Custom models & multi-provider discovery/selection (alias: custom-models)
  patch-models  Connect custom models proxy & UI [all|app|ide] (alias: models-patch)
  unpatch-models Revert custom models patch [all|app|ide]
  patch-all     Apply all available patches in dependency order [all|app|ide]
  unpatch       Restore clean unmodified original app.asar (revert all patches)
  rtl           Apply / re-apply internal Suite RTL patch to App and IDE
  unpatch-rtl   Revert RTL typography patch from App and IDE
  clean-data    Clean or purge user data and caches [app|ide|history|all]
  uninstall     Uninstall Antigravity binaries and shortcuts [all|app|ide] [--with-data|--keep-data]
  update        Smart update components [all|app|ide|rtl|checksums|repo|services] (preserves user data & active patches)
  downgrade     Downgrade Antigravity components [all|app|ide] [version] (preserves user data & active patches)
  update-repo   Update Antigravity Suite Manager repository, recompile, and redeploy
  restart-services Restart systemd history sync and X11 icon injector daemons
  benchmark     Benchmark AI response speed, IPv6/proxy latency, and context bloat (alias: bench)
  usage         Show read-only token usage, Cache Hit Rate & USD cost report (alias: tokens)
  multi-account Manage connected Google accounts, quotas & chat bindings (aliases: accounts, multiaccount)
  trace         Live stream multi-account request routing and token swaps (alias: traffic)
  export-history Export conversation history & brains to portable tarball [out]
  import-history Import & merge conversation history from archive <file>
  export-suite  Export suite configurations (rules, skills, plugins, MCP, accounts) [out]
  import-suite  Import & merge suite configurations from archive <file>
  export-all    Export full unified migration bundle (History + Configs) [out]
  import-all    Auto-detect & import any Antigravity archive <file>
  backups       Manage safety backups (list | create [--label <name>] | restore <file>)
  clean-cache   Remove cached tarballs in /tmp/antigravity-cache
  help          Show this help message
EOF
    show_help_options
}

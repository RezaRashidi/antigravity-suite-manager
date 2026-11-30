# Workspace Rules

1. Always run `bash ~/.antigravity-suite-manager/bin/manage-antigravity.sh patch-all` directly after modifying any patch, UI, RTL, router, experiments, models, subagents, or selector code and passing tests.
2. Never trigger real browser windows or external OAuth launches during automated tests; always mock `child_process.spawn` / `webbrowser.open`.

# Workspace Rules

1. Whenever ANY patch, UI, RTL, router, experiments, custom-models proxy (`vendor/antigravity-model-proxy/`), window-bounds, auto-updater, or selector file is modified, you MUST bump the matching patch `"version"` in `bin/lib/patch/patch_versions.json` before running `patch-all` or committing so `suite_patches.json` / `updater.js` detects the update.
2. Always run `bash ~/.antigravity-suite-manager/bin/manage-antigravity.sh patch-all` directly after modifying any patch, UI, RTL, router, experiments, models, subagents, or selector code and passing tests.
3. Never trigger real browser windows or external OAuth launches during automated tests; always mock `child_process.spawn` / `webbrowser.open`.

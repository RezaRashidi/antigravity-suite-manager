# Antigravity Suite Manager — Project Rules (GEMINI.md)

1. **Mandatory Patch Version Bump (`bin/lib/patch/patch_versions.json`):**
   - Whenever ANY code, UI, router, RTL, experiments, custom-models proxy (`vendor/antigravity-model-proxy/`), window-bounds, auto-updater, or selector patch file is modified, you **MUST** bump the corresponding patch `"version"` in `bin/lib/patch/patch_versions.json` (`rtl`, `selector`, `experiments`, `models`, `window_bounds`, `auto_updater`) before running `patch-all` or committing.
   - `updater.js` and `patch_manifest.js` detect outdated local/remote installations by comparing `suite_patches.json` against `bin/lib/patch/patch_versions.json`; leaving versions unchanged breaks auto-update detection.
2. **Always Apply Patches Locally:**
   - Always run `bash ~/.antigravity-suite-manager/bin/manage-antigravity.sh patch-all` directly after modifying any patch, UI, RTL, router, experiments, models, subagents, or selector code and passing tests.
3. **Test Isolation:**
   - Never trigger real browser windows or external OAuth launches during automated tests; always mock `child_process.spawn` / `webbrowser.open`.

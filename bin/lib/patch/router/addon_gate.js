// Runtime add-on patch gate helper (selector base -> codex, gemini_key, models add-ons).
const fs = require('fs');
const path = require('path');

const MARKER_BY_ID = {
    selector: ['antigravity_selector_patch.marker', 'antigravity_ide_selector_patch.marker'],
    codex: ['antigravity_codex_patch.marker'],
    gemini_key: ['antigravity_gemini_key_patch.marker'],
    models: ['antigravity_models_patch.marker', 'modelPatch/package.json'],
};

const ROUTER_FILE_BY_ID = {
    codex: 'codex_router.js',
    gemini_key: 'gemini_byok.js',
    models: 'custom_endpoint_router.js',
};

function readParentManifest() {
    const parentDir = path.join(__dirname, '..');
    const mp = path.join(parentDir, 'suite_patches.json');
    try {
        if (fs.existsSync(mp)) {
            const parsed = JSON.parse(fs.readFileSync(mp, 'utf8'));
            if (parsed && parsed.patches && typeof parsed.patches === 'object') return parsed.patches;
        }
    } catch (_) {}
    return null;
}

function isRunningInstalledBundle() {
    const parentDir = path.join(__dirname, '..');
    return fs.existsSync(path.join(parentDir, 'suite_patches.json'))
        || MARKER_BY_ID.selector.some((m) => fs.existsSync(path.join(parentDir, m)));
}

function isAddonPatchEnabled(patchId) {
    const id = String(patchId || '').trim();
    if (!id) return false;
    const disabledEnv = String(process.env.ANTIGRAVITY_DISABLED_ADDONS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    if (disabledEnv.includes(id)) return false;

    const parentDir = path.join(__dirname, '..');
    const routerFile = ROUTER_FILE_BY_ID[id];
    const hasRouterFile = routerFile ? fs.existsSync(path.join(__dirname, routerFile)) : true;
    const hasMarker = (MARKER_BY_ID[id] || []).some((m) => fs.existsSync(path.join(parentDir, m)));

    // Inside source repo / unit tests without installed suite_patches/markers, allow module if file exists.
    if (!isRunningInstalledBundle() && process.env.ANTIGRAVITY_FORCE_ADDON_CHECK !== '1') {
        return hasRouterFile;
    }
    const manifestPatches = readParentManifest();
    if (manifestPatches) {
        if (id === 'models') {
            return Boolean(manifestPatches.models) && (hasMarker || hasRouterFile);
        }
        return Boolean(manifestPatches[id]) && hasRouterFile;
    }
    return hasMarker && hasRouterFile;
}

function getEnabledAddonsSnapshot() {
    return {
        selector: isRunningInstalledBundle() ? true : true,
        codex: isAddonPatchEnabled('codex'),
        gemini_key: isAddonPatchEnabled('gemini_key'),
        models: isAddonPatchEnabled('models'),
    };
}

module.exports = {
    isAddonPatchEnabled,
    getEnabledAddonsSnapshot,
    isRunningInstalledBundle,
};

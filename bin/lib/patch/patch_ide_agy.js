'use strict';

/**
 * Patcher for Antigravity IDE v2.10+ (`resources/app/extensions/agy`).
 * Hooks `buildServerEnvironment` and `spawnAndWaitForPort` in `vscode/extension.js`
 * so the Go hub binary (`~/.gemini/bin/agy`) receives `CLOUD_CODE_URL` and
 * `AICODE_ENDPOINT_URL` pointing to the local multi-account router (`127.0.0.1:41999`).
 */

const fs = require('fs');
const path = require('path');

const BUILD_ENV_START = '/* AGY_IDE_ROUTER_BUILD_ENV_START */';
const BUILD_ENV_END = '/* AGY_IDE_ROUTER_BUILD_ENV_END */';
const SPAWN_ENV_START = '/* AGY_IDE_ROUTER_SPAWN_ENV_START */';
const SPAWN_ENV_END = '/* AGY_IDE_ROUTER_SPAWN_ENV_END */';

const BUILD_ENV_BLOCK_RE = /\/\* AGY_IDE_ROUTER_BUILD_ENV_START \*\/[\s\S]*?\/\* AGY_IDE_ROUTER_BUILD_ENV_END \*\//g;
const SPAWN_ENV_BLOCK_RE = /\/\* AGY_IDE_ROUTER_SPAWN_ENV_START \*\/[\s\S]*?\/\* AGY_IDE_ROUTER_SPAWN_ENV_END \*\//g;

const BUILD_ENV_ANCHOR_RE = /return\s+([a-zA-Z_$][\w$]*)\}([a-zA-Z_$][\w$]*\.buildServerEnvironment=[a-zA-Z_$][\w$]*;)/;
const SPAWN_ENV_ANCHOR_RE = /(async spawnAndWaitForPort\(([a-zA-Z_$][\w$]*)\)\{)/;

/**
 * Resolves the `extensions/agy/vscode` directory inside an IDE install root.
 */
function resolveAgyVscodeDir(ideDir) {
    if (!ideDir || typeof ideDir !== 'string') return null;
    const std = path.join(ideDir, 'resources', 'app', 'extensions', 'agy', 'vscode');
    if (fs.existsSync(path.join(std, 'extension.js'))) return std;
    const direct = path.join(ideDir, 'extensions', 'agy', 'vscode');
    if (fs.existsSync(path.join(direct, 'extension.js'))) return direct;
    return null;
}

/**
 * Removes injected router hooks from `extensions/agy/vscode/extension.js` source.
 */
function stripAgyRouterHooks(source) {
    if (typeof source !== 'string') return source;
    return source
        .replace(BUILD_ENV_BLOCK_RE, '')
        .replace(SPAWN_ENV_BLOCK_RE, '');
}

/**
 * Patches `extensions/agy/vscode/extension.js` and installs `agy_router_env.cjs`.
 */
function patchIdeAgyExtension(ideDir) {
    const vscodeDir = resolveAgyVscodeDir(ideDir);
    if (!vscodeDir) return { patched: false, reason: 'missing_agy_extension' };

    const envHelperSrc = path.join(__dirname, 'agy_router_env.js');
    const envHelperDst = path.join(vscodeDir, 'agy_router_env.cjs');
    if (!fs.existsSync(envHelperSrc)) {
        throw new Error(`Missing agy_router_env.js at ${envHelperSrc}`);
    }
    fs.copyFileSync(envHelperSrc, envHelperDst);

    const extJsPath = path.join(vscodeDir, 'extension.js');
    const orig = fs.readFileSync(extJsPath, 'utf8');
    let code = stripAgyRouterHooks(orig);

    let buildHooked = false;
    if (BUILD_ENV_ANCHOR_RE.test(code)) {
        code = code.replace(BUILD_ENV_ANCHOR_RE, (_, envVar, tail) => {
            buildHooked = true;
            const snippet = `${BUILD_ENV_START}try{${envVar}=require("./agy_router_env.cjs").applySync(${envVar})}catch(_){}${BUILD_ENV_END}`;
            return `${snippet}return ${envVar}}${tail}`;
        });
    }

    let spawnHooked = false;
    if (SPAWN_ENV_ANCHOR_RE.test(code)) {
        code = code.replace(SPAWN_ENV_ANCHOR_RE, (_, sig, argName) => {
            spawnHooked = true;
            const snippet = `${SPAWN_ENV_START}try{if(${argName}&&${argName}.serverEnv)${argName}.serverEnv=await require("./agy_router_env.cjs").prepareServerEnv(${argName}.serverEnv,{extensionDir:__dirname})}catch(_){}${SPAWN_ENV_END}`;
            return `${sig}${snippet}`;
        });
    }

    if (!buildHooked && !spawnHooked) {
        return { patched: false, reason: 'anchors_not_found' };
    }

    if (code !== orig) {
        fs.writeFileSync(extJsPath, code, 'utf8');
    }

    return { patched: true, buildHooked, spawnHooked, extJsPath, envHelperDst };
}

/**
 * Reverts `extensions/agy/vscode/extension.js` hooks and removes `agy_router_env.cjs`.
 */
function unpatchIdeAgyExtension(ideDir) {
    const vscodeDir = resolveAgyVscodeDir(ideDir);
    if (!vscodeDir) return { unpatched: false, reason: 'missing_agy_extension' };

    const extJsPath = path.join(vscodeDir, 'extension.js');
    if (fs.existsSync(extJsPath)) {
        const orig = fs.readFileSync(extJsPath, 'utf8');
        const cleaned = stripAgyRouterHooks(orig);
        if (cleaned !== orig) {
            fs.writeFileSync(extJsPath, cleaned, 'utf8');
        }
    }

    const envHelperDst = path.join(vscodeDir, 'agy_router_env.cjs');
    if (fs.existsSync(envHelperDst)) {
        fs.unlinkSync(envHelperDst);
    }

    return { unpatched: true, extJsPath };
}

module.exports = {
    BUILD_ENV_START,
    BUILD_ENV_END,
    SPAWN_ENV_START,
    SPAWN_ENV_END,
    resolveAgyVscodeDir,
    stripAgyRouterHooks,
    patchIdeAgyExtension,
    unpatchIdeAgyExtension,
};

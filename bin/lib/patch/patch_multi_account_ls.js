// Multi-Account Patcher: Language Server Endpoint Patch
const fs = require('fs');
const path = require('path');

const ROUTER_BOOT_SNIPPET =
    "try { globalThis.__agyRouterStartPromise = new Promise((r) => { try { const s = require('./multi_account_router.js').startMultiAccountRouter(); if (!s || s.listening || typeof s.once !== 'function') return r(); s.once('listening', r); s.once('error', r); const t = setTimeout(r, 1500); if (t && typeof t.unref === 'function') t.unref(); } catch (_) { r(); } }); } catch (_) {}\n";
const ROUTER_WAIT_START = '/* AGY_ROUTER_WAIT_START */';
const ROUTER_WAIT_END = '/* AGY_ROUTER_WAIT_END */';
const ENDPOINT_EXPR = "(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT || 'http://127.0.0.1:41999')";

function patchLanguageServer(distDir) {
    const defaultsPath = path.join(distDir, 'lsDefaults.js');
    if (fs.existsSync(defaultsPath)) {
        let defCode = fs.readFileSync(defaultsPath, 'utf8');
        defCode = defCode.replace(
            /(exports\.LS_CLOUD_CODE_ENDPOINT\s*=\s*)['"]https:\/\/(?:daily-)?cloudcode-pa\.googleapis\.com['"]/g,
            `$1${ENDPOINT_EXPR}`
        );
        fs.writeFileSync(defaultsPath, defCode, 'utf8');
    }

    const lsPath = path.join(distDir, 'languageServer.js');
    if (!fs.existsSync(lsPath)) return;
    let code = fs.readFileSync(lsPath, 'utf8');
    code = code.replace("try { require('./multi_account_router.js').startMultiAccountRouter(); } catch (_) {}\n", '');
    if (!code.includes('__agyRouterStartPromise')) {
        code = ROUTER_BOOT_SNIPPET + code;
    }
    if (!code.includes(ROUTER_WAIT_START)) {
        const fnAnchor = /(async function startLanguageServer\s*\([^)]*\)\s*\{)/;
        if (fnAnchor.test(code)) {
            code = code.replace(
                fnAnchor,
                `$1\n    ${ROUTER_WAIT_START}\n    try { if (globalThis.__agyRouterStartPromise) await globalThis.__agyRouterStartPromise; } catch (_) {}\n    ${ROUTER_WAIT_END}`
            );
        }
    }
    code = code.replace(
        /['"]--cloud_code_endpoint['"]\s*,\s*['"]https:\/\/(?:daily-)?cloudcode-pa\.googleapis\.com['"]/g,
        `'--cloud_code_endpoint',\n            ${ENDPOINT_EXPR}`
    );
    if (!code.includes('/* AGY_AICODE_ENDPOINT_START */')) {
        code = code.replace(
            /(env\['ANTIGRAVITY_SERVER_CSRF_TOKEN'\]\s*=\s*csrf;)/,
            `$1\n        /* AGY_AICODE_ENDPOINT_START */\n        if (!env['AICODE_ENDPOINT_URL']) env['AICODE_ENDPOINT_URL'] = ${ENDPOINT_EXPR};\n        /* AGY_AICODE_ENDPOINT_END */`
        );
    }
    fs.writeFileSync(lsPath, code, 'utf8');
}

function unpatchLanguageServer(distDir) {
    const defaultsPath = path.join(distDir, 'lsDefaults.js');
    if (fs.existsSync(defaultsPath)) {
        let defCode = fs.readFileSync(defaultsPath, 'utf8');
        defCode = defCode.replace(
            /(exports\.LS_CLOUD_CODE_ENDPOINT\s*=\s*)\(process\.env\.ANTIGRAVITY_CLOUD_CODE_ENDPOINT\s*\|\|\s*['"]http:\/\/127\.0\.0\.1:41999['"]\)/g,
            "$1'https://daily-cloudcode-pa.googleapis.com'"
        );
        fs.writeFileSync(defaultsPath, defCode, 'utf8');
    }

    const lsPath = path.join(distDir, 'languageServer.js');
    if (!fs.existsSync(lsPath)) return;
    let code = fs.readFileSync(lsPath, 'utf8');
    code = code.replace(ROUTER_BOOT_SNIPPET, '');
    code = code.replace("try { require('./multi_account_router.js').startMultiAccountRouter(); } catch (_) {}\n", '');
    code = code.replace(/[ \t]*\/\* AGY_ROUTER_WAIT_START \*\/[\s\S]*?\/\* AGY_ROUTER_WAIT_END \*\/\r?\n?/g, '');
    code = code.replace(/[ \t]*\/\* AGY_AICODE_ENDPOINT_START \*\/[\s\S]*?\/\* AGY_AICODE_ENDPOINT_END \*\/\r?\n?/g, '');
    code = code.replace(
        /\(process\.env\.ANTIGRAVITY_CLOUD_CODE_ENDPOINT\s*\|\|\s*['"]http:\/\/127\.0\.0\.1:41999['"]\)/g,
        "'https://daily-cloudcode-pa.googleapis.com'"
    );
    fs.writeFileSync(lsPath, code, 'utf8');
}

module.exports = { patchLanguageServer, unpatchLanguageServer };

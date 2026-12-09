// Multi-Account Patcher: Language Server Endpoint Patch
const fs = require('fs');
const path = require('path');

const ROUTER_BOOT_START = '/* AGY_ROUTER_BOOT_START */';
const ROUTER_BOOT_END = '/* AGY_ROUTER_BOOT_END */';
const ROUTER_BOOT_SNIPPET =
    `${ROUTER_BOOT_START} try { globalThis.__agyRouterStartPromise = new Promise((r) => { try { const mod = require('./multi_account_router.js'); try { mod.ensureHealthyPrimaryTokenFile?.(); } catch (_) {} const rp = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999; let s = mod.startMultiAccountRouter(rp); const finish = () => r(); if (!s || s.listening || typeof s.once !== 'function') finish(); else { s.once('listening', finish); s.once('error', finish); const t = setTimeout(finish, 1500); if (t && typeof t.unref === 'function') t.unref(); } if (!globalThis.__agyRouterTakeoverTimer) { globalThis.__agyRouterTakeoverTimer = setInterval(() => { try { if (s && s.listening) return; const sock = require('net').createConnection({ host: '127.0.0.1', port: rp }); sock.setTimeout(150); sock.once('connect', () => { try { sock.destroy(); } catch (_) {} }); const retry = () => { try { sock.destroy(); } catch (_) {} try { s = mod.startMultiAccountRouter(rp); } catch (_) {} }; sock.once('timeout', retry); sock.once('error', retry); } catch (_) {} }, 5000); if (globalThis.__agyRouterTakeoverTimer.unref) globalThis.__agyRouterTakeoverTimer.unref(); } } catch (_) { r(); } }); } catch (_) {} ${ROUTER_BOOT_END}\n`;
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
    code = code.replace(/\/\* AGY_ROUTER_BOOT_START \*\/[\s\S]*?\/\* AGY_ROUTER_BOOT_END \*\/\r?\n?/g, '');
    code = code.replace(/^try \{ globalThis\.__agyRouterStartPromise = new Promise\([^\r\n]*\}\);\s*\} catch \(_\) \{\}\r?\n/gm, '');
    if (!code.includes(ROUTER_BOOT_START)) {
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
    code = code.replace(/\/\* AGY_ROUTER_BOOT_START \*\/[\s\S]*?\/\* AGY_ROUTER_BOOT_END \*\/\r?\n?/g, '');
    code = code.replace(/^try \{ globalThis\.__agyRouterStartPromise = new Promise\([^\r\n]*\}\);\s*\} catch \(_\) \{\}\r?\n/gm, '');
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

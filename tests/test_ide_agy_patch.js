'use strict';

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
    parseRouterPort,
    resolveRouterTarget,
    ensureLoopbackNoProxy,
    normalizeGoProxyScheme,
    readConfiguredProxyUrl,
    injectGoProxyIfConfigured,
    applyRouterEnv,
    applySync,
    ensureRouterListening,
    prepareServerEnv,
} = require('../bin/lib/patch/agy_router_env.js');

const {
    BUILD_ENV_START,
    SPAWN_ENV_START,
    patchIdeAgyExtension,
    unpatchIdeAgyExtension,
} = require('../bin/lib/patch/patch_ide_agy.js');

const {
    patchIdeMultiAccount,
    unpatchIdeMultiAccount,
} = require('../bin/lib/patch/patch_multi_account_ide.js');

async function runTests() {
    // 1. Port validation & router target resolution
    assert.strictEqual(parseRouterPort('41999'), 41999);
    assert.strictEqual(parseRouterPort('51234'), 51234);
    assert.strictEqual(parseRouterPort('0'), 41999);
    assert.strictEqual(parseRouterPort('70000'), 41999);
    assert.strictEqual(parseRouterPort('bad'), 41999);

    const defTarget = resolveRouterTarget({}, {});
    assert.deepStrictEqual(defTarget, {
        endpoint: 'http://127.0.0.1:41999',
        host: '127.0.0.1',
        port: 41999,
        isLoopback: true,
    });

    const customTarget = resolveRouterTarget(
        { ANTIGRAVITY_CLOUD_CODE_ENDPOINT: 'http://localhost:42111/' },
        {}
    );
    assert.strictEqual(customTarget.endpoint, 'http://localhost:42111');
    assert.strictEqual(customTarget.host, 'localhost');
    assert.strictEqual(customTarget.port, 42111);
    assert.strictEqual(customTarget.isLoopback, true);

    // 2. NO_PROXY & Go socks5 scheme normalization
    const npEnv = { NO_PROXY: 'example.com' };
    ensureLoopbackNoProxy(npEnv);
    assert.ok(npEnv.NO_PROXY.includes('127.0.0.1'));
    assert.ok(npEnv.NO_PROXY.includes('localhost'));
    assert.ok(npEnv.NO_PROXY.includes('::1'));

    const starEnv = { NO_PROXY: '*', no_proxy: '*' };
    ensureLoopbackNoProxy(starEnv);
    assert.strictEqual(starEnv.NO_PROXY, '*');

    assert.strictEqual(normalizeGoProxyScheme('socks5h://127.0.0.1:2080'), 'socks5://127.0.0.1:2080');
    assert.strictEqual(normalizeGoProxyScheme('SOCKS5H://127.0.0.1:2080'), 'socks5://127.0.0.1:2080');
    assert.strictEqual(normalizeGoProxyScheme('http://127.0.0.1:2080'), 'http://127.0.0.1:2080');

    // 3. Configured proxy.json handling & socks5h normalization
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-router-env-'));
    try {
        const proxyPath = path.join(tmpRoot, 'proxy.json');
        fs.writeFileSync(proxyPath, JSON.stringify({ enabled: true, mode: 'socks5', url: 'socks5h://127.0.0.1:2080' }));
        assert.strictEqual(readConfiguredProxyUrl({ ANTIGRAVITY_PROXY_FILE: proxyPath }), 'socks5://127.0.0.1:2080');

        const pEnv = { ANTIGRAVITY_PROXY_FILE: proxyPath };
        injectGoProxyIfConfigured(pEnv);
        assert.strictEqual(pEnv.HTTP_PROXY, 'socks5://127.0.0.1:2080');
        assert.strictEqual(pEnv.HTTPS_PROXY, 'socks5://127.0.0.1:2080');

        const existingEnv = { ANTIGRAVITY_PROXY_FILE: proxyPath, HTTPS_PROXY: 'socks5h://127.0.0.1:10808' };
        injectGoProxyIfConfigured(existingEnv);
        assert.strictEqual(existingEnv.HTTPS_PROXY, 'socks5://127.0.0.1:10808');

        fs.writeFileSync(proxyPath, JSON.stringify({ enabled: false, url: 'http://127.0.0.1:2080' }));
        assert.strictEqual(readConfiguredProxyUrl({ ANTIGRAVITY_PROXY_FILE: proxyPath }), null);

        // 4. applyRouterEnv & applySync respect custom non-Google overrides & router liveness
        const applied = applyRouterEnv(
            { CLOUD_CODE_URL: 'https://daily-cloudcode-pa.googleapis.com' },
            defTarget
        );
        assert.strictEqual(applied.CLOUD_CODE_URL, 'http://127.0.0.1:41999');
        assert.strictEqual(applied.AICODE_ENDPOINT_URL, 'http://127.0.0.1:41999');
        assert.strictEqual(applied.ANTIGRAVITY_ROUTER_PORT, '41999');
        assert.strictEqual(applied.ANTIGRAVITY_ROUTER_ALIVE, '1');

        const customUrlKept = applyRouterEnv(
            { CLOUD_CODE_URL: 'http://127.0.0.1:59999', AICODE_ENDPOINT_URL: 'http://127.0.0.1:59998' },
            defTarget
        );
        assert.strictEqual(customUrlKept.CLOUD_CODE_URL, 'http://127.0.0.1:59999');
        assert.strictEqual(customUrlKept.AICODE_ENDPOINT_URL, 'http://127.0.0.1:59998');

        const syncDead = applySync({}, { baseProcessEnv: {} });
        assert.strictEqual(syncDead.CLOUD_CODE_URL, undefined);

        const syncAlive = applySync({}, { baseProcessEnv: { ANTIGRAVITY_ROUTER_ALIVE: '1', ANTIGRAVITY_ROUTER_PORT: '41999' } });
        assert.strictEqual(syncAlive.CLOUD_CODE_URL, 'http://127.0.0.1:41999');
        assert.strictEqual(syncAlive.AICODE_ENDPOINT_URL, 'http://127.0.0.1:41999');

        // 5. prepareServerEnv against real listening loopback socket (no child spawn)
        const srv = net.createServer((sock) => sock.destroy());
        await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
        const livePort = srv.address().port;
        try {
            let spawnCount = 0;
            const prepared = await prepareServerEnv(
                { ANTIGRAVITY_ROUTER_PORT: String(livePort) },
                {
                    baseProcessEnv: {},
                    skipProcessEnv: true,
                    spawnFn: () => { spawnCount += 1; return { unref() {} }; },
                }
            );
            assert.strictEqual(spawnCount, 0);
            assert.strictEqual(prepared.CLOUD_CODE_URL, `http://127.0.0.1:${livePort}`);
            assert.strictEqual(prepared.AICODE_ENDPOINT_URL, `http://127.0.0.1:${livePort}`);
            assert.strictEqual(prepared.ANTIGRAVITY_ROUTER_PORT, String(livePort));
        } finally {
            srv.closeAllConnections?.();
            await new Promise((resolve) => srv.close(resolve));
        }

        // 6. prepareServerEnv fallback spawn (mocked spawnFn + probeFn, verifies ELECTRON_RUN_AS_NODE=1 & ../../../out path)
        const mockIdeOut = path.join(tmpRoot, 'mock-ide', 'resources', 'app', 'out');
        const mockExtVscode = path.join(tmpRoot, 'mock-ide', 'resources', 'app', 'extensions', 'agy', 'vscode');
        fs.mkdirSync(mockIdeOut, { recursive: true });
        fs.mkdirSync(mockExtVscode, { recursive: true });
        fs.writeFileSync(path.join(mockIdeOut, 'multi_account_router.cjs'), 'module.exports = { startMultiAccountRouter(){} };\n');

        let probes = 0;
        let spawnArgs = null;
        const spawnedEnv = await prepareServerEnv(
            { ANTIGRAVITY_ROUTER_PORT: '42999' },
            {
                baseProcessEnv: {},
                skipProcessEnv: true,
                extensionDir: mockExtVscode,
                nodePath: '/usr/bin/node',
                waitMs: 400,
                probeFn: async () => {
                    probes += 1;
                    return probes >= 2;
                },
                spawnFn: (cmd, args, opts) => {
                    spawnArgs = { cmd, args, opts };
                    return { unref() {} };
                },
            }
        );
        assert.ok(spawnArgs, 'Fallback router spawn must trigger when port is closed');
        assert.strictEqual(spawnArgs.opts.env.ELECTRON_RUN_AS_NODE, '1');
        assert.ok(spawnArgs.args.includes(path.join(mockIdeOut, 'multi_account_router.cjs')));
        assert.strictEqual(spawnedEnv.CLOUD_CODE_URL, 'http://127.0.0.1:42999');
        assert.strictEqual(spawnedEnv.AICODE_ENDPOINT_URL, 'http://127.0.0.1:42999');

        // 7. When port remains unreachable, do not inject broken local CLOUD_CODE_URL
        const failedEnv = await prepareServerEnv(
            { ANTIGRAVITY_ROUTER_PORT: '42999' },
            {
                baseProcessEnv: {},
                skipProcessEnv: true,
                extensionDir: mockExtVscode,
                waitMs: 80,
                probeFn: async () => false,
                spawnFn: () => ({ unref() {} }),
            }
        );
        assert.strictEqual(failedEnv.CLOUD_CODE_URL, undefined);

        // 8. Full patchIdeMultiAccount / unpatchIdeMultiAccount lifecycle with IDE v2.10 extensions/agy
        const ideDir = path.join(tmpRoot, 'ide-210');
        const outDir = path.join(ideDir, 'resources', 'app', 'out');
        const wbDir = path.join(outDir, 'vs', 'workbench');
        const agyVscodeDir = path.join(ideDir, 'resources', 'app', 'extensions', 'agy', 'vscode');
        fs.mkdirSync(wbDir, { recursive: true });
        fs.mkdirSync(agyVscodeDir, { recursive: true });

        const origMain = 'console.log("ide-main");\n';
        const origExt =
            'var Le={};function rf(a){var b="linux",c={...(a&&a.baseEnv?a.baseEnv:process.env),AGY_ENABLE_HUB:"1"};' +
            'c.NODE_USE_SYSTEM_CA||b!=="darwin"&&b!=="win32"||(c.NODE_USE_SYSTEM_CA="1");\nreturn c}Le.buildServerEnvironment=rf;\n' +
            'class Hub{async spawnAndWaitForPort(a){return a.serverEnv;}}\nmodule.exports={rf,Hub,Le};\n';
        fs.writeFileSync(path.join(outDir, 'main.js'), origMain);
        fs.writeFileSync(path.join(agyVscodeDir, 'extension.js'), origExt);

        patchIdeMultiAccount(ideDir);

        const patchedExt = fs.readFileSync(path.join(agyVscodeDir, 'extension.js'), 'utf8');
        assert.ok(patchedExt.includes(BUILD_ENV_START));
        assert.ok(patchedExt.includes(SPAWN_ENV_START));
        assert.ok(fs.existsSync(path.join(agyVscodeDir, 'agy_router_env.cjs')));

        // Idempotent second pass should keep single hook instance
        patchIdeMultiAccount(ideDir);
        const repatchedExt = fs.readFileSync(path.join(agyVscodeDir, 'extension.js'), 'utf8');
        assert.strictEqual(repatchedExt.split(BUILD_ENV_START).length - 1, 1);
        assert.strictEqual(repatchedExt.split(SPAWN_ENV_START).length - 1, 1);

        // Execute patched extension module against mocked live router port
        const liveRouter = net.createServer((sock) => sock.destroy());
        await new Promise((resolve) => liveRouter.listen(0, '127.0.0.1', resolve));
        const rPort = liveRouter.address().port;
        const prevCC = process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT;
        const prevAI = process.env.ANTIGRAVITY_AICODE_ENDPOINT;
        delete process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT;
        delete process.env.ANTIGRAVITY_AICODE_ENDPOINT;
        try {
            const loaded = require(path.join(agyVscodeDir, 'extension.js'));
            const syncOut = loaded.rf({ baseEnv: { ANTIGRAVITY_ROUTER_ALIVE: '1', ANTIGRAVITY_ROUTER_PORT: String(rPort) } });
            assert.strictEqual(syncOut.CLOUD_CODE_URL, `http://127.0.0.1:${rPort}`);
            assert.strictEqual(syncOut.AICODE_ENDPOINT_URL, `http://127.0.0.1:${rPort}`);

            const hub = new loaded.Hub();
            const spawnOut = await hub.spawnAndWaitForPort({ serverEnv: { ANTIGRAVITY_ROUTER_PORT: String(rPort) } });
            assert.strictEqual(spawnOut.CLOUD_CODE_URL, `http://127.0.0.1:${rPort}`);
            assert.strictEqual(spawnOut.AICODE_ENDPOINT_URL, `http://127.0.0.1:${rPort}`);
        } finally {
            if (prevCC !== undefined) process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT = prevCC;
            if (prevAI !== undefined) process.env.ANTIGRAVITY_AICODE_ENDPOINT = prevAI;
            liveRouter.closeAllConnections?.();
            await new Promise((resolve) => liveRouter.close(resolve));
        }

        // Unpatch restores exact extension.js and cleans agy_router_env.cjs
        unpatchIdeMultiAccount(ideDir);
        const restoredExt = fs.readFileSync(path.join(agyVscodeDir, 'extension.js'), 'utf8');
        assert.strictEqual(restoredExt, origExt);
        assert.ok(!fs.existsSync(path.join(agyVscodeDir, 'agy_router_env.cjs')));

        // Graceful no-op when extensions/agy does not exist
        const legacyRes = patchIdeAgyExtension(path.join(tmpRoot, 'nonexistent-ide'));
        assert.strictEqual(legacyRes.patched, false);
        assert.strictEqual(unpatchIdeAgyExtension(path.join(tmpRoot, 'nonexistent-ide')).unpatched, false);

        // 9. IDE launcher generation includes suite accounts & router env vars
        const launcherOut = path.join(tmpRoot, 'bin');
        const appsOut = path.join(tmpRoot, 'apps');
        const iconsOut = path.join(tmpRoot, 'icons');
        fs.mkdirSync(launcherOut, { recursive: true });
        fs.mkdirSync(appsOut, { recursive: true });
        fs.mkdirSync(iconsOut, { recursive: true });
        const repoRoot = path.resolve(__dirname, '..');
        execFileSync('bash', [
            '-c',
            `source "${repoRoot}/bin/lib/sh/env.sh"; source "${repoRoot}/bin/lib/sh/ide_launcher.sh"; ` +
            `REAL_HOME="${tmpRoot}"; LOCAL_BIN="${launcherOut}"; LOCAL_APPS="${appsOut}"; LOCAL_ICONS="${iconsOut}"; ` +
            `IDE_INSTALL_DIR="${ideDir}"; emit_launcher_ozone_detect() { echo 'OZONE_FLAG="--ozone-platform=x11 "'; }; ` +
            `update-desktop-database() { :; }; xdg-mime() { :; }; write_ide_launcher_and_desktop ""`
        ]);
        const ideLauncherText = fs.readFileSync(path.join(launcherOut, 'antigravity-ide'), 'utf8');
        assert.ok(ideLauncherText.includes('export ANTIGRAVITY_ROUTER_PORT="${ANTIGRAVITY_ROUTER_PORT:-41999}"'));
        assert.ok(ideLauncherText.includes('export ANTIGRAVITY_ACCOUNTS_DIR='));
        assert.ok(ideLauncherText.includes('export ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS="0"'));
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    console.log('ALL_IDE_AGY_ROUTER_ENV_TESTS_PASSED');
}

test('IDE and Antigravity launcher patches inject router and egress proxy environment', async () => {
    await runTests();
});

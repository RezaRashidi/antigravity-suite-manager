'use strict';

process.env.ANTIGRAVITY_SHARE_PERSIST = '0';
process.env.ANTIGRAVITY_TEST = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const _isolatedTestHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-share-gw-test-'));
process.env.REAL_HOME = _isolatedTestHome;
process.env.ANTIGRAVITY_ACCOUNTS_DIR = path.join(_isolatedTestHome, 'accounts');
fs.mkdirSync(process.env.ANTIGRAVITY_ACCOUNTS_DIR, { recursive: true });
test.after(() => {
    try { fs.rmSync(_isolatedTestHome, { recursive: true, force: true }); } catch (_) {}
});

const shareGw = require('../bin/lib/patch/router/share_gateway.js');
const wsProxy = require('../bin/lib/patch/router/ws_proxy.js');

function reqHttp(port, method, reqPath, headers = {}, body = null, extra = {}) {
    return new Promise((resolve, reject) => {
        const opts = { hostname: '127.0.0.1', port, path: reqPath, method, agent: false, headers: { ...headers }, ...extra };
        const buf = body === null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
        if (buf) opts.headers['Content-Length'] = buf.length;
        const req = http.request(opts, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            }));
        });
        req.on('error', reject);
        if (buf) req.write(buf);
        req.end();
    });
}

test('LAN Share Gateway enforces single-chat isolation, guest permissions, account override, and instant revoke', async () => {
    shareGw.clearAllSharesForTest();
    const REAL_LS_CSRF = 'super-secret-ls-csrf-token-never-expose';
    const ALLOWED_CID = '11111111-2222-3333-4444-555555555555';
    const OTHER_CID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    let lastUpstreamCsrf = '';

    // Mock Antigravity Language Server
    const mockLs = http.createServer((req, res) => {
        lastUpstreamCsrf = req.headers['x-codeium-csrf-token'] || '';
        if (req.url === '/auth/mint' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ bootstrapToken: 'boot-single-use-123' }));
            return;
        }
        if (req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><title>Jetski Web</title><link rel="icon" type="image/svg+xml" href="data:image/svg+xml,<svg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 100 100\'><text y=\'.9em\' font-size=\'90\'>🎁</text></svg>" /></head><body><div id="root"></div></body></html>');
            return;
        }
        if (req.url.startsWith('/c/') || req.url.startsWith('/chat/')) {
            // Simulate real language_server returning 404 on SPA subpaths unless gateway rewrites to /
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not Found');
            return;
        }
        if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                trajectorySummaries: {
                    [ALLOWED_CID]: { title: 'Shared Chat' },
                    [OTHER_CID]: { title: 'Private Secret Chat' },
                },
            }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const lsPort = mockLs.address().port;

    const gw = shareGw.ensureShareGatewayRunning(0, {
        allowNewInstance: true,
        host: '127.0.0.1',
        upstreamProtocol: 'http:',
        lsAuthOverride: { port: lsPort, csrfToken: REAL_LS_CSRF },
    });
    await new Promise((r) => gw.server.once('listening', r));
    const gwPort = gw.server.address().port;

    try {
        // 1. Create share with Read-Only, Files OFF, Commands OFF, Account override = user2@example.com
        const created = shareGw.createShare({
            cascadeId: ALLOWED_CID,
            title: 'Sprint Review',
            mode: 'readonly',
            allowFiles: false,
            allowFileWrite: false,
            allowCommands: false,
            accountEmail: 'user2@example.com',
            ttlMinutes: 60,
        }, { skipServerStart: true });
        assert.equal(created.ok, true);
        const token = created.share.token;
        assert.equal(shareGw.getShareAccountOverride(ALLOWED_CID), 'user2@example.com');

        // 2. Unauthenticated request -> 401
        const unauth = await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}`);
        assert.equal(unauth.status, 401);

        // 3. Entry link /s/<token> -> 302 with HttpOnly cookie to /c/<cascadeId>
        const entry = await reqHttp(gwPort, 'GET', `/s/${token}`);
        assert.equal(entry.status, 302);
        assert.equal(entry.headers.location, `/c/${ALLOWED_CID}`);
        const setCookie = String(entry.headers['set-cookie'] || '');
        assert.ok(setCookie.includes('HttpOnly'), 'Share cookie must be HttpOnly');
        const cookieHdr = setCookie.split(';')[0];

        // 4. HTML load on /c/<cascadeId> rewrites upstream to / (200, never 404), injects guest overlay + RTL, never leaks real LS CSRF
        const htmlRes = await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}`, { Cookie: cookieHdr });
        assert.equal(htmlRes.status, 200);
        assert.ok(htmlRes.body.includes('agy-guest-share-style'));
        assert.ok(htmlRes.body.includes('[data-testid="sidebar-split"] > :first-child'), 'Must hide Antigravity sidebar-split first pane');
        assert.ok(htmlRes.body.includes('[data-testid="sidebar-popover-backdrop"]'), 'Must hide responsive modal sidebar drawer');
        assert.ok(htmlRes.body.includes('[data-testid="conversation-list-sidebar"]'), 'Must hide conversation-list-sidebar');
        assert.ok(!htmlRes.body.includes('[class*="sidebar"]'), 'Must not use greedy [class*="sidebar"] selector that hides Tailwind bg-sidebar elements');
        assert.ok(!htmlRes.body.includes("localStorage.setItem('agy_session_csrf_token'"), 'Must not clobber localStorage CSRF token of other tabs');
        assert.ok(!htmlRes.body.includes('🎁'), 'Must strip Jetbox gift emoji favicon from browser tab');
        assert.ok(!htmlRes.body.includes('<title>Jetski Web</title>'), 'Must replace Jetski Web page title');
        assert.ok(htmlRes.body.includes('<title>Sprint Review - Antigravity</title>'), 'Must show real share chat title in tab title');
        assert.ok(htmlRes.body.includes('/_suite/rtl.js'));
        assert.ok(!htmlRes.body.includes('/_suite/multi_account.js'), 'Guest must not receive multi-account UI');
        assert.ok(htmlRes.body.includes('guest-proxy-session'));
        assert.ok(!htmlRes.body.includes(REAL_LS_CSRF), 'Real LS CSRF token must never leak to guest');

        // Guest gets RTL asset (200) but is blocked from multi-account & experiments bundles (403)
        assert.equal((await reqHttp(gwPort, 'GET', '/_suite/rtl.js', { Cookie: cookieHdr })).status, 200);
        assert.equal((await reqHttp(gwPort, 'GET', '/_suite/multi_account.js', { Cookie: cookieHdr })).status, 403);
        assert.equal((await reqHttp(gwPort, 'GET', '/_suite/experiments.js', { Cookie: cookieHdr })).status, 403);

        // 5. Navigating to another chat or forbidden route -> 403
        assert.equal((await reqHttp(gwPort, 'GET', `/c/${OTHER_CID}`, { Cookie: cookieHdr })).status, 403);
        assert.equal((await reqHttp(gwPort, 'GET', `/chat/${OTHER_CID}`, { Cookie: cookieHdr })).status, 403);
        assert.equal((await reqHttp(gwPort, 'GET', '/customizations', { Cookie: cookieHdr })).status, 403);
        assert.equal((await reqHttp(gwPort, 'GET', '/api/multi-account/state', { Cookie: cookieHdr })).status, 403);

        // 6. GetAllCascadeTrajectories filters out OTHER_CID completely
        const listRes = await reqHttp(
            gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories',
            { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{}'
        );
        assert.equal(listRes.status, 200);
        assert.equal(lastUpstreamCsrf, REAL_LS_CSRF, 'Gateway must inject real LS CSRF token server-side');
        const parsedList = JSON.parse(listRes.body);
        assert.ok(parsedList.trajectorySummaries[ALLOWED_CID]);
        assert.equal(parsedList.trajectorySummaries[OTHER_CID], undefined);

        // 7. Allowed chat trajectory & boot RPCs succeed (including subscriberId UUID alongside allowedId), other chat UUID blocked
        assert.equal((await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/HasAuthToken', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{}')).status, 200);
        const streamWithSubId = await reqHttp(
            gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates',
            { Cookie: cookieHdr, 'Content-Type': 'application/json' },
            JSON.stringify({ conversationId: ALLOWED_CID, subscriberId: '99999999-8888-7777-6666-555555555555' })
        );
        assert.equal(streamWithSubId.status, 200);

        const okTraj = await reqHttp(
            gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
            { Cookie: cookieHdr, 'Content-Type': 'application/json' }, JSON.stringify({ cascadeId: ALLOWED_CID })
        );
        assert.equal(okTraj.status, 200);

        const protoOther = Buffer.concat([Buffer.from([0x0a, 0x24]), Buffer.from(OTHER_CID, 'utf8')]);
        const badTraj = await reqHttp(
            gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
            { Cookie: cookieHdr, 'Content-Type': 'application/proto' }, protoOther
        );
        assert.equal(badTraj.status, 403);

        // 8. Always-blocked RPCs -> 403
        for (const m of ['StartCascade', 'DeleteCascadeTrajectory', 'ForkConversation', 'GetHubOAuthAccessTokenHeadless', 'AuthLogout']) {
            const r = await reqHttp(gwPort, 'POST', `/exa.language_server_pb.LanguageServerService/${m}`, { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{}');
            assert.equal(r.status, 403, `${m} must always be blocked`);
        }

        // 9. Read-only blocks SendUserCascadeMessage; allowFiles=false blocks ReadFile; allowCommands=false blocks RunCommand
        const sendRo = await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, JSON.stringify({ cascadeId: ALLOWED_CID, text: 'hi' }));
        assert.equal(sendRo.status, 403);
        const readNoFile = await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/ReadFile', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{"path":"/etc/hosts"}');
        assert.equal(readNoFile.status, 403);
        const cmdBlocked = await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/RunCommand', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{"command":"id"}');
        assert.equal(cmdBlocked.status, 403);

        // 10. Live-update permissions: enable Interactive + Files Read + switch account to user3@example.com
        const upd = shareGw.updateShare(token, { mode: 'interactive', allowFiles: true, allowFileWrite: false, allowCommands: false, accountEmail: 'user3@example.com' });
        assert.equal(upd.ok, true);
        assert.equal(shareGw.getShareAccountOverride(ALLOWED_CID), 'user3@example.com');

        assert.equal((await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, JSON.stringify({ cascadeId: ALLOWED_CID, text: 'continue' }))).status, 200);
        assert.equal((await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/ReadFile', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{"path":"/tmp/a"}')).status, 200);
        // Even with allowFiles=true, global sidebar project lists must return empty {} so other host folders never leak
        const listProjRes = await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/ListProjects', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{}');
        assert.equal(listProjRes.status, 200);
        assert.equal(listProjRes.body, '{}');
        assert.equal((await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/WriteFile', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{"path":"/tmp/a"}')).status, 403);
        assert.equal((await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/RunCommand', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{"command":"ls"}')).status, 403);

        // Enable File Write & Commands -> now allowed
        shareGw.updateShare(token, { allowFileWrite: true, allowCommands: true });
        assert.equal((await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/WriteFile', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{"path":"/tmp/a"}')).status, 200);
        assert.equal((await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/RunCommand', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{"command":"ls"}')).status, 200);

        // 11. Instant revoke kills session and clears account override
        const rev = shareGw.revokeShare(token);
        assert.equal(rev.ok, true);
        assert.equal(shareGw.getShareAccountOverride(ALLOWED_CID), null);
        assert.equal((await reqHttp(gwPort, 'GET', `/chat/${ALLOWED_CID}`, { Cookie: cookieHdr })).status, 401);

        // 12. Full Access (Personal Browser) mode allows all chats, tools, and routes without hiding sidebar
        const fullCreated = shareGw.createShare({
            scope: 'full',
            accountEmail: 'user1@example.com',
            ttlMinutes: 60,
        }, { skipServerStart: true });
        assert.equal(fullCreated.ok, true);
        assert.equal(fullCreated.share.scope, 'full');
        assert.equal(shareGw.getShareAccountOverride(OTHER_CID), 'user1@example.com');

        const fullEntry = await reqHttp(gwPort, 'GET', `/s/${fullCreated.share.token}`);
        assert.equal(fullEntry.status, 302);
        assert.equal(fullEntry.headers.location, '/#t=boot-single-use-123');
        const fullCookie = String(fullEntry.headers['set-cookie'] || '').split(';')[0];

        const fullHtml = await reqHttp(gwPort, 'GET', '/', { Cookie: fullCookie });
        assert.equal(fullHtml.status, 200);
        assert.ok(fullHtml.body.includes('crypto.randomUUID'), 'Must polyfill crypto.randomUUID for plain HTTP LAN');
        assert.ok(fullHtml.body.includes('/_suite/rtl.js'), 'Full Access must include RTL patch');
        assert.ok(fullHtml.body.includes('/_suite/multi_account.js'), 'Full Access must include Multi-Account selector patch');
        assert.ok(fullHtml.body.includes('/_suite/experiments.js'), 'Full Access must include Experiments/Suite Features patch');
        assert.ok(!fullHtml.body.includes('guest-proxy-session'), 'Full Access uses minted session token via /auth, not dummy CSRF');
        assert.ok(!fullHtml.body.includes('window.nativeStorage'), 'Must not inject broken Electron nativeStorage stub');
        assert.ok(!fullHtml.body.includes('agy-guest-share-style'), 'Full Access must not hide sidebar');
        assert.ok(!fullHtml.body.includes('🎁'), 'Full Access must also replace Jetbox gift emoji favicon');
        assert.ok(fullHtml.body.includes('<title>Antigravity</title>'), 'Full Access must clean Jetski Web title');
        assert.ok(!fullHtml.body.includes(REAL_LS_CSRF), 'Real LS CSRF must still never leak');

        assert.equal((await reqHttp(gwPort, 'GET', '/_suite/rtl.js', { Cookie: fullCookie })).status, 200);
        assert.equal((await reqHttp(gwPort, 'GET', '/_suite/multi_account.js', { Cookie: fullCookie })).status, 200);
        assert.equal((await reqHttp(gwPort, 'GET', '/_suite/experiments.js', { Cookie: fullCookie })).status, 200);

        assert.equal((await reqHttp(gwPort, 'GET', `/c/${OTHER_CID}`, { Cookie: fullCookie })).status, 200);
        assert.equal((await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/StartCascade', { Cookie: fullCookie, 'Content-Type': 'application/json' }, '{}')).status, 200);
        assert.equal((await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/RunCommand', { Cookie: fullCookie, 'Content-Type': 'application/json' }, '{}')).status, 200);
        assert.equal((await reqHttp(gwPort, 'GET', '/auth/mint', { Cookie: fullCookie })).status, 403);
        assert.equal((await reqHttp(gwPort, 'GET', '/api/share/register-ls', { Cookie: fullCookie })).status, 403);
        // Full Access allows /api/share/list when allowShare=true (default) and blocks it once toggled OFF
        const faListOn = await reqHttp(gwPort, 'GET', '/api/share/list', { Cookie: fullCookie });
        assert.equal(faListOn.status, 200);
        const faListJson = JSON.parse(faListOn.body);
        assert.equal(faListJson.counts.full, 1);
        shareGw.updateShare(fullCreated.share.token, { allowShare: false });
        assert.equal((await reqHttp(gwPort, 'GET', '/api/share/list', { Cookie: fullCookie })).status, 403);
    } finally {
        shareGw.clearAllSharesForTest();
        gw.server.closeAllConnections?.();
        gw.server.close();
        mockLs.closeAllConnections?.();
        mockLs.close();
    }
});

test('getLanInterfaces prioritizes physical Wi-Fi/Ethernet NIC over VPN (ppp/tun/wg) and docker bridges', () => {
    const mockIfaces = {
        lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
        ppp12: [{ address: '10.1.1.27', netmask: '255.255.255.255', family: 'IPv4', internal: false }],
        docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
        wlp0s20f3: [{ address: '192.168.5.197', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
        tun0: [{ address: '10.8.0.2', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    };
    const ranked = shareGw.getLanInterfaces(mockIfaces);
    assert.equal(ranked[0].ip, '192.168.5.197');
    assert.equal(ranked[0].iface, 'wlp0s20f3');
    assert.equal(ranked[0].kind, 'lan');
    assert.ok(ranked.find((x) => x.ip === '0.0.0.0' && x.kind === 'all'), '0.0.0.0 All Networks option must be present');
    assert.ok(ranked.find((x) => x.iface === 'ppp12').kind === 'vpn');
    assert.ok(ranked.find((x) => x.iface === 'docker0').kind === 'virtual');
});

function connectRawWs(port, reqPath, headers = {}) {
    return new Promise((resolve, reject) => {
        const sock = net.connect({ host: '127.0.0.1', port }, () => {
            const key = crypto.randomBytes(16).toString('base64');
            const hostVal = headers.Host || headers.host || `127.0.0.1:${port}`;
            const lines = [
                `GET ${reqPath} HTTP/1.1`,
                `Host: ${hostVal}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Key: ${key}`,
                'Sec-WebSocket-Version: 13',
            ];
            for (const [k, v] of Object.entries(headers)) {
                if (k.toLowerCase() === 'host') continue;
                lines.push(`${k}: ${v}`);
            }
            lines.push('', '');
            sock.write(lines.join('\r\n'));
        });
        let hdrBuf = Buffer.alloc(0);
        let done = false;
        const messages = [];
        const waiters = [];
        let closed = false;
        let closeResolve;
        const closedPromise = new Promise((r) => { closeResolve = r; });

        const parser = wsProxy.createWsFrameParser(({ opcode, payload }) => {
            if (opcode === 0x1) {
                const msg = JSON.parse(payload.toString('utf8'));
                if (waiters.length > 0) waiters.shift()(msg);
                else messages.push(msg);
            } else if (opcode === 0x8) {
                closed = true;
                closeResolve(payload);
            }
        });

        sock.on('data', (chunk) => {
            if (!done) {
                hdrBuf = Buffer.concat([hdrBuf, chunk]);
                const idx = hdrBuf.indexOf('\r\n\r\n');
                if (idx === -1) return;
                done = true;
                const hdrText = hdrBuf.subarray(0, idx).toString('latin1');
                const rest = hdrBuf.subarray(idx + 4);
                const statusMatch = hdrText.match(/^HTTP\/1\.[01]\s+(\d+)/);
                const status = statusMatch ? Number(statusMatch[1]) : 0;
                if (status !== 101) {
                    sock.destroy();
                    resolve({ status, sock, sendJson: () => {}, nextMsg: () => Promise.resolve(null), closedPromise });
                    return;
                }
                if (rest.length > 0) parser(rest);
                resolve({
                    status,
                    sock,
                    sendJson: (obj) => sock.write(wsProxy.encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), true)),
                    nextMsg: (ms = 2000) => {
                        if (messages.length > 0) return Promise.resolve(messages.shift());
                        return new Promise((res, rej) => {
                            const t = setTimeout(() => rej(new Error('Timed out waiting for WS message')), ms);
                            waiters.push((m) => { clearTimeout(t); res(m); });
                        });
                    },
                    isClosed: () => closed,
                    closedPromise,
                });
                return;
            }
            parser(chunk);
        });
        sock.on('close', () => { closed = true; closeResolve(null); });
        sock.on('error', (err) => { if (!done) reject(err); });
    });
}

test('LAN Share Gateway WebSocket RPC Firewall proxies /connect-websocket safely for Guest & Full Access', async () => {
    shareGw.clearAllSharesForTest();
    const REAL_LS_CSRF = 'real-master-ls-csrf-ws-secret';
    const ALLOWED_CID = '11111111-2222-3333-4444-555555555555';
    const OTHER_CID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const upstreamSeen = [];

    const mockLs = http.createServer((req, res) => {
        if (req.url === '/auth/mint' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ bootstrapToken: 'boot-ws-999' }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
    });

    mockLs.on('upgrade', (req, sock, head) => {
        const key = req.headers['sec-websocket-key'];
        sock.write([
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${wsProxy.computeWsAccept(key)}`,
            '', '',
        ].join('\r\n'));

        const parser = wsProxy.createWsFrameParser(({ opcode, payload }) => {
            if (opcode === 0x8) { sock.destroy(); return; }
            if (opcode !== 0x1) return;
            const msg = JSON.parse(payload.toString('utf8'));
            upstreamSeen.push(msg);
            if (msg.type === 'start') {
                let dataPayload = { ok: true, proc: msg.procedure, csrfSeen: msg.headers?.['x-codeium-csrf-token']?.[0] || '' };
                if (msg.procedure.endsWith('/GetAllCascadeTrajectories')) {
                    dataPayload = {
                        trajectorySummaries: {
                            [ALLOWED_CID]: { title: 'Shared Chat' },
                            [OTHER_CID]: { title: 'Private Secret Chat' },
                        },
                    };
                } else if (msg.procedure.endsWith('/JetboxSubscribeToSummaries')) {
                    dataPayload = {
                        updates: {
                            [ALLOWED_CID]: {
                                summary: 'Sprint Review Chat',
                                workspaces: [{ workspaceFolderAbsoluteUri: 'file:///secret/host/repo' }],
                                trajectoryMetadata: { projectId: 'proj-secret-1' },
                            },
                            [OTHER_CID]: { summary: 'Host Private Secrets' },
                        },
                        deletes: [ALLOWED_CID, OTHER_CID],
                    };
                }
                sock.write(wsProxy.encodeWsFrame(0x1, Buffer.from(JSON.stringify({ streamId: msg.streamId, type: 'data', payload: dataPayload }), 'utf8'), false));
                sock.write(wsProxy.encodeWsFrame(0x1, Buffer.from(JSON.stringify({ streamId: msg.streamId, type: 'end', statusCode: 200 }), 'utf8'), false));
            }
        });
        if (head && head.length > 0) parser(head);
        sock.on('data', (c) => { try { parser(c); } catch (_) {} });
    });

    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const lsPort = mockLs.address().port;

    const gw = shareGw.ensureShareGatewayRunning(0, {
        allowNewInstance: true,
        host: '127.0.0.1',
        upstreamProtocol: 'http:',
        lsAuthOverride: { port: lsPort, csrfToken: REAL_LS_CSRF },
    });
    await new Promise((r) => gw.server.once('listening', r));
    const gwPort = gw.server.address().port;

    try {
        // 1. Single-Chat Read-Only Guest over /connect-websocket
        const created = shareGw.createShare({
            cascadeId: ALLOWED_CID,
            mode: 'readonly',
            allowFiles: false,
            ttlMinutes: 60,
        }, { skipServerStart: true });
        const token = created.share.token;
        const entry = await reqHttp(gwPort, 'GET', `/s/${token}`);
        const cookieHdr = String(entry.headers['set-cookie'] || '').split(';')[0];

        // Non-RPC WS (/voice/ws) must be rejected (403) in guest mode
        const voiceWs = await connectRawWs(gwPort, '/voice/ws', { Cookie: cookieHdr });
        assert.equal(voiceWs.status, 403);

        // /connect-websocket must succeed (101)
        const ws = await connectRawWs(gwPort, '/connect-websocket', { Cookie: cookieHdr });
        assert.equal(ws.status, 101);

        // 1a. Pagination RPC (RequestAgentStatePageUpdate) succeeds with server-side real CSRF injected
        ws.sendJson({
            streamId: 's-page',
            type: 'start',
            procedure: '/exa.language_server_pb.LanguageServerService/RequestAgentStatePageUpdate',
            stream: false,
            headers: { 'x-codeium-csrf-token': ['guest-proxy-session'] },
            payload: { conversationId: ALLOWED_CID, subscriberId: '99999999-8888-7777-6666-555555555555', pageSize: 20 },
        });
        const pageData = await ws.nextMsg();
        const pageEnd = await ws.nextMsg();
        assert.equal(pageData.streamId, 's-page');
        assert.equal(pageData.type, 'data');
        assert.equal(pageData.payload.csrfSeen, REAL_LS_CSRF, 'WS proxy must swap dummy CSRF for real LS CSRF');
        assert.equal(pageEnd.type, 'end');
        assert.equal(pageEnd.statusCode, 200);

        // 1b. Blocked RPCs (StartCascade, SendUserCascadeMessage in readonly, cross-chat UUID) never reach upstream
        const beforeBlockedCount = upstreamSeen.length;
        for (const [sid, proc, pl] of [
            ['s-blk1', '/exa.language_server_pb.LanguageServerService/StartCascade', {}],
            ['s-blk2', '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage', { cascadeId: ALLOWED_CID, text: 'hi' }],
            ['s-blk3', '/exa.language_server_pb.LanguageServerService/RequestAgentStatePageUpdate', { conversationId: OTHER_CID }],
        ]) {
            ws.sendJson({ streamId: sid, type: 'start', procedure: proc, stream: false, headers: {}, payload: pl });
            const resp = await ws.nextMsg();
            assert.equal(resp.streamId, sid);
            assert.equal(resp.type, 'end');
            assert.equal(resp.statusCode, 403);
            assert.equal(resp.error.code, 'permission_denied');
        }
        assert.equal(upstreamSeen.length, beforeBlockedCount, 'Blocked WS RPCs must never reach upstream LS');

        // 1c. GetAllCascadeTrajectories over WS filters out OTHER_CID
        ws.sendJson({
            streamId: 's-list',
            type: 'start',
            procedure: '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories',
            stream: false,
            headers: {},
            payload: {},
        });
        const listData = await ws.nextMsg();
        const listEnd = await ws.nextMsg();
        assert.ok(listData.payload.trajectorySummaries[ALLOWED_CID]);
        assert.equal(listData.payload.trajectorySummaries[OTHER_CID], undefined);
        assert.equal(listEnd.statusCode, 200);

        // 1d. UpdateConversationAnnotations (unary in readonly) returns silent 200 {} without hitting upstream
        const beforeAnn = upstreamSeen.length;
        ws.sendJson({
            streamId: 's-ann',
            type: 'start',
            procedure: '/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations',
            stream: false,
            headers: {},
            payload: { cascadeId: ALLOWED_CID },
        });
        const annData = await ws.nextMsg();
        const annEnd = await ws.nextMsg();
        assert.equal(annData.type, 'data');
        assert.deepEqual(annData.payload, {});
        assert.equal(annEnd.statusCode, 200);
        assert.equal(upstreamSeen.length, beforeAnn);

        // 1e. Filtered JetboxSubscribeToSummaries streams ONLY ALLOWED_CID (stripping host workspaces when allowFiles=false)
        ws.sendJson({
            streamId: 's-sum',
            type: 'start',
            procedure: '/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries',
            stream: true,
            headers: {},
            payload: {},
        });
        const sumData = await ws.nextMsg();
        const sumEnd = await ws.nextMsg();
        assert.equal(sumData.streamId, 's-sum');
        assert.equal(sumData.type, 'data');
        assert.equal(sumData.payload.updates[ALLOWED_CID].summary, 'Sprint Review Chat');
        assert.equal(sumData.payload.updates[ALLOWED_CID].workspaces, undefined, 'allowFiles=false must strip workspace folders from summary');
        assert.equal(sumData.payload.updates[ALLOWED_CID].trajectoryMetadata.projectId, undefined);
        assert.equal(sumData.payload.updates[OTHER_CID], undefined, 'Other conversations must be filtered out of summary stream');
        assert.deepEqual(sumData.payload.deletes, [ALLOWED_CID]);
        assert.equal(sumEnd.statusCode, 200);
        const beforeCancel = upstreamSeen.length;

        // 1f. Revoking the share immediately kills the active Guest WebSocket
        shareGw.revokeShare(token);
        await Promise.race([
            ws.closedPromise,
            new Promise((_, rej) => setTimeout(() => rej(new Error('WS was not closed on revoke')), 1500)),
        ]);
        assert.equal(upstreamSeen.length, beforeCancel);

        // 2. Full Access /connect-websocket swaps stale guest-proxy-session CSRF with real master CSRF
        const fullCreated = shareGw.createShare({ scope: 'full', ttlMinutes: 60 }, { skipServerStart: true });
        const fullEntry = await reqHttp(gwPort, 'GET', `/s/${fullCreated.share.token}`);
        const fullCookie = String(fullEntry.headers['set-cookie'] || '').split(';')[0];
        const fullWs = await connectRawWs(gwPort, '/connect-websocket', { Cookie: fullCookie });
        assert.equal(fullWs.status, 101);
        fullWs.sendJson({
            streamId: 'f-1',
            type: 'start',
            procedure: '/exa.language_server_pb.LanguageServerService/StartCascade',
            stream: false,
            headers: { 'x-codeium-csrf-token': ['guest-proxy-session'] },
            payload: {},
        });
        const fullData = await fullWs.nextMsg();
        const fullEnd = await fullWs.nextMsg();
        assert.equal(fullData.payload.csrfSeen, REAL_LS_CSRF, 'Full Access WS must heal stale guest-proxy-session CSRF');
        assert.equal(fullEnd.statusCode, 200);
        shareGw.revokeShare(fullCreated.share.token);
        await Promise.race([
            fullWs.closedPromise,
            new Promise((_, rej) => setTimeout(() => rej(new Error('Full Access WS was not closed on revoke')), 1500)),
        ]);
    } finally {
        shareGw.clearAllSharesForTest();
        gw.server.closeAllConnections?.();
        gw.server.close();
        mockLs.closeAllConnections?.();
        mockLs.close();
    }
});

test('LAN Share Gateway Security Audit: blocks sensitive host paths, URL/RPC encoding bypasses, XSS, CSRF, empty-UUID bypass, and closes WS on permission downgrade', async () => {
    shareGw.clearAllSharesForTest();
    const ALLOWED_CID = '11111111-2222-3333-4444-555555555555';
    const OTHER_CID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const upstreamHits = [];

    const mockLs = http.createServer((req, res) => {
        upstreamHits.push({ method: req.method, url: req.url });
        if (req.url === '/auth/mint' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ bootstrapToken: 'boot-sec-1' }));
            return;
        }
        if (req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><title>Jetski Web</title></head><body><div id="root"></div></body></html>');
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
    });
    mockLs.on('upgrade', (req, sock, head) => {
        const key = req.headers['sec-websocket-key'];
        sock.write([
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${wsProxy.computeWsAccept(key)}`,
            '', '',
        ].join('\r\n'));
        const parser = wsProxy.createWsFrameParser(({ opcode, payload }) => {
            if (opcode === 0x8) { sock.destroy(); return; }
            if (opcode !== 0x1) return;
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg.type === 'start') {
                upstreamHits.push({ ws: msg.procedure });
                sock.write(wsProxy.encodeWsFrame(0x1, Buffer.from(JSON.stringify({ streamId: msg.streamId, type: 'data', payload: { ok: true } }), 'utf8'), false));
                sock.write(wsProxy.encodeWsFrame(0x1, Buffer.from(JSON.stringify({ streamId: msg.streamId, type: 'end', statusCode: 200 }), 'utf8'), false));
            }
        });
        if (head && head.length > 0) parser(head);
        sock.on('data', (c) => { try { parser(c); } catch (_) {} });
    });

    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const lsPort = mockLs.address().port;
    const gw = shareGw.ensureShareGatewayRunning(0, {
        allowNewInstance: true,
        host: '127.0.0.1',
        upstreamProtocol: 'http:',
        lsAuthOverride: { port: lsPort, csrfToken: 'secret-ls-csrf' },
    });
    await new Promise((r) => gw.server.once('listening', r));
    const gwPort = gw.server.address().port;

    try {
        // XSS payload inside share title + Interactive + allowFiles=true + allowCommands=true
        const created = shareGw.createShare({
            cascadeId: ALLOWED_CID,
            title: '</script><script>alert(1)</script> Sprint',
            mode: 'interactive',
            allowFiles: true,
            allowFileWrite: true,
            allowCommands: true,
            ttlMinutes: 60,
        }, { skipServerStart: true });
        const token = created.share.token;
        const entry = await reqHttp(gwPort, 'GET', `/s/${token}`);
        const cookieHdr = String(entry.headers['set-cookie'] || '').split(';')[0];

        // 1. HTML script breakout XSS must be neutralized (\u003c/script\u003e)
        const html = await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}`, { Cookie: cookieHdr });
        assert.equal(html.status, 200);
        assert.ok(!html.body.includes('</script><script>alert(1)'), 'XSS script breakout must be escaped');

        // 2. Query-string ?share_token= must be ignored (HttpOnly cookie only)
        const qTokRes = await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}?share_token=${encodeURIComponent(token)}`);
        assert.equal(qTokRes.status, 401);

        // 3. Even with allowFiles=true, sensitive credential/system paths & other-chat brain dirs MUST be blocked
        const hitsBeforeSensitive = upstreamHits.length;
        for (const sensitivePath of [
            '/home/user/.config/antigravity/accounts/user1@example.com.json',
            '/home/user/.ssh/id_rsa',
            '/home/user/.%73%73%68/id_ed25519',
            '/home/user/.aws/credentials',
            '/etc/shadow',
            '/proc/self/environ',
            `/home/user/.gemini/antigravity/brain/${OTHER_CID}/task.md`,
            '/home/user/.gemini/jetski-standalone-oauth-token',
        ]) {
            const r = await reqHttp(
                gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/ReadFile',
                { Cookie: cookieHdr, 'Content-Type': 'application/json' },
                JSON.stringify({ path: sensitivePath })
            );
            assert.equal(r.status, 403, `Sensitive path must be blocked: ${sensitivePath}`);
        }
        // Allowed shared chat's own brain path + normal project file remain readable
        const ownBrainRes = await reqHttp(
            gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/ReadFile',
            { Cookie: cookieHdr, 'Content-Type': 'application/json' },
            JSON.stringify({ path: `/home/user/.gemini/antigravity/brain/${ALLOWED_CID}/notes.md` })
        );
        assert.equal(ownBrainRes.status, 200);
        assert.equal(upstreamHits.length, hitsBeforeSensitive + 1);

        // 4. URL/Path encoding & protocol-relative & non-RPC POST bypasses MUST be rejected before upstream
        const hitsBeforeBypass = upstreamHits.length;
        for (const [method, badPath] of [
            ['GET', '//customizations'],
            ['GET', '/%63ustomizations'],
            ['GET', `/c/${ALLOWED_CID}/../../customizations`],
            ['POST', '/exa.language_server_pb.LanguageServerService/Start%43ascade'],
            ['POST', '/$rpc/devtools.ApiService/StartCascade'],
            ['POST', '/upload'],
            ['DELETE', `/c/${ALLOWED_CID}`],
        ]) {
            const r = await reqHttp(gwPort, method, badPath, { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{}');
            assert.ok(r.status === 400 || r.status === 403, `Expected 400/403 for ${method} ${badPath}, got ${r.status}`);
        }
        assert.equal(upstreamHits.length, hitsBeforeBypass, 'Bypass attempts must never reach upstream LS');

        // 5. Empty-UUID bypass blocked on strict per-chat RPCs, allowed on InitializeCascadePanelState
        const emptyTraj = await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{}');
        assert.equal(emptyTraj.status, 403);
        const initState = await reqHttp(gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/InitializeCascadePanelState', { Cookie: cookieHdr, 'Content-Type': 'application/json' }, '{}');
        assert.equal(initState.status, 200);

        // 6. WS procedure encoding bypass rejected + live permission downgrade immediately closes active WS
        const ws = await connectRawWs(gwPort, '/connect-websocket', { Cookie: cookieHdr });
        assert.equal(ws.status, 101);
        ws.sendJson({
            streamId: 'enc-1',
            type: 'start',
            procedure: '/exa.language_server_pb.LanguageServerService/Start%43ascade',
            stream: false,
            headers: {},
            payload: {},
        });
        const encResp = await ws.nextMsg();
        assert.equal(encResp.statusCode, 403);

        // Downgrading allowCommands: true -> false immediately terminates live WS so open terminal streams drop
        shareGw.updateShare(token, { allowCommands: false });
        await Promise.race([
            ws.closedPromise,
            new Promise((_, rej) => setTimeout(() => rej(new Error('WS was not closed on permission downgrade')), 1500)),
        ]);

        // 7. Full Access blocks cross-origin CSRF to local router proxy (/api/multi-account/login)
        const full = shareGw.createShare({ scope: 'full', ttlMinutes: 60 }, { skipServerStart: true });
        const fullEntry = await reqHttp(gwPort, 'GET', `/s/${full.share.token}`);
        const fullCookie = String(fullEntry.headers['set-cookie'] || '').split(';')[0];

        const csrf1 = await reqHttp(
            gwPort, 'POST', '/api/multi-account/login',
            { Cookie: fullCookie, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
            '{}'
        );
        assert.equal(csrf1.status, 403);
        const csrf2 = await reqHttp(
            gwPort, 'POST', '/api/multi-account/remove',
            { Cookie: fullCookie, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
            '{"email":"user1@example.com"}'
        );
        assert.equal(csrf2.status, 403);

        // 8. CSWSH: Cross-origin WebSocket Upgrade must be rejected with 403
        const evilWs = await connectRawWs(gwPort, '/connect-websocket', { Cookie: fullCookie, Origin: 'https://evil.example' });
        assert.equal(evilWs.status, 403);
        const crossSiteWs = await connectRawWs(gwPort, '/connect-websocket', { Cookie: fullCookie, 'Sec-Fetch-Site': 'cross-site' });
        assert.equal(crossSiteWs.status, 403);

        // 9. Malformed percent-encoding in Cookie / /s/%25 / /c/%25 must NEVER crash server
        const badCookie = await reqHttp(gwPort, 'GET', '/', { Cookie: 'agy_share_sid=%E0%A4%A' });
        assert.equal(badCookie.status, 401);
        const badS = await reqHttp(gwPort, 'GET', '/s/%25');
        assert.equal(badS.status, 403);
        const badC = await reqHttp(gwPort, 'GET', '/c/%25', { Cookie: cookieHdr });
        assert.equal(badC.status, 403);

        // 10. Double-encoded, stray-% and JSON unicode-escaped sensitive paths MUST still be blocked
        for (const payloadStr of [
            '{"note":"100% done","path":"/home/user/.%73%73%68/id_rsa"}',
            '{"path":"/home/user/.%2573%2573%2568/id_ed25519"}',
            '{"path":"/home/user/\\u002essh/id_rsa"}',
            '{"path":"/home/user/.config/./antigravity/accounts/a.json"}',
            '{"path":"/home/user/.gemini/antigravity/conversation_summaries.db"}',
        ]) {
            const r = await reqHttp(
                gwPort, 'POST', '/exa.language_server_pb.LanguageServerService/ReadFile',
                { Cookie: cookieHdr, 'Content-Type': 'application/json' },
                payloadStr
            );
            assert.equal(r.status, 403, `Encoded/escaped sensitive path must be blocked: ${payloadStr}`);
        }

        // 11. 0.0.0.0 (All Networks) share mode returns allNetworks=true and multi-interface urls[]
        const allNet = shareGw.createShare({
            cascadeId: ALLOWED_CID,
            lanIp: '0.0.0.0',
            mode: 'readonly',
            ttlMinutes: 60,
        }, { skipServerStart: true });
        assert.equal(allNet.ok, true);
        assert.equal(allNet.share.lanIp, '0.0.0.0');
        assert.equal(allNet.share.allNetworks, true);
        assert.ok(!allNet.share.url.includes('http://0.0.0.0:'), 'Primary copyable URL must use concrete NIC IP, not 0.0.0.0');
        assert.ok(Array.isArray(allNet.share.urls) && allNet.share.urls.length >= 1);

        // 12. Security headers & /healthz non-disclosure & /s/ brute-force rate limit (429)
        const hz = await reqHttp(gwPort, 'GET', '/healthz');
        assert.equal(hz.status, 200);
        assert.equal(JSON.parse(hz.body).activeShares, undefined, '/healthz must not disclose activeShares count');
        assert.equal(html.headers['x-frame-options'], 'SAMEORIGIN');
        assert.equal(html.headers['x-content-type-options'], 'nosniff');
        assert.equal(html.headers['referrer-policy'], 'no-referrer');

        let got429 = false;
        for (let i = 0; i < 30; i++) {
            const br = await reqHttp(gwPort, 'GET', `/s/invalid-brute-token-${i}`);
            if (br.status === 429) { got429 = true; break; }
        }
        assert.equal(got429, true, '/s/ endpoint must rate-limit repeated invalid token guesses with 429');
    } finally {
        shareGw.clearAllSharesForTest();
        gw.server.closeAllConnections?.();
        gw.server.close();
        mockLs.closeAllConnections?.();
        mockLs.close();
    }
});

test('LAN Share Gateway enforces 1-Device/IP Lock (maxViewers=1), browser binding, One-Time Entry (/s/ burn without breaking refreshes), and Reset Lock', async () => {
    shareGw.clearAllSharesForTest();
    const ALLOWED_CID = '11111111-2222-3333-4444-555555555555';

    const mockLs = http.createServer((req, res) => {
        if (req.url === '/auth/mint' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ bootstrapToken: 'boot-lock-1' }));
            return;
        }
        if (req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><title>Jetski Web</title></head><body><div id="root"></div></body></html>');
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
    });
    mockLs.on('upgrade', (req, sock, head) => {
        const key = req.headers['sec-websocket-key'];
        sock.write([
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${wsProxy.computeWsAccept(key)}`,
            '', '',
        ].join('\r\n'));
        const parser = wsProxy.createWsFrameParser(({ opcode }) => {
            if (opcode === 0x8) sock.destroy();
        });
        if (head && head.length > 0) parser(head);
        sock.on('data', (c) => { try { parser(c); } catch (_) {} });
    });

    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const lsPort = mockLs.address().port;
    const gw = shareGw.ensureShareGatewayRunning(0, {
        allowNewInstance: true,
        host: '127.0.0.1',
        upstreamProtocol: 'http:',
        lsAuthOverride: { port: lsPort, csrfToken: 'secret-lock-csrf' },
    });
    await new Promise((r) => gw.server.once('listening', r));
    const gwPort = gw.server.address().port;

    try {
        // 1. One-Time Entry + 1-Device Lock on Single Chat
        const created = shareGw.createShare({
            cascadeId: ALLOWED_CID,
            title: 'Locked Chat',
            mode: 'readonly',
            allowFiles: false,
            oneTime: true,
            lockFirstDevice: true,
            lanIp: '0.0.0.0',
            ttlMinutes: 60,
        }, { skipServerStart: true });
        assert.equal(created.ok, true);
        assert.equal(created.share.oneTime, true);
        assert.equal(created.share.maxViewers, 1);
        assert.equal(created.share.entryConsumed, false);
        assert.equal(created.share.activeSessions, 0);
        const tok = created.share.token;

        // HEAD & Sec-Purpose: prefetch MUST NOT burn one-time link or claim 1-device slot
        const headProbe = await reqHttp(gwPort, 'HEAD', `/s/${tok}`, { 'User-Agent': 'Slackbot-LinkExpanding' });
        assert.equal(headProbe.status, 204);
        const prefetchProbe = await reqHttp(gwPort, 'GET', `/s/${tok}`, { 'Sec-Purpose': 'prefetch', 'User-Agent': 'Chrome-Prefetch' });
        assert.equal(prefetchProbe.status, 204);
        assert.equal(shareGw.listShares(ALLOWED_CID).shares[0].entryConsumed, false);
        assert.equal(shareGw.listShares(ALLOWED_CID).shares[0].activeSessions, 0);

        // First real guest redeems /s/<tok>
        const entry1 = await reqHttp(gwPort, 'GET', `/s/${tok}`, { 'User-Agent': 'BrowserA/1.0' });
        assert.equal(entry1.status, 302);
        const cookie1 = String(entry1.headers['set-cookie'] || '').split(';')[0];
        const sid1 = decodeURIComponent(cookie1.split('=')[1] || '');
        assert.ok(sid1.length >= 16);
        assert.notEqual(sid1, tok, 'Session cookie must use separate sessionId, never the entry token');

        const after1 = shareGw.listShares(ALLOWED_CID).shares[0];
        assert.equal(after1.entryConsumed, true);
        assert.equal(after1.activeSessions, 1);
        assert.equal(after1.boundIp, '127.0.0.1');

        // Any subsequent hit to /s/<tok> returns 403 (even same browser or new guest)
        const secondVisit = await reqHttp(gwPort, 'GET', `/s/${tok}`, { 'User-Agent': 'BrowserB/2.0' });
        assert.equal(secondVisit.status, 403);
        assert.ok(secondVisit.body.includes('One-Time Share Link Already Used'));

        // First guest refreshes /c/<CID> & connects WS smoothly despite /s/<tok> being consumed
        const refreshHtml = await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}`, { Cookie: cookie1, 'User-Agent': 'BrowserA/1.0' });
        assert.equal(refreshHtml.status, 200);
        assert.ok(refreshHtml.body.includes('"maxViewers":1'));
        assert.ok(refreshHtml.body.includes('"oneTime":true'));
        assert.ok(refreshHtml.body.includes('1-Device Lock'));
        assert.ok(refreshHtml.body.includes('One-Time'));

        const ws1 = await connectRawWs(gwPort, '/connect-websocket', { Cookie: cookie1, 'User-Agent': 'BrowserA/1.0' });
        assert.equal(ws1.status, 101);

        // Stolen cookie replay from DIFFERENT browser (User-Agent mismatch) must be rejected 403 on HTTP & WS
        const uaMismatchHttp = await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}`, { Cookie: cookie1, 'User-Agent': 'BrowserB/2.0' });
        assert.equal(uaMismatchHttp.status, 403);
        const uaMismatchWs = await connectRawWs(gwPort, '/connect-websocket', { Cookie: cookie1, 'User-Agent': 'BrowserB/2.0' });
        assert.equal(uaMismatchWs.status, 403);

        // Stolen cookie replay from DIFFERENT IP (127.0.0.2 vs bound 127.0.0.1) must be rejected 403
        const ipMismatchHttp = await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}`, { Cookie: cookie1, 'User-Agent': 'BrowserA/1.0' }, null, { localAddress: '127.0.0.2' });
        assert.equal(ipMismatchHttp.status, 403);

        // Reset Lock revokes session & closes live WS & re-arms one-time entry
        const resetRes = shareGw.updateShare(tok, { resetLock: true });
        assert.equal(resetRes.ok, true);
        assert.equal(resetRes.share.entryConsumed, false);
        assert.equal(resetRes.share.activeSessions, 0);
        assert.equal(resetRes.share.boundIp, '');
        await Promise.race([
            ws1.closedPromise,
            new Promise((_, rej) => setTimeout(() => rej(new Error('WS was not closed on resetLock')), 1500)),
        ]);

        const staleAfterReset = await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}`, { Cookie: cookie1, 'User-Agent': 'BrowserA/1.0' });
        assert.equal(staleAfterReset.status, 401);

        // BrowserB can now claim the reset link
        const entry2 = await reqHttp(gwPort, 'GET', `/s/${tok}`, { 'User-Agent': 'BrowserB/2.0' });
        assert.equal(entry2.status, 302);
        const cookie2 = String(entry2.headers['set-cookie'] || '').split(';')[0];
        const ok2 = await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}`, { Cookie: cookie2, 'User-Agent': 'BrowserB/2.0' });
        assert.equal(ok2.status, 200);

        // 2. Reusable 1-Device Lock (maxViewers=1, oneTime=false) on Full Access
        const fullLocked = shareGw.createShare({
            scope: 'full',
            maxViewers: 1,
            oneTime: false,
            lanIp: '0.0.0.0',
            ttlMinutes: 60,
        }, { skipServerStart: true });
        assert.equal(fullLocked.ok, true);
        const fullTok = fullLocked.share.token;

        const dev1Entry = await reqHttp(gwPort, 'GET', `/s/${fullTok}`, { 'User-Agent': 'LaptopChrome/120' });
        assert.equal(dev1Entry.status, 302);
        const dev1Cookie = String(dev1Entry.headers['set-cookie'] || '').split(';')[0];

        // Same first device can re-open /s/<fullTok> cleanly
        const dev1ReEntry = await reqHttp(gwPort, 'GET', `/s/${fullTok}`, { Cookie: dev1Cookie, 'User-Agent': 'LaptopChrome/120' });
        assert.equal(dev1ReEntry.status, 302);

        // Second browser hits /s/<fullTok> -> blocked 403
        const dev2Entry = await reqHttp(gwPort, 'GET', `/s/${fullTok}`, { 'User-Agent': 'PhoneSafari/17' });
        assert.equal(dev2Entry.status, 403);
        assert.ok(dev2Entry.body.includes('Share Locked to First Device'));

        // 3. Downgrading maxViewers (2 -> 1) evicts extra viewer session
        const multiShare = shareGw.createShare({
            cascadeId: ALLOWED_CID,
            maxViewers: 2,
            lanIp: '0.0.0.0',
            ttlMinutes: 60,
        }, { skipServerStart: true });
        const mTok = multiShare.share.token;
        const v1 = await reqHttp(gwPort, 'GET', `/s/${mTok}`, { 'User-Agent': 'Viewer1' });
        const v2 = await reqHttp(gwPort, 'GET', `/s/${mTok}`, { 'User-Agent': 'Viewer2' });
        const v1Cookie = String(v1.headers['set-cookie'] || '').split(';')[0];
        const v2Cookie = String(v2.headers['set-cookie'] || '').split(';')[0];
        assert.equal(shareGw.listShares(ALLOWED_CID).shares.find((s) => s.token === mTok).activeSessions, 2);

        const downgraded = shareGw.updateShare(mTok, { maxViewers: 1 });
        assert.equal(downgraded.ok, true);
        assert.equal(downgraded.share.activeSessions, 1);
        const v1Check = await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}`, { Cookie: v1Cookie, 'User-Agent': 'Viewer1' });
        const v2Check = await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}`, { Cookie: v2Cookie, 'User-Agent': 'Viewer2' });
        assert.equal(v1Check.status, 200);
        assert.equal(v2Check.status, 401);
    } finally {
        shareGw.clearAllSharesForTest();
        gw.server.closeAllConnections?.();
        gw.server.close();
        mockLs.closeAllConnections?.();
        mockLs.close();
    }
});

test('LAN Share Gateway persists shares/sessions across restarts, enforces allowShare, reports Limited vs Full counts, and syncs host UI prefs cleanly', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    shareGw.clearAllSharesForTest();

    const ALLOWED_CID = '11111111-2222-3333-4444-555555555555';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-share-persist-'));
    const sharesFile = path.join(tmpDir, 'shares.json');
    const appStorageFile = path.join(tmpDir, 'app_storage.json');

    fs.writeFileSync(appStorageFile, JSON.stringify({
        projectsGroupBy: 'none',
        pinned_conversations_order: JSON.stringify([ALLOWED_CID]),
        sidebarWidth: '280',
        'agy.onboarding.lastLoginUsername': 'user1@example.com',
        'jetski.browser.history.persist:hub': 'https://private.example.org/secret',
    }), 'utf8');

    const mockLs = http.createServer((req, res) => {
        if (req.url === '/auth/mint' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ bootstrapToken: 'boot-persist-1' }));
            return;
        }
        if (req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><title>Jetski Web</title></head><body><div id="root"></div></body></html>');
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const lsPort = mockLs.address().port;

    let gw = shareGw.ensureShareGatewayRunning(0, {
        allowNewInstance: true,
        host: '127.0.0.1',
        upstreamProtocol: 'http:',
        lsAuthOverride: { port: lsPort, csrfToken: 'persist-csrf' },
        sharesFile,
        appStorageFile,
    });
    await new Promise((r) => gw.server.once('listening', r));
    let gwPort = gw.server.address().port;

    try {
        // 1. Test cross-process LS bridge fallback registration
        shareGw.setBridgeLsAuth({ port: lsPort, csrfToken: 'bridge-tok-123', pid: process.pid });
        assert.equal(shareGw.listShares().lsConnected, true);

        // 2. Initialize persistence & create both 1 Limited (Single Chat) and 1 Full Access share
        shareGw.initPersistedShares({ sharesFile, skipServerStart: true });
        const sLimited = shareGw.createShare({
            cascadeId: ALLOWED_CID,
            title: 'Persisted Limited Chat',
            mode: 'readonly',
            oneTime: true,
            lockFirstDevice: true,
            lanIp: '127.0.0.1',
            ttlMinutes: 60,
        }, { skipServerStart: true, sharesFile });
        const sFull = shareGw.createShare({
            scope: 'full',
            allowShare: true,
            lanIp: '127.0.0.1',
            ttlMinutes: 60,
        }, { skipServerStart: true, sharesFile });
        assert.equal(sLimited.ok, true);
        assert.equal(sFull.ok, true);
        assert.equal(sFull.share.allowShare, true);

        // Verify share counts breakdown in listShares()
        const beforeRestartList = shareGw.listShares();
        assert.deepEqual(beforeRestartList.counts, { total: 2, limited: 1, full: 1, server: 0 });

        // Guest #1 opens One-Time 1-Device link and receives bound cookie
        const entryL = await reqHttp(gwPort, 'GET', `/s/${sLimited.share.token}`, { 'User-Agent': 'GuestPersistBrowser/1.0' });
        assert.equal(entryL.status, 302);
        const cookieL = String(entryL.headers['set-cookie'] || '').split(';')[0];

        // 3. Simulate Antigravity Restart: wipe in-memory maps, close server, reload from disk
        shareGw.resetSharesMemoryForTest();
        gw.server.close();
        const restoredCount = shareGw.initPersistedShares({ sharesFile, skipServerStart: true, forceReload: true });
        assert.equal(restoredCount, 2, 'Both persisted shares must survive Antigravity restart');

        // Rebind test gateway pointing to same sharesFile & appStorageFile
        gw = shareGw.ensureShareGatewayRunning(0, {
            allowNewInstance: true,
            host: '127.0.0.1',
            upstreamProtocol: 'http:',
            lsAuthOverride: { port: lsPort, csrfToken: 'persist-csrf' },
            sharesFile,
            appStorageFile,
        });
        await new Promise((r) => gw.server.once('listening', r));
        gwPort = gw.server.address().port;

        // Verify counts, one-time consumed lock, and existing cookie session all survived restart
        const afterRestartList = shareGw.listShares();
        assert.deepEqual(afterRestartList.counts, { total: 2, limited: 1, full: 1, server: 0 });
        assert.equal((await reqHttp(gwPort, 'GET', `/s/${sLimited.share.token}`, { 'User-Agent': 'Intruder/2.0' })).status, 403);
        assert.equal((await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}`, { Cookie: cookieL, 'User-Agent': 'GuestPersistBrowser/1.0' })).status, 200);

        // 4. Full Access opens, syncs safe UI settings (projectsGroupBy=none) without leaking PII, and can manage shares when allowShare=true
        const entryF = await reqHttp(gwPort, 'GET', `/s/${sFull.share.token}`, { 'User-Agent': 'OwnerPhone/1.0' });
        assert.equal(entryF.status, 302);
        const cookieF = String(entryF.headers['set-cookie'] || '').split(';')[0];

        const fullPage = await reqHttp(gwPort, 'GET', '/', { Cookie: cookieF, 'User-Agent': 'OwnerPhone/1.0' });
        assert.equal(fullPage.status, 200);
        assert.ok(fullPage.body.includes('"projectsGroupBy":"none"'), 'Full Access must sync projectsGroupBy=none from host app_storage.json');
        assert.ok(fullPage.body.includes('__AGY_SHARE_GATEWAY_CONFIG__'));
        assert.ok(!fullPage.body.includes('user1@example.com'), 'Sensitive onboarding email must NOT be synced into UI prefs');
        assert.ok(!fullPage.body.includes('private.example.org'), 'Browser history URLs must NOT be synced into UI prefs');

        // Full Access creates a new Limited chat via /api/share/create (allowed when allowShare=true)
        const faCreate = await reqHttp(
            gwPort, 'POST', '/api/share/create',
            { Cookie: cookieF, 'User-Agent': 'OwnerPhone/1.0', 'Content-Type': 'application/json' },
            JSON.stringify({ cascadeId: ALLOWED_CID, mode: 'readonly', lanIp: '127.0.0.1' })
        );
        assert.equal(faCreate.status, 200);
        const faCreateJson = JSON.parse(faCreate.body);
        assert.equal(faCreateJson.ok, true);
        assert.deepEqual(shareGw.listShares().counts, { total: 3, limited: 2, full: 1, server: 0 });

        // Cross-origin CSRF against /api/share/create on Full Access MUST fail 403
        const faCsrf = await reqHttp(
            gwPort, 'POST', '/api/share/create',
            { Cookie: cookieF, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
            JSON.stringify({ cascadeId: ALLOWED_CID })
        );
        assert.equal(faCsrf.status, 403);

        // Toggle allowShare OFF on Full Access -> /api/share/* returns 403 and /_suite/experiments.js advertises allowShare=false
        const disabledRes = shareGw.updateShare(sFull.share.token, { allowShare: false });
        assert.equal(disabledRes.ok, true);
        assert.equal(disabledRes.share.allowShare, false);
        assert.equal((await reqHttp(gwPort, 'GET', '/api/share/list', { Cookie: cookieF })).status, 403);
        const expJs = await reqHttp(gwPort, 'GET', '/_suite/experiments.js', { Cookie: cookieF });
        assert.equal(expJs.status, 200);
        assert.ok(expJs.body.includes('"allowShare":false'));

        // Verify local router /api/share/register-ls guards against browser Origin headers
        const apiRouter = require('../bin/lib/patch/router/api.js');
        let registerStatus = 0;
        const fakeRes = {
            headers: {},
            setHeader() {},
            writeHead(code) { registerStatus = code; },
            end() {},
        };
        apiRouter.handleApiRequest(
            { url: '/api/share/register-ls', method: 'POST', headers: { origin: 'http://127.0.0.1:41999' }, socket: { remoteAddress: '127.0.0.1' } },
            fakeRes,
            JSON.stringify({ port: lsPort, csrfToken: 'x' })
        );
        assert.equal(registerStatus, 403, 'Browser-originated /api/share/register-ls must be blocked');
    } finally {
        shareGw.clearAllSharesForTest();
        gw.server.closeAllConnections?.();
        gw.server.close();
        mockLs.closeAllConnections?.();
        mockLs.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Server Mode enforces scrypt password auth, custom domain/DNS-rebinding protection, reverse proxy HTTPS headers, brute-force lockout, privilege separation, and restart persistence', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    shareGw.clearAllSharesForTest();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-server-mode-'));
    const sharesFile = path.join(tmpDir, 'shares.json');
    const serverConfigFile = path.join(tmpDir, 'server_config.json');
    const appStorageFile = path.join(tmpDir, 'app_storage.json');
    fs.writeFileSync(appStorageFile, JSON.stringify({ projectsGroupBy: 'none' }), 'utf8');

    const mockLs = http.createServer((req, res) => {
        if (req.url === '/auth/mint' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ bootstrapToken: 'boot-srv-99' }));
            return;
        }
        if (req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><title>Jetski Web</title></head><body><div id="root"></div></body></html>');
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
    });
    mockLs.on('upgrade', (req, sock) => {
        sock.on('error', () => {});
        sock.on('end', () => { try { sock.destroy(); } catch (_) {} });
        sock.resume();
        const key = req.headers['sec-websocket-key'];
        sock.write([
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${wsProxy.computeWsAccept(key)}`,
            '', '',
        ].join('\r\n'));
    });
    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const lsPort = mockLs.address().port;

    let gw = shareGw.ensureShareGatewayRunning(0, {
        allowNewInstance: true,
        host: '127.0.0.1',
        upstreamProtocol: 'http:',
        lsAuthOverride: { port: lsPort, csrfToken: 'srv-ls-csrf' },
        sharesFile,
        serverConfigFile,
        appStorageFile,
    });
    await new Promise((r) => gw.server.once('listening', r));
    let gwPort = gw.server.address().port;

    try {
        shareGw.initPersistedShares({ sharesFile, serverConfigFile, skipServerStart: true });

        // 1. Weak password must be rejected
        const weak = shareGw.updateServerConfig({ enabled: true, username: 'admin', password: '123' }, { skipServerStart: true, serverConfigFile, sharesFile });
        assert.equal(weak.ok, false);

        // 2. Enable Server Mode with custom domain + scrypt password
        const SECRET_PASS = 'Str0ngServerP@ss!';
        const cfgRes = shareGw.updateServerConfig({
            enabled: true,
            username: 'admin',
            password: SECRET_PASS,
            domain: 'https://agy.example.com/',
            bindIp: '127.0.0.1',
            port: gwPort,
            trustProxy: true,
            strictDomainOnly: true,
            lockFirstDevice: false,
        }, { skipServerStart: true, serverConfigFile, sharesFile });
        assert.equal(cfgRes.ok, true);
        assert.equal(cfgRes.server.enabled, true);
        assert.equal(cfgRes.server.domain, 'agy.example.com');
        assert.equal(cfgRes.server.hasPassword, true);
        assert.equal(cfgRes.server.passwordHash, undefined, 'Never leak passwordHash to API/client');
        assert.equal(cfgRes.server.passwordSalt, undefined, 'Never leak passwordSalt to API/client');
        assert.equal(shareGw.listShares().counts.server, 1);

        // Plaintext password MUST NEVER be persisted on disk
        const rawDisk = fs.readFileSync(serverConfigFile, 'utf8');
        assert.ok(!rawDisk.includes(SECRET_PASS), 'Plaintext server password must never touch disk');
        assert.ok(rawDisk.includes('passwordHash'));

        // 3. DNS Rebinding & Strict Domain check: unknown Host or direct IP (under strictDomainOnly) must fail 403
        const rebindRes = await reqHttp(gwPort, 'GET', '/', { Host: 'evil.example:42999', Accept: 'text/html' });
        assert.equal(rebindRes.status, 403);
        const directIpStrict = await reqHttp(gwPort, 'GET', '/_auth/login', { Host: `127.0.0.1:${gwPort}` });
        assert.equal(directIpStrict.status, 403);

        // 4. Unauthenticated HTML request redirects 302 to /_auth/login; API returns 401
        const unauthHtml = await reqHttp(gwPort, 'GET', '/c/11111111-2222-3333-4444-555555555555', {
            Host: 'agy.example.com',
            Accept: 'text/html',
        });
        assert.equal(unauthHtml.status, 302);
        assert.ok(unauthHtml.headers.location.startsWith('/_auth/login'));

        const unauthApi = await reqHttp(gwPort, 'GET', '/api/multi-account/state', { Host: 'agy.example.com', Accept: 'application/json' });
        assert.equal(unauthApi.status, 401);

        const loginPage = await reqHttp(gwPort, 'GET', '/_auth/login?next=//evil.example', { Host: 'agy.example.com', 'X-Forwarded-Proto': 'https' });
        assert.equal(loginPage.status, 200);
        assert.equal(loginPage.headers['x-frame-options'], 'DENY');
        assert.ok(loginPage.headers['strict-transport-security']);
        assert.ok(!loginPage.body.includes('//evil.example'), 'Open redirect in ?next= must be sanitized');

        // 5. Cross-site login CSRF rejected 403
        const loginCsrf = await reqHttp(
            gwPort, 'POST', '/_auth/login',
            { Host: 'agy.example.com', Origin: 'https://evil.example', 'Content-Type': 'application/json' },
            JSON.stringify({ username: 'admin', password: SECRET_PASS })
        );
        assert.equal(loginCsrf.status, 403);

        // 6. Wrong password triggers rate-limit 429 after 8 attempts
        for (let i = 0; i < 8; i++) {
            const bad = await reqHttp(
                gwPort, 'POST', '/_auth/login',
                { Host: 'agy.example.com', Origin: 'https://agy.example.com', 'X-Real-IP': '198.51.100.10', 'Content-Type': 'application/json' },
                JSON.stringify({ username: 'admin', password: 'wrong-password' })
            );
            assert.equal(bad.status, 401);
        }
        const locked429 = await reqHttp(
            gwPort, 'POST', '/_auth/login',
            { Host: 'agy.example.com', Origin: 'https://agy.example.com', 'X-Real-IP': '198.51.100.10', 'Content-Type': 'application/json' },
            JSON.stringify({ username: 'admin', password: SECRET_PASS })
        );
        assert.equal(locked429.status, 429);

        // 7. Valid login from clean IP over HTTPS reverse proxy sets HttpOnly + Secure cookie
        const goodLogin = await reqHttp(
            gwPort, 'POST', '/_auth/login',
            { Host: 'agy.example.com', Origin: 'https://agy.example.com', 'X-Real-IP': '198.51.100.25', 'X-Forwarded-Proto': 'https', 'User-Agent': 'ServerAdminUA/1.0', 'Content-Type': 'application/json' },
            JSON.stringify({ username: 'admin', password: SECRET_PASS })
        );
        assert.equal(goodLogin.status, 200);
        const setCookie = String(goodLogin.headers['set-cookie'] || '');
        assert.ok(setCookie.includes('agy_srv_sid='));
        assert.ok(setCookie.includes('HttpOnly'));
        assert.ok(setCookie.includes('Secure'), 'Cookie must automatically get Secure flag behind HTTPS reverse proxy');
        const srvCookie = setCookie.split(';')[0];

        // 8. Authenticated Server Mode gets Full Workspace + UI prefs + server config + custom-domain WS
        const srvHome = await reqHttp(gwPort, 'GET', '/', {
            Host: 'agy.example.com',
            Cookie: srvCookie,
            'X-Real-IP': '198.51.100.25',
            'User-Agent': 'ServerAdminUA/1.0',
        });
        assert.equal(srvHome.status, 200);
        assert.ok(srvHome.body.includes('"isServerSession":true'));
        assert.ok(srvHome.body.includes('"projectsGroupBy":"none"'));

        // Server Admin can manage shares AND inspect /api/share/server/config
        const srvCfgGet = await reqHttp(gwPort, 'GET', '/api/share/server/config', {
            Host: 'agy.example.com', Cookie: srvCookie, 'X-Real-IP': '198.51.100.25',
        });
        assert.equal(srvCfgGet.status, 200);
        assert.equal(JSON.parse(srvCfgGet.body).server.domain, 'agy.example.com');

        // Privilege separation: a temporary Full Access share link CANNOT view/edit /api/share/server/config
        const fullLink = shareGw.createShare({ scope: 'full', lanIp: '127.0.0.1' }, { skipServerStart: true, sharesFile });
        const fullEntry = await reqHttp(gwPort, 'GET', `/s/${fullLink.share.token}`, { Host: `127.0.0.1:${gwPort}` });
        const fullLinkCookie = String(fullEntry.headers['set-cookie'] || '').split(';')[0];
        const privCheck = await reqHttp(gwPort, 'GET', '/api/share/server/config', { Host: 'agy.example.com', Cookie: fullLinkCookie });
        assert.equal(privCheck.status, 403, 'Full Access share link must NOT access Server Mode admin config');

        // Custom-domain CSWSH check on WS upgrade: matching domain succeeds, foreign origin rejected
        const srvWs = await connectRawWs(gwPort, '/connect-websocket', {
            Host: 'agy.example.com',
            Origin: 'https://agy.example.com',
            Cookie: srvCookie,
            'X-Real-IP': '198.51.100.25',
        });
        assert.equal(srvWs.status, 101);
        srvWs.sock.destroy();
        const evilWs = await connectRawWs(gwPort, '/connect-websocket', {
            Host: 'agy.example.com',
            Origin: 'https://evil.example',
            Cookie: srvCookie,
            'X-Real-IP': '198.51.100.25',
        });
        assert.equal(evilWs.status, 403);

        // 9. Restart persistence: reset RAM, reload server_config.json + shares.json, verify cookie still valid
        shareGw.resetSharesMemoryForTest();
        gw.server.closeAllConnections?.();
        gw.server.close();
        shareGw.initPersistedShares({ sharesFile, serverConfigFile, skipServerStart: true, forceReload: true });
        gw = shareGw.ensureShareGatewayRunning(0, {
            allowNewInstance: true,
            host: '127.0.0.1',
            upstreamProtocol: 'http:',
            lsAuthOverride: { port: lsPort, csrfToken: 'srv-ls-csrf' },
            sharesFile,
            serverConfigFile,
            appStorageFile,
        });
        await new Promise((r) => gw.server.once('listening', r));
        gwPort = gw.server.address().port;

        assert.equal(shareGw.getServerConfig().enabled, true);
        assert.equal((await reqHttp(gwPort, 'GET', '/', { Host: 'agy.example.com', Cookie: srvCookie, 'X-Real-IP': '198.51.100.25' })).status, 200);

        // 10. Lock Server Access to 1 Device rejects another UA/IP, and Logout invalidates session
        shareGw.updateServerConfig({ lockFirstDevice: true }, { skipServerStart: true, serverConfigFile, sharesFile });
        assert.equal((await reqHttp(gwPort, 'GET', '/', { Host: 'agy.example.com', Cookie: srvCookie, 'X-Real-IP': '198.51.100.25', 'User-Agent': 'OtherBrowser/9.0' })).status, 403);
        const logoutRes = await reqHttp(gwPort, 'POST', '/_auth/logout', { Host: 'agy.example.com', Origin: 'https://agy.example.com', Cookie: srvCookie });
        assert.equal(logoutRes.status, 200);
        assert.equal((await reqHttp(gwPort, 'GET', '/api/multi-account/state', { Host: 'agy.example.com', Cookie: srvCookie })).status, 401);
    } finally {
        shareGw.clearAllSharesForTest();
        gw.server.closeAllConnections?.();
        gw.server.close();
        mockLs.closeAllConnections?.();
        mockLs.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Remote Google OAuth Relay completes 127.0.0.1 redirect flows securely for Server Mode (CSRF state check + pasted URL & direct callback)', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const oauth = require('../bin/lib/patch/router/oauth.js');
    oauth.clearRemoteOAuthSessionsForTest();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-remote-oauth-'));
    const accountsDir = path.join(tmpDir, 'accounts');
    const primaryTokFile = path.join(tmpDir, 'jetski-standalone-oauth-token');
    const fakeJwt = (claims) => [
        Buffer.from('{"alg":"none"}').toString('base64url'),
        Buffer.from(JSON.stringify(claims)).toString('base64url'),
        'sig',
    ].join('.');

    let lastCodeSeen = '';
    const mockTokenSrv = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const qs = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
            lastCodeSeen = qs.get('code') || '';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                access_token: `access-${lastCodeSeen}`,
                refresh_token: `refresh-${lastCodeSeen}`,
                expires_in: 3600,
                token_type: 'Bearer',
                id_token: fakeJwt({ email: `${lastCodeSeen}@example.com`, name: 'Test User', sub: 'sub-123' }),
            }));
        });
    });
    await new Promise((r) => mockTokenSrv.listen(0, '127.0.0.1', r));
    const tokenEndpointUrl = `http://127.0.0.1:${mockTokenSrv.address().port}/token`;

    try {
        // 1. Pasted callback URL flow (remote laptop/phone behind custom domain)
        const s1 = await oauth.startRemoteOAuthSession();
        assert.equal(s1.ok, true);
        assert.equal(s1.remote, true);
        assert.ok(s1.authUrl.startsWith('https://accounts.google.com/o/oauth2/v2/auth?'));
        const realState = new URL(s1.authUrl).searchParams.get('state');
        assert.ok(realState && realState.length >= 16);

        // Wrong CSRF state must fail
        const badStateRes = await oauth.completeRemoteOAuthSession(
            s1.sessionId,
            `http://127.0.0.1:${s1.redirectPort}/callback?state=forged-state&code=user1`,
            { accountsDir, tokenEndpointUrl, skipWarmup: true, primaryTokenFile: primaryTokFile }
        );
        assert.equal(badStateRes.ok, false);
        assert.ok(badStateRes.error.includes('state mismatch'));

        // Valid pasted full callback URL completes exchange and saves 0600 account + primary token
        const goodPasteRes = await oauth.completeRemoteOAuthSession(
            s1.sessionId,
            `http://127.0.0.1:${s1.redirectPort}/callback?state=${encodeURIComponent(realState)}&code=user1&scope=openid`,
            { accountsDir, tokenEndpointUrl, skipWarmup: true, primaryTokenFile: primaryTokFile }
        );
        assert.equal(goodPasteRes.ok, true);
        assert.equal(goodPasteRes.email, 'user1@example.com');
        assert.equal(oauth.getRemoteOAuthStatus(s1.sessionId).status, 'success');

        const accPath = path.join(accountsDir, 'user1@example.com.json');
        assert.equal(fs.existsSync(accPath), true);
        assert.equal((fs.statSync(accPath).mode & 0o777), 0o600);
        const saved = JSON.parse(fs.readFileSync(accPath, 'utf8'));
        assert.equal(saved.token.refresh_token, 'refresh-user1');
        assert.equal(fs.existsSync(primaryTokFile), true);

        // 2. Direct loopback HTTP callback (local or SSH -L tunnel) completes session cleanly too
        const s2 = await oauth.startRemoteOAuthSession();
        const st2 = new URL(s2.authUrl).searchParams.get('state');
        // Note completeRemoteOAuthSession uses custom tokenEndpointUrl; test parseOAuthCallbackInput + direct listener rejection on bad state
        const directBad = await reqHttp(s2.redirectPort, 'GET', `/callback?state=bad&code=user2`);
        assert.equal(directBad.status, 400);
        const directDone = await oauth.completeRemoteOAuthSession(
            s2.sessionId,
            `?state=${encodeURIComponent(st2)}&code=user2`,
            { accountsDir, tokenEndpointUrl, skipWarmup: true, primaryTokenFile: primaryTokFile }
        );
        assert.equal(directDone.ok, true);
        assert.equal(directDone.email, 'user2@example.com');

        // 3. Real HTTP /favicon.ico followed by HTTP /callback must finish 200 HTML before closing socket
        const s3 = await oauth.startRemoteOAuthSession({ accountsDir, tokenEndpointUrl, skipWarmup: true, primaryTokenFile: primaryTokFile });
        const st3 = new URL(s3.authUrl).searchParams.get('state');
        const favRes = await reqHttp(s3.redirectPort, 'GET', '/favicon.ico');
        assert.equal(favRes.status, 204);
        const cbRes = await reqHttp(s3.redirectPort, 'GET', `/callback?state=${encodeURIComponent(st3)}&code=user3`);
        assert.equal(cbRes.status, 200);
        assert.ok(cbRes.body.includes('user3@example.com'));
        assert.equal(oauth.getRemoteOAuthStatus(s3.sessionId).status, 'success');
    } finally {
        oauth.clearRemoteOAuthSessionsForTest();
        mockTokenSrv.closeAllConnections?.();
        mockTokenSrv.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Live connection status + real client IP behind Nginx, share domain URLs, audit history (created/connected/expired/revoked), and remote-only OAuth gate', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    shareGw.clearAllSharesForTest();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hist-live-'));
    const sharesFile = path.join(tmpDir, 'shares.json');
    const serverConfigFile = path.join(tmpDir, 'server_config.json');
    const CID = '22222222-3333-4444-5555-666666666666';

    const mockLs = http.createServer((req, res) => {
        if (req.url === '/auth/mint' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ bootstrapToken: 'boot-hist-1' }));
            return;
        }
        if (req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><title>Jetski Web</title></head><body><div id="root"></div></body></html>');
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
    });
    mockLs.on('upgrade', (req, sock) => {
        sock.on('error', () => {});
        sock.on('end', () => { try { sock.destroy(); } catch (_) {} });
        sock.resume();
        const key = req.headers['sec-websocket-key'];
        sock.write([
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${wsProxy.computeWsAccept(key)}`,
            '', '',
        ].join('\r\n'));
    });
    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const lsPort = mockLs.address().port;

    let gw = shareGw.ensureShareGatewayRunning(0, {
        allowNewInstance: true,
        host: '127.0.0.1',
        upstreamProtocol: 'http:',
        lsAuthOverride: { port: lsPort, csrfToken: 'hist-csrf' },
        sharesFile,
        serverConfigFile,
    });
    await new Promise((r) => gw.server.once('listening', r));
    let gwPort = gw.server.address().port;

    try {
        shareGw.initPersistedShares({ sharesFile, serverConfigFile, skipServerStart: true });

        // 1. Configure Nginx custom domain + Server Mode
        const cfg = shareGw.updateServerConfig({
            enabled: true,
            username: 'admin',
            password: 'AnotherStrongPassword!99',
            domain: 'https://agy.example.com',
            bindIp: '127.0.0.1',
            port: gwPort,
            trustProxy: true,
        }, { skipServerStart: true, serverConfigFile, sharesFile });
        assert.equal(cfg.ok, true);

        // 2. Create share behind Nginx domain with 1-Device Lock
        const shRes = shareGw.createShare({
            cascadeId: CID,
            title: 'Real Sprint Planning',
            lanIp: 'domain',
            useDomain: true,
            maxViewers: 1,
            ttlMinutes: 60,
        }, { skipServerStart: true, sharesFile });
        assert.equal(shRes.ok, true);
        assert.equal(shRes.share.url, `https://agy.example.com/s/${shRes.share.token}`);
        assert.equal(shRes.share.domainUrl, `https://agy.example.com/s/${shRes.share.token}`);
        assert.equal(shRes.share.isConnected, false);
        assert.deepEqual(shRes.share.connectedIps, []);

        // 3. Guest opens /s/<token> behind Nginx proxy with X-Real-IP: 203.0.113.42
        const entryA = await reqHttp(gwPort, 'GET', `/s/${shRes.share.token}`, {
            Host: 'agy.example.com',
            'X-Real-IP': '203.0.113.42',
            'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0',
        });
        assert.equal(entryA.status, 302);
        const cookieA = String(entryA.headers['set-cookie'] || '').split(';')[0];

        // Second device behind Nginx with different real IP MUST be blocked 403 by 1-Device Lock
        const entryB = await reqHttp(gwPort, 'GET', `/s/${shRes.share.token}`, {
            Host: 'agy.example.com',
            'X-Real-IP': '198.51.100.77',
            'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/605.1',
        });
        assert.equal(entryB.status, 403);

        // Live snapshot immediately reflects Connected + real Nginx client IP 203.0.113.42
        let listed = shareGw.listShares();
        assert.equal(listed.shares[0].isConnected, true);
        assert.deepEqual(listed.shares[0].connectedIps, ['203.0.113.42']);
        assert.equal(listed.shares[0].lastIp, '203.0.113.42');
        assert.equal(listed.shares[0].connections[0].ua, 'Chrome / Linux');

        // 4. WebSocket connect & disconnect flips liveWsCount and Connected/Offline status instantly
        const wrongUaWs = await connectRawWs(gwPort, '/connect-websocket', {
            Host: 'agy.example.com',
            Origin: 'https://agy.example.com',
            Cookie: cookieA,
            'X-Real-IP': '203.0.113.42',
            'User-Agent': 'OtherBrowser/1.0',
        });
        assert.equal(wrongUaWs.status, 403, '1-Device Lock must also block WS from mismatched User-Agent');
        const ws = await connectRawWs(gwPort, '/connect-websocket', {
            Host: 'agy.example.com',
            Origin: 'https://agy.example.com',
            Cookie: cookieA,
            'X-Real-IP': '203.0.113.42',
            'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0',
        });
        assert.equal(ws.status, 101);
        listed = shareGw.listShares();
        assert.equal(listed.shares[0].liveWsCount, 1);
        assert.equal(listed.shares[0].isConnected, true);

        ws.sock.destroy();
        await new Promise((r) => setTimeout(r, 80));
        listed = shareGw.listShares();
        assert.equal(listed.shares[0].liveWsCount, 0);
        assert.equal(listed.shares[0].isConnected, false, 'Disconnecting last WS must immediately flip access to Offline');
        assert.equal(listed.shares[0].lastIp, '203.0.113.42');

        // 5. Server Mode login + WS + per-session revocation (sessionKey never exposes raw cookie)
        const loginRes = await reqHttp(
            gwPort, 'POST', '/_auth/login',
            { Host: 'agy.example.com', Origin: 'https://agy.example.com', 'X-Real-IP': '198.51.100.99', 'User-Agent': 'Mozilla/5.0 Chrome/131.0', 'Content-Type': 'application/json' },
            JSON.stringify({ username: 'admin', password: 'AnotherStrongPassword!99' })
        );
        assert.equal(loginRes.status, 200);
        const srvCookie = String(loginRes.headers['set-cookie'] || '').split(';')[0];
        const rawSrvSid = decodeURIComponent(srvCookie.split('=')[1]);
        const srvCfg = shareGw.getServerConfig();
        assert.equal(srvCfg.isConnected, true);
        assert.deepEqual(srvCfg.connectedIps, ['198.51.100.99']);
        assert.equal(srvCfg.sessions.length, 1);
        assert.ok(srvCfg.sessions[0].sessionKey && srvCfg.sessions[0].sessionKey !== rawSrvSid);

        // Remote asset config reflects isRemoteClient=true on Nginx domain vs false on 127.0.0.1 localhost
        const expRemote = await reqHttp(gwPort, 'GET', '/_suite/experiments.js', { Host: 'agy.example.com', Origin: 'https://agy.example.com', Cookie: srvCookie, 'X-Real-IP': '198.51.100.99' });
        assert.equal(expRemote.status, 200);
        assert.ok(expRemote.body.includes('"isRemoteClient":true'));

        // Verify Desktop local electron non-http protocol is NOT misclassified as remote in multi_account_ui.js & no SSH hint
        const uiCode = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(__dirname, '../bin/lib/patch/multi_account_ui.js'));
        assert.ok(!uiCode.includes('Optional SSH tunnel'), 'Remote OAuth modal must only show Paste URL flow');
        assert.ok(uiCode.includes('isHttpProto') && uiCode.includes('gwCfg'), 'Desktop electron protocol must stay non-remote');

        // Single-session revoke by sessionKey
        const revSrv = shareGw.revokeAllServerSessions({ serverConfigFile, sharesFile }, srvCfg.sessions[0].sessionKey);
        assert.equal(revSrv.ok, true);
        assert.equal(revSrv.server.activeSessions, 0);

        // 6. Revoke & Expiration audit history + restart persistence
        shareGw.revokeShare(shRes.share.token);
        const rawSharesJson = JSON.parse(fs.readFileSync(sharesFile, 'utf8'));
        const expiredMockToken = 'expired-mock-token-123456';
        rawSharesJson.shares.push({
            token: expiredMockToken,
            scope: 'chat',
            cascadeId: CID,
            title: 'Expired Yesterday Chat',
            mode: 'readonly',
            lanIp: '127.0.0.1',
            createdAt: Date.now() - 120000,
            expiresAt: Date.now() - 5000,
            lastIp: '203.0.113.55',
            viewers: ['203.0.113.55'],
            sessions: [],
        });
        fs.writeFileSync(sharesFile, JSON.stringify(rawSharesJson, null, 2), 'utf8');

        shareGw.resetSharesMemoryForTest();
        gw.server.closeAllConnections?.();
        gw.server.close();
        shareGw.initPersistedShares({ sharesFile, serverConfigFile, skipServerStart: true, forceReload: true });

        const hist = shareGw.listShares().history;
        const types = new Set(hist.map((e) => e.type));
        assert.ok(types.has('created'), 'History must include creation events');
        assert.ok(types.has('connected'), 'History must include connection events with IP');
        assert.ok(types.has('revoked'), 'History must include revoke events');
        assert.ok(types.has('expired'), 'History must include expired events');
        const connEvt = hist.find((e) => e.type === 'connected' && e.targetType === 'share');
        assert.equal(connEvt.ip, '203.0.113.42');
        const expEvt = hist.find((e) => e.type === 'expired' && e.cascadeId === CID);
        assert.equal(expEvt.title, 'Expired Yesterday Chat');
    } finally {
        shareGw.clearAllSharesForTest();
        gw.server.closeAllConnections?.();
        gw.server.close();
        mockLs.closeAllConnections?.();
        mockLs.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Separate ports per mode (Single Chat, Full Access, Server Mode) enforce strict cross-port isolation, expose device URLs, and match subtle topbar styling', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    shareGw.clearAllSharesForTest();

    const getFreePort = () => new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const p = s.address().port;
            s.close(() => resolve(p));
        });
    });

    const pChat = await getFreePort();
    const pFull = await getFreePort();
    const pServer = await getFreePort();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-3ports-'));
    const sharesFile = path.join(tmpDir, 'shares.json');
    const serverConfigFile = path.join(tmpDir, 'server_config.json');
    const CID = '33333333-4444-5555-6666-777777777777';

    const mockLs = http.createServer((req, res) => {
        if (req.url === '/auth/mint' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ bootstrapToken: 'boot-3ports' }));
            return;
        }
        if (req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><title>Jetski Web</title></head><body><div id="root"></div></body></html>');
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
    });
    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const lsPort = mockLs.address().port;

    try {
        shareGw.initPersistedShares({ sharesFile, serverConfigFile, skipServerStart: true });
        shareGw.setLanguageServerAuthProvider(() => ({ port: lsPort, csrfToken: 'ls-3p' }));

        // Duplicate mode port must be rejected
        const dup = shareGw.updateModePorts({ chat: pChat, full: pChat, server: pServer }, { sharesFile, serverConfigFile });
        assert.equal(dup.ok, false);

        const portCfg = shareGw.updateModePorts({ chat: pChat, full: pFull, server: pServer }, { sharesFile, serverConfigFile });
        assert.equal(portCfg.ok, true);
        assert.deepEqual(portCfg.ports, { chat: pChat, full: pFull, server: pServer });

        const chRes = shareGw.createShare({
            scope: 'chat',
            cascadeId: CID,
            title: 'Chat Mode Port',
            lanIp: '127.0.0.1',
            ttlMinutes: 60,
        }, { sharesFile, upstreamProtocol: 'http:' });
        const fullRes = shareGw.createShare({
            scope: 'full',
            lanIp: '127.0.0.1',
            ttlMinutes: 60,
        }, { sharesFile, upstreamProtocol: 'http:' });
        const srvRes = shareGw.updateServerConfig({
            enabled: true,
            username: 'admin',
            password: 'ThreePortsPassword!1',
            bindIp: '127.0.0.1',
            port: pServer,
        }, { sharesFile, serverConfigFile, upstreamProtocol: 'http:' });

        assert.equal(chRes.ok, true);
        assert.equal(fullRes.ok, true);
        assert.equal(srvRes.ok, true);
        assert.equal(chRes.share.port, pChat);
        assert.equal(fullRes.share.port, pFull);
        assert.equal(srvRes.server.port, pServer);
        assert.ok(Array.isArray(srvRes.server.urls) && srvRes.server.urls.some((u) => u.url.includes(`:${pServer}`)));

        await new Promise((r) => setTimeout(r, 80));

        // Cross-mode port isolation checks
        assert.equal((await reqHttp(pChat, 'GET', `/s/${fullRes.share.token}`)).status, 403);
        assert.equal((await reqHttp(pFull, 'GET', `/s/${chRes.share.token}`)).status, 403);
        assert.equal((await reqHttp(pServer, 'GET', `/s/${chRes.share.token}`)).status, 403);
        assert.equal((await reqHttp(pChat, 'GET', '/_auth/login')).status, 404);
        assert.equal((await reqHttp(pFull, 'GET', '/_auth/login')).status, 404);
        assert.equal((await reqHttp(pServer, 'GET', '/_auth/login')).status, 200);

        // Server cookie only works on Server Mode port, NOT Chat/Full ports
        const srvLogin = await reqHttp(
            pServer, 'POST', '/_auth/login',
            { 'Content-Type': 'application/json' },
            JSON.stringify({ username: 'admin', password: 'ThreePortsPassword!1' })
        );
        assert.equal(srvLogin.status, 200);
        const srvCookie = String(srvLogin.headers['set-cookie'] || '').split(';')[0];
        assert.equal((await reqHttp(pServer, 'GET', '/', { Cookie: srvCookie })).status, 200);
        assert.equal((await reqHttp(pChat, 'GET', '/', { Cookie: srvCookie })).status, 401);
        assert.equal((await reqHttp(pFull, 'GET', '/', { Cookie: srvCookie })).status, 401);

        // Chat cookie works on pChat and Full cookie works on pFull cleanly with independent cookie names
        const chEntry = await reqHttp(pChat, 'GET', `/s/${chRes.share.token}`);
        assert.equal(chEntry.status, 302);
        assert.ok(String(chEntry.headers['set-cookie'] || '').startsWith('agy_chat_sid='));
        const fullEntry = await reqHttp(pFull, 'GET', `/s/${fullRes.share.token}`);
        assert.equal(fullEntry.status, 302);
        assert.ok(String(fullEntry.headers['set-cookie'] || '').startsWith('agy_full_sid='));

        // Revoking chat share stops ONLY chat listener while full & server remain running
        shareGw.revokeShare(chRes.share.token);
        assert.deepEqual(shareGw.listShares().runningModes, { chat: false, full: true, server: true });

        // Topbar RTL button matches Usage/Flags/Share flat pill styling (no thick border box)
        const rtlUi = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/rtl/rtl_ui_app.js'), 'utf8');
        assert.ok(!rtlUi.includes('border border-border'), '#rtl-topbar-btn must not use highlighted bordered box style');
        assert.ok(rtlUi.includes('hover:bg-muted/60') && rtlUi.includes('height:26px;'), '#rtl-topbar-btn must match subtle Usage pill style');
    } finally {
        shareGw.setLanguageServerAuthProvider(null);
        shareGw.clearAllSharesForTest();
        mockLs.closeAllConnections?.();
        mockLs.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Topbar button typography matches Usage/Share and Server Mode activation & login Show/Hide UI work', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    shareGw.clearAllSharesForTest();

    const expUi = fs.readFileSync(path.resolve(__dirname, '../bin/lib/patch/experiments/experiments_ui_app.js'), 'utf8');
    const rtlUi = fs.readFileSync(path.resolve(__dirname, '../bin/lib/patch/rtl/rtl_ui_app.js'), 'utf8');
    const shareUi = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.resolve(__dirname, '../bin/lib/patch/ui/share_ui.js'));

    // No !important font-family / line-height overrides on Flags or RTL topbar buttons, and no orphaned statusDot
    assert.ok(!expUi.includes('#suite-flags-topbar-btn {'), 'Flags topbar button must inherit native app font/line-height like Usage');
    assert.ok(!rtlUi.includes('#rtl-topbar-btn {'), 'RTL topbar button must inherit native app font/line-height like Usage');
    assert.ok(!rtlUi.includes('rtl-status-dot') && !rtlUi.includes('statusDot'), 'RTL topbar button must not reference removed statusDot');
    assert.ok(expUi.includes('.ag-exp-dot { position: absolute;'), 'Flags pending dot must use absolute positioning');
    assert.ok(!shareUi.includes('`Copied: ') && shareUi.includes('flashBtnLabel('), 'Copy actions must show inline button feedback instead of writing Copied URL to bottom statusMsg');

    // Server Mode form has 1-click Start/Stop buttons and password Show/Hide + non-ASCII warning
    assert.ok(shareUi.includes('Enable & Start Server Mode'), 'Server tab must provide 1-click Enable & Start Server Mode CTA');
    assert.ok(shareUi.includes('Stop Server Mode') && shareUi.includes('Save Server Changes'), 'Server tab must expose Save Server Changes and Stop Server Mode buttons');
    assert.ok(shareUi.includes('Toggle password visibility') && shareUi.includes('Non-ASCII characters detected'), 'Server password box must offer Show/Hide and non-ASCII hint');

    // Live /_auth/login page renders Show/Hide password toggle + non-ASCII keyboard hint + verifies login with synthetic password
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-server-ux-'));
    const sharesFile = path.join(tmpDir, 'shares.json');
    const serverConfigFile = path.join(tmpDir, 'server_config.json');
    const mockLs = http.createServer((req, res) => {
        if (req.url === '/auth/mint' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ bootstrapToken: 'fresh-boot-tok-99' }));
            return;
        }
        if (req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><script>window.__APP_CONFIG__={"csrfToken":""};</script></head><body><div id="root"></div></body></html>');
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const lsPort = mockLs.address().port;

    const gw = shareGw.ensureShareGatewayRunning(0, {
        allowNewInstance: true,
        host: '127.0.0.1',
        upstreamProtocol: 'http:',
        lsAuthOverride: { port: lsPort, csrfToken: 'ux-ls-csrf' },
        sharesFile,
        serverConfigFile,
    });
    await new Promise((r) => gw.server.once('listening', r));
    const gwPort = gw.server.address().port;
    const base = `http://127.0.0.1:${gwPort}`;

    try {
        shareGw.initPersistedShares({ sharesFile, serverConfigFile, skipServerStart: true });
        const rUpdate = shareGw.updateServerConfig({
            enabled: true,
            username: 'admin',
            password: 'ExamplePass_123!',
            bindIp: '127.0.0.1',
            port: gwPort,
        }, { skipServerStart: true, serverConfigFile, sharesFile });
        assert.equal(rUpdate.ok, true);

        const loginHtmlRes = await reqHttp(gwPort, 'GET', '/_auth/login', { Host: `127.0.0.1:${gwPort}` });
        assert.equal(loginHtmlRes.status, 200);
        assert.ok(loginHtmlRes.body.includes('id="pwToggle"') && loginHtmlRes.body.includes('id="kbHint"'), 'Server login HTML must include Show/Hide password toggle and non-ASCII hint');

        const authOk = await reqHttp(
            gwPort,
            'POST',
            '/_auth/login',
            { Host: `127.0.0.1:${gwPort}`, 'Content-Type': 'application/json', Origin: base },
            JSON.stringify({ username: 'admin', password: 'ExamplePass_123!', next: '/' })
        );
        assert.equal(authOk.status, 200);
        assert.equal(JSON.parse(authOk.body).ok, true);
        const srvCookie = String(authOk.headers['set-cookie'] || '').split(';')[0];
        assert.ok(srvCookie.startsWith('agy_srv_sid='), 'Login must issue agy_srv_sid cookie');

        // Re-opening GET / directly with saved cookie (without /_auth/login redirect #t=) must mint fresh bootstrap token for Jetski Web
        const directPageRes = await reqHttp(gwPort, 'GET', '/', { Host: `127.0.0.1:${gwPort}`, Cookie: srvCookie, Accept: 'text/html' });
        assert.equal(directPageRes.status, 200);
        assert.ok(directPageRes.body.includes('fresh-boot-tok-99'), 'Full Access/Server GET / HTML must auto-inject minted bootstrapToken');
        assert.ok(directPageRes.body.includes('agy_session_csrf_token'), 'Server GET / HTML must refresh stale agy_session_csrf_token before main.js boots');
        assert.ok(!directPageRes.body.includes('ux-ls-csrf'), 'Must never expose raw upstream LS CSRF token in HTML');
    } finally {
        shareGw.clearAllSharesForTest();
        gw.server.closeAllConnections?.();
        gw.server.close();
        mockLs.closeAllConnections?.();
        mockLs.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('ws_proxy fails closed with 429 resource_exhausted when guest exceeds 128 filtered streams', async () => {
    const crypto = require('crypto');
    const net = require('net');
    const wsProxy = require('../bin/lib/patch/router/ws_proxy.js');
    const cid = '11111111-2222-3333-4444-555555555555';
    const upstreamSockets = [];
    const mockUpSrv = net.createServer((sock) => {
        upstreamSockets.push(sock);
        let reqBuf = '';
        sock.on('data', (chunk) => {
            if (reqBuf === null) return;
            reqBuf += chunk.toString('utf8');
            if (reqBuf.includes('\r\n\r\n')) {
                const m = reqBuf.match(/sec-websocket-key:\s*([^\r\n]+)/i);
                const accept = m
                    ? crypto.createHash('sha1').update(m[1].trim() + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
                    : '';
                reqBuf = null;
                sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
            }
        });
    });
    const clientSrv = net.createServer();
    await new Promise((r) => mockUpSrv.listen(0, '127.0.0.1', r));
    await new Promise((r) => clientSrv.listen(0, '127.0.0.1', r));
    const upPort = mockUpSrv.address().port;
    const cliPort = clientSrv.address().port;

    let acceptedCli = null;
    clientSrv.once('connection', (serverSideCliSock) => {
        acceptedCli = serverSideCliSock;
        wsProxy.proxyFirewalledWebSocket({
            clientSocket: serverSideCliSock,
            head: Buffer.alloc(0),
            req: { url: '/connect-websocket', headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } },
            lsAuth: { port: upPort, csrfToken: 'csrf-cap-test' },
            options: { upstreamProtocol: 'http:' },
            share: { token: 'cap-test-token', scope: 'chat', cascadeId: cid, mode: 'interactive' },
            evaluateRpcPermission: () => ({ allowed: true, filterSummaries: true }),
            filterTrajectoriesObj: (x) => x,
            filterSummariesObj: (x) => x,
        });
    });

    const cliSock = net.connect(cliPort, '127.0.0.1');
    try {
        let resolveHs, rejectHs, hsTid;
        const handshakePromise = new Promise((resolve, reject) => {
            hsTid = setTimeout(() => reject(new Error('WS handshake timeout')), 2000);
            resolveHs = () => { clearTimeout(hsTid); resolve(); };
            rejectHs = reject;
        });
        let resolveBlocked, blkTid;
        const blockedPromise = new Promise((resolve, reject) => {
            blkTid = setTimeout(() => reject(new Error('Expected 429 reply timeout')), 2000);
            resolveBlocked = (m) => { clearTimeout(blkTid); resolve(m); };
        });

        const parser = wsProxy.createWsFrameParser(({ opcode, payload }) => {
            if (opcode === 0x1) {
                try {
                    const parsed = JSON.parse(payload.toString('utf8'));
                    if (parsed.streamId === 's-129') resolveBlocked(parsed);
                } catch (_) {}
            }
        });
        let handshakeDone = false;
        let buf = Buffer.alloc(0);
        cliSock.on('error', rejectHs);
        cliSock.on('data', (chunk) => {
            if (!handshakeDone) {
                buf = Buffer.concat([buf, chunk]);
                const idx = buf.indexOf('\r\n\r\n');
                if (idx !== -1) {
                    handshakeDone = true;
                    const rem = buf.subarray(idx + 4);
                    if (rem.length) parser(rem);
                    resolveHs();
                }
                return;
            }
            parser(chunk);
        });

        await handshakePromise;
        for (let i = 1; i <= 129; i++) {
            const frame = wsProxy.encodeWsFrame(0x1, Buffer.from(JSON.stringify({
                type: 'start',
                streamId: `s-${i}`,
                procedure: '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories',
                payload: {},
            })), true);
            cliSock.write(frame);
        }

        const blocked = await blockedPromise;
        assert.ok(blocked, 'expected fail-closed response for 129th stream');
        assert.equal(blocked.type, 'end');
        assert.equal(blocked.statusCode, 429);
        assert.equal(blocked.error?.code, 'resource_exhausted');
    } finally {
        cliSock.destroy();
        if (acceptedCli) acceptedCli.destroy();
        for (const s of upstreamSockets) s.destroy();
        await new Promise((r) => clientSrv.close(r));
        await new Promise((r) => mockUpSrv.close(r));
    }
});

test('LAN Share Gateway auto-detects plain HTTP Language Server when upstreamProtocol is omitted (prevents WRONG_VERSION_NUMBER)', async () => {
    shareGw.clearAllSharesForTest();
    const REAL_LS_CSRF = 'auto-proto-csrf-secret';
    const ALLOWED_CID = '22222222-3333-4444-5555-666666666666';

    const mockHttpLs = http.createServer((req, res) => {
        if (req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><title>Jetski Web</title></head><body><div id="ls-http-ok">OK</div></body></html>');
            return;
        }
        if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ trajectoryId: ALLOWED_CID, proto: 'http' }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
    });
    const wsUpSockets = new Set();
    mockHttpLs.on('upgrade', (req, sock) => {
        wsUpSockets.add(sock);
        sock.on('close', () => wsUpSockets.delete(sock));
        const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key'] || '') + '258EAFA5-E945-47DA-95CA-C5AB0DC85B11'.replace('E945', 'E914')).digest('base64');
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    });
    await new Promise((r) => mockHttpLs.listen(0, '127.0.0.1', r));
    const lsPort = mockHttpLs.address().port;

    // Deliberately omit `upstreamProtocol` to mirror production startShareGateway()
    const gw = shareGw.ensureShareGatewayRunning(0, {
        allowNewInstance: true,
        host: '127.0.0.1',
        lsAuthOverride: { port: lsPort, csrfToken: REAL_LS_CSRF },
    });
    await new Promise((r) => gw.server.once('listening', r));
    const gwPort = gw.server.address().port;

    try {
        const created = shareGw.createShare({
            cascadeId: ALLOWED_CID,
            title: 'Auto Proto Chat',
            mode: 'readonly',
        }, { skipServerStart: true });
        assert.equal(created.ok, true);
        const token = created.share.token;
        const enter = await reqHttp(gwPort, 'GET', `/s/${token}`);
        assert.equal(enter.status, 302);
        const cookie = String(enter.headers['set-cookie']?.[0] || '').split(';')[0];
        assert.ok(cookie.startsWith('agy_share_sid='), 'expected session cookie');

        const pageRes = await reqHttp(gwPort, 'GET', `/c/${ALLOWED_CID}`, { Cookie: cookie });
        assert.equal(pageRes.status, 200, `Expected HTTP 200 without WRONG_VERSION_NUMBER, got ${pageRes.status}: ${pageRes.body}`);
        assert.ok(pageRes.body.includes('ls-http-ok'));
        assert.ok(pageRes.body.includes('Auto Proto Chat - Antigravity'));

        const rpcRes = await reqHttp(
            gwPort,
            'POST',
            '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
            { Cookie: cookie, 'Content-Type': 'application/json' },
            JSON.stringify({ cascadeId: ALLOWED_CID })
        );
        assert.equal(rpcRes.status, 200);
        assert.ok(rpcRes.body.includes(ALLOWED_CID));

        // Verify /connect-websocket upgrade auto-detects HTTP without WRONG_VERSION_NUMBER
        const wsRes = await new Promise((resolve, reject) => {
            const wsKey = crypto.randomBytes(16).toString('base64');
            const s = net.connect(gwPort, '127.0.0.1', () => {
                s.write(
                    `GET /connect-websocket HTTP/1.1\r\n` +
                    `Host: 127.0.0.1:${gwPort}\r\n` +
                    `Origin: http://127.0.0.1:${gwPort}\r\n` +
                    `Upgrade: websocket\r\n` +
                    `Connection: Upgrade\r\n` +
                    `Sec-WebSocket-Key: ${wsKey}\r\n` +
                    `Sec-WebSocket-Version: 13\r\n` +
                    `Cookie: ${cookie}\r\n\r\n`
                );
            });
            let buf = '';
            s.setTimeout(2000, () => { s.destroy(); reject(new Error('WS upgrade timeout')); });
            s.on('error', reject);
            s.on('data', (d) => {
                buf += d.toString('utf8');
                if (buf.includes('\r\n\r\n')) {
                    s.destroy();
                    resolve(buf);
                }
            });
        });
        assert.ok(wsRes.startsWith('HTTP/1.1 101'), `Expected WS 101 Switching Protocols, got: ${wsRes.slice(0, 80)}`);

        // Also verify ls_rpc.callLanguageServerRpc auto-falls back to HTTP when protocol omitted
        const lsRpc = require('../bin/lib/patch/router/ls_rpc.js');
        const directRpc = await lsRpc.callLanguageServerRpc('GetCascadeTrajectory', { cascadeId: ALLOWED_CID }, {
            port: lsPort,
            csrf: REAL_LS_CSRF,
        });
        assert.equal(directRpc.ok, true, `Expected ls_rpc auto HTTP fallback to succeed, got: ${JSON.stringify(directRpc)}`);
    } finally {
        for (const s of wsUpSockets) s.destroy();
        shareGw.clearAllSharesForTest();
        await new Promise((r) => mockHttpLs.close(r));
    }
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const net = require('net');

const shareGw = require('../bin/lib/patch/router/share_gateway.js');
const wsProxy = require('../bin/lib/patch/router/ws_proxy.js');

function reqHttp(port, method, reqPath, headers = {}, body = null, extra = {}) {
    return new Promise((resolve, reject) => {
        const opts = { hostname: '127.0.0.1', port, path: reqPath, method, headers: { ...headers }, ...extra };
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
        assert.equal((await reqHttp(gwPort, 'GET', '/api/share/list', { Cookie: fullCookie })).status, 403);
    } finally {
        shareGw.clearAllSharesForTest();
        gw.server.close();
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
            const lines = [
                `GET ${reqPath} HTTP/1.1`,
                `Host: 127.0.0.1:${port}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Key: ${key}`,
                'Sec-WebSocket-Version: 13',
            ];
            for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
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
        gw.server.close();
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
        gw.server.close();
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
        gw.server.close();
        mockLs.close();
    }
});

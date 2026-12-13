'use strict';

/**
 * Zero-dependency RFC 6455 WebSocket Frame Codec & JSON RPC Firewall Proxy.
 *
 * Allows Antigravity's multiplexed WebSocket ConnectRPC transport to run in
 * Single-Chat Guest sessions (eliminating Chrome's 6-connection HTTP/1.1 pool
 * starvation) while enforcing protocol-level RPC allowlisting, UUID scoping,
 * per-guest permissions, and server-side CSRF injection on every WS frame.
 */

const crypto = require('crypto');
const net = require('net');
const tls = require('tls');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_TRACKED_STREAMS = 128;

function encodeWsFrame(opcode, payloadBuf, masked = false) {
    const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
    const len = payload.length;
    let hdrLen = 2;
    if (len >= 126 && len < 65536) hdrLen += 2;
    else if (len >= 65536) hdrLen += 8;
    const maskKey = masked ? crypto.randomBytes(4) : null;
    if (masked) hdrLen += 4;

    const out = Buffer.allocUnsafe(hdrLen + len);
    out[0] = 0x80 | (opcode & 0x0f); // FIN=1
    let off = 2;
    const maskBit = masked ? 0x80 : 0x00;
    if (len < 126) {
        out[1] = maskBit | len;
    } else if (len < 65536) {
        out[1] = maskBit | 126;
        out.writeUInt16BE(len, 2);
        off = 4;
    } else {
        out[1] = maskBit | 127;
        out.writeBigUInt64BE(BigInt(len), 2);
        off = 10;
    }
    if (masked && maskKey) {
        maskKey.copy(out, off);
        off += 4;
        for (let i = 0; i < len; i++) {
            out[off + i] = payload[i] ^ maskKey[i & 3];
        }
    } else {
        payload.copy(out, off);
    }
    return out;
}

function createWsFrameParser(onMessage, opts = {}) {
    const requireMasked = Boolean(opts.requireMasked);
    const queue = [];
    let avail = 0;
    let fragOpcode = 0;
    let fragChunks = [];
    let fragBytes = 0;

    const compactFront = (need) => {
        if (queue.length === 0) return null;
        if (queue[0].length >= need) return queue[0];
        const merged = Buffer.concat(queue, avail);
        queue.length = 0;
        queue.push(merged);
        return merged;
    };

    const peekAt = (idx) => {
        const front = compactFront(idx + 1);
        return front[idx];
    };

    const readU16BE = (off) => {
        const front = compactFront(off + 2);
        return front.readUInt16BE(off);
    };

    const readBigU64BE = (off) => {
        const front = compactFront(off + 8);
        return front.readBigUInt64BE(off);
    };

    const takeBytes = (skip, count) => {
        const total = skip + count;
        const front = compactFront(total);
        const copy = count > 0 ? Buffer.from(front.subarray(skip, total)) : Buffer.alloc(0);
        if (total === front.length) {
            queue.shift();
        } else {
            queue[0] = front.subarray(total);
        }
        avail -= total;
        return copy;
    };

    return function push(chunk) {
        if (!chunk || chunk.length === 0) return;
        queue.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        avail += chunk.length;
        while (avail >= 2) {
            const b0 = peekAt(0);
            const b1 = peekAt(1);
            const fin = (b0 & 0x80) !== 0;
            const rsv = b0 & 0x70;
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let off = 2;

            if (rsv !== 0) {
                throw new Error('Non-zero WebSocket RSV bits not allowed');
            }
            if (requireMasked && !masked) {
                throw new Error('Unmasked client WebSocket frame');
            }
            const isControl = opcode >= 0x8;
            if (isControl) {
                if (!fin) throw new Error('Fragmented WebSocket control frame');
                if (opcode !== 0x8 && opcode !== 0x9 && opcode !== 0xa) {
                    throw new Error('Unsupported WebSocket control opcode');
                }
                if (len >= 126) throw new Error('WebSocket control frame exceeds 125 bytes');
            } else if (opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) {
                throw new Error('Unsupported WebSocket data opcode');
            }

            if (len === 126) {
                if (avail < 4) return;
                len = readU16BE(2);
                off = 4;
            } else if (len === 127) {
                if (avail < 10) return;
                const big = readBigU64BE(2);
                if (big > BigInt(MAX_WS_FRAME_BYTES)) {
                    throw new Error('WebSocket frame exceeds max size');
                }
                len = Number(big);
                off = 10;
            }
            if (len > MAX_WS_FRAME_BYTES) {
                throw new Error('WebSocket frame exceeds max size');
            }
            const maskLen = masked ? 4 : 0;
            if (avail < off + maskLen + len) return;

            let payload;
            if (masked) {
                const rawMaskAndPayload = takeBytes(off, maskLen + len);
                const maskKey = rawMaskAndPayload.subarray(0, 4);
                const unmasked = Buffer.allocUnsafe(len);
                for (let i = 0; i < len; i++) unmasked[i] = rawMaskAndPayload[4 + i] ^ maskKey[i & 3];
                payload = unmasked;
            } else {
                payload = takeBytes(off, len);
            }

            // Control frames (ping=0x9, pong=0xa, close=0x8) are never fragmented
            if (opcode >= 0x8) {
                onMessage({ opcode, payload });
                continue;
            }
            if (opcode !== 0) {
                if (fragOpcode !== 0) {
                    throw new Error('Unexpected new data frame during active WebSocket fragment');
                }
                fragOpcode = opcode;
                fragChunks = [payload];
                fragBytes = payload.length;
            } else {
                if (fragOpcode === 0) {
                    throw new Error('Orphan WebSocket continuation frame');
                }
                fragBytes += payload.length;
                if (fragBytes > MAX_WS_FRAME_BYTES) {
                    throw new Error('Fragmented WebSocket message exceeds max size');
                }
                fragChunks.push(payload);
            }
            if (fin) {
                const full = fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks);
                const op = fragOpcode || opcode || 0x1;
                fragOpcode = 0;
                fragChunks = [];
                fragBytes = 0;
                onMessage({ opcode: op, payload: full });
            }
        }
    };
}

function computeWsAccept(key) {
    return crypto.createHash('sha1').update(String(key || '') + WS_GUID).digest('base64');
}

function proxyFirewalledWebSocket({ req, clientSocket, head, lsAuth, share, options = {}, evaluateRpcPermission, filterTrajectoriesObj, filterSummariesObj, logTraffic, onOpen, onClose }) {
    const wsKey = req.headers['sec-websocket-key'];
    if (!wsKey) {
        clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
        return;
    }

    const upProto = options.upstreamProtocol || 'https:';
    const rawUrl = req.url || '/';
    const upPath = lsAuth.csrfToken && rawUrl.includes('guest-proxy-session')
        ? rawUrl.replace(/guest-proxy-session/g, encodeURIComponent(lsAuth.csrfToken))
        : rawUrl;

    const upSock = upProto === 'http:'
        ? net.connect({ host: '127.0.0.1', port: lsAuth.port })
        : tls.connect({ host: '127.0.0.1', port: lsAuth.port, rejectUnauthorized: false });

    const upKey = crypto.randomBytes(16).toString('base64');
    const filteredStreams = new Map();
    const filteredSummaryStreams = new Map();
    const silentStreams = new Set();
    let upHandshakeDone = false;
    let upHdrBuf = Buffer.alloc(0);
    let closed = false;
    let expiryTimer = null;

    const hasStreamId = (sid) => sid !== undefined && sid !== null && sid !== '';
    const pruneCancelled = (map) => {
        const now = Date.now();
        for (const [k, meta] of map.entries()) {
            if (meta && meta.cancelledAt && (now - meta.cancelledAt) > 30000) {
                map.delete(k);
            }
        }
    };

    const cleanup = () => {
        if (closed) return;
        closed = true;
        if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
        filteredStreams.clear();
        filteredSummaryStreams.clear();
        silentStreams.clear();
        if (share.wsSockets) share.wsSockets.delete(clientSocket);
        if (typeof onClose === 'function') { try { onClose(clientSocket); } catch (_) {} }
        try { clientSocket.destroy(); } catch (_) {}
        try { upSock.destroy(); } catch (_) {}
    };

    if (share.wsSockets) share.wsSockets.add(clientSocket);
    if (share.expiresAt > 0) {
        const rem = share.expiresAt - Date.now();
        if (rem <= 0 || share.revoked) {
            try { clientSocket.write(encodeWsFrame(0x8, Buffer.from([0x03, 0xf0]), false)); } catch (_) {}
            cleanup();
            return;
        }
        expiryTimer = setTimeout(() => {
            sendToClient(0x8, Buffer.from([0x03, 0xf0]));
            cleanup();
        }, Math.min(rem, 2147483647));
        if (expiryTimer.unref) expiryTimer.unref();
    }

    const sendToClient = (opcode, payload) => {
        if (closed || clientSocket.destroyed) return;
        try { clientSocket.write(encodeWsFrame(opcode, payload, false)); } catch (_) {}
    };
    const sendToUpstream = (opcode, payload) => {
        if (closed || upSock.destroyed) return;
        try { upSock.write(encodeWsFrame(opcode, payload, true)); } catch (_) {}
    };

    const clientParser = createWsFrameParser(({ opcode, payload }) => {
        if (share.revoked || (share.expiresAt > 0 && Date.now() >= share.expiresAt)) {
            sendToClient(0x8, Buffer.from([0x03, 0xf0])); // 1008 Policy Violation
            cleanup();
            return;
        }
        if (opcode === 0x8) { sendToUpstream(0x8, payload); cleanup(); return; }
        if (opcode === 0x9) { sendToClient(0xa, payload); return; }
        if (opcode === 0xa) return;

        // Only text JSON RPC frames are allowed on guest RPC WebSocket
        if (opcode !== 0x1) {
            return;
        }
        let msg;
        try {
            msg = JSON.parse(payload.toString('utf8'));
        } catch (_) {
            return;
        }
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'ping' || msg.type === 'cancel') {
            if (msg.type === 'cancel' && hasStreamId(msg.streamId)) {
                // Keep filtered stream entries marked cancelled until upstream 'end' or socket close so in-flight LS frames stay filtered
                const fRec = filteredStreams.get(msg.streamId);
                if (fRec) fRec.cancelledAt = Date.now();
                const sRec = filteredSummaryStreams.get(msg.streamId);
                if (sRec) sRec.cancelledAt = Date.now();
                if (silentStreams.has(msg.streamId)) {
                    silentStreams.delete(msg.streamId);
                    return;
                }
            }
            sendToUpstream(0x1, Buffer.from(JSON.stringify(msg), 'utf8'));
            return;
        }

        if (msg.type === 'start') {
            const proc = String(msg.procedure || '');
            if (
                !proc ||
                proc.includes('%') ||
                proc.includes('..') ||
                proc.includes('\\') ||
                /[\s\r\n\0]/.test(proc)
            ) {
                sendToClient(0x1, Buffer.from(JSON.stringify({
                    streamId: msg.streamId,
                    type: 'end',
                    statusCode: 403,
                    error: { code: 'permission_denied', message: 'Invalid RPC procedure path' },
                }), 'utf8'));
                return;
            }
            const bodyStr = msg.payload !== undefined ? JSON.stringify(msg.payload) : '';
            const decision = evaluateRpcPermission(proc, Buffer.from(bodyStr, 'utf8'), share);
            if (!decision.allowed) {
                if (logTraffic) {
                    logTraffic(`[SHARE_WS_BLOCK] token=...${share.token.slice(-6)} proc=${proc} reason=${decision.reason}`);
                }
                sendToClient(0x1, Buffer.from(JSON.stringify({
                    streamId: msg.streamId,
                    type: 'end',
                    statusCode: decision.status || 403,
                    error: { code: 'permission_denied', message: `Blocked by share policy (${decision.reason})` },
                }), 'utf8'));
                return;
            }
            if (decision.emptySafeResponse) {
                sendToClient(0x1, Buffer.from(JSON.stringify({
                    streamId: msg.streamId,
                    type: 'data',
                    payload: {},
                }), 'utf8'));
                if (msg.stream) {
                    if (hasStreamId(msg.streamId) && silentStreams.size < MAX_TRACKED_STREAMS) silentStreams.add(msg.streamId);
                } else {
                    sendToClient(0x1, Buffer.from(JSON.stringify({
                        streamId: msg.streamId,
                        type: 'end',
                        statusCode: 200,
                    }), 'utf8'));
                }
                return;
            }
            if (decision.filterList && filteredStreams.size >= MAX_TRACKED_STREAMS) pruneCancelled(filteredStreams);
            if (decision.filterSummaries && filteredSummaryStreams.size >= MAX_TRACKED_STREAMS) pruneCancelled(filteredSummaryStreams);
            if ((decision.filterList && filteredStreams.size >= MAX_TRACKED_STREAMS)
                || (decision.filterSummaries && filteredSummaryStreams.size >= MAX_TRACKED_STREAMS)) {
                sendToClient(0x1, Buffer.from(JSON.stringify({
                    streamId: msg.streamId,
                    type: 'end',
                    statusCode: 429,
                    error: { code: 'resource_exhausted', message: 'Too many concurrent filtered streams on guest session' },
                }), 'utf8'));
                return;
            }
            if (decision.filterList && hasStreamId(msg.streamId)) {
                filteredStreams.set(msg.streamId, { cancelledAt: 0 });
            }
            if (decision.filterSummaries && hasStreamId(msg.streamId)) {
                filteredSummaryStreams.set(msg.streamId, { cancelledAt: 0 });
            }
            // Inject real LS CSRF token server-side inside the JSON RPC headers and scrub spoofable headers
            const nextHeaders = {};
            if (msg.headers && typeof msg.headers === 'object') {
                for (const [hk, hv] of Object.entries(msg.headers)) {
                    const lk = String(hk).toLowerCase();
                    if (share.scope !== 'full' && (lk === 'cookie' || lk === 'authorization' || lk === 'host' || lk === 'origin' || lk === 'x-forwarded-for')) {
                        continue;
                    }
                    nextHeaders[hk] = hv;
                }
            }
            if (lsAuth.csrfToken) {
                const curCsrf = Array.isArray(nextHeaders['x-codeium-csrf-token']) ? nextHeaders['x-codeium-csrf-token'][0] : '';
                if (share.scope !== 'full' || !curCsrf || curCsrf === 'guest-proxy-session') {
                    nextHeaders['x-codeium-csrf-token'] = [lsAuth.csrfToken];
                }
            }
            const rewritten = { ...msg, headers: nextHeaders };
            sendToUpstream(0x1, Buffer.from(JSON.stringify(rewritten), 'utf8'));
            return;
        }
    }, { requireMasked: true });

    const upstreamParser = createWsFrameParser(({ opcode, payload }) => {
        if (share.revoked || (share.expiresAt > 0 && Date.now() >= share.expiresAt)) {
            sendToClient(0x8, Buffer.from([0x03, 0xf0]));
            cleanup();
            return;
        }
        if (opcode === 0x8) { sendToClient(0x8, payload); cleanup(); return; }
        if (opcode === 0x9) { sendToUpstream(0xa, payload); return; }
        if (opcode === 0xa) return;

        if (opcode === 0x1 && (filteredStreams.size > 0 || filteredSummaryStreams.size > 0)) {
            let msg;
            try {
                msg = JSON.parse(payload.toString('utf8'));
            } catch (_) {
                // Fail-closed: never forward unparsed text frames while filtered guest streams are active
                return;
            }
            if (msg && hasStreamId(msg.streamId) && filteredStreams.has(msg.streamId)) {
                if (msg.type === 'data' && msg.payload && typeof filterTrajectoriesObj === 'function') {
                    msg.payload = filterTrajectoriesObj(msg.payload, share.cascadeId);
                    sendToClient(0x1, Buffer.from(JSON.stringify(msg), 'utf8'));
                    return;
                }
                if (msg.type === 'end') {
                    filteredStreams.delete(msg.streamId);
                }
            } else if (msg && hasStreamId(msg.streamId) && filteredSummaryStreams.has(msg.streamId)) {
                if (msg.type === 'data' && msg.payload && typeof filterSummariesObj === 'function') {
                    msg.payload = filterSummariesObj(msg.payload, share.cascadeId, Boolean(share.allowFiles));
                    sendToClient(0x1, Buffer.from(JSON.stringify(msg), 'utf8'));
                    return;
                }
                if (msg.type === 'end') {
                    filteredSummaryStreams.delete(msg.streamId);
                }
            }
        }
        sendToClient(opcode, payload);
    });

    const onUpConnect = () => {
        const subproto = req.headers['sec-websocket-protocol'];
        const lines = [
            `GET ${upPath} HTTP/1.1`,
            `Host: 127.0.0.1:${lsAuth.port}`,
            `Origin: ${upProto}//127.0.0.1:${lsAuth.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${upKey}`,
            'Sec-WebSocket-Version: 13',
        ];
        if (subproto) {
            const safeSub = String(subproto).replace(/[\r\n\0]/g, '').trim();
            if (safeSub) lines.push(`Sec-WebSocket-Protocol: ${safeSub}`);
        }
        if (lsAuth.csrfToken) lines.push(`x-codeium-csrf-token: ${lsAuth.csrfToken}`);
        lines.push('', '');
        upSock.write(lines.join('\r\n'));
    };

    if (upProto === 'http:') upSock.once('connect', onUpConnect);
    else upSock.once('secureConnect', onUpConnect);

    upSock.on('data', (chunk) => {
        if (closed) return;
        if (!upHandshakeDone) {
            upHdrBuf = Buffer.concat([upHdrBuf, chunk]);
            const idx = upHdrBuf.indexOf('\r\n\r\n');
            if (idx === -1) {
                if (upHdrBuf.length > 16384) cleanup();
                return;
            }
            const hdrText = upHdrBuf.subarray(0, idx).toString('latin1');
            const rest = upHdrBuf.subarray(idx + 4);
            upHdrBuf = Buffer.alloc(0);
            if (!/^HTTP\/1\.[01]\s+101\b/i.test(hdrText)) {
                clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
                cleanup();
                return;
            }
            upHandshakeDone = true;
            if (typeof onOpen === 'function') { try { onOpen(clientSocket); } catch (_) {} }
            const respLines = [
                'HTTP/1.1 101 Switching Protocols',
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Accept: ${computeWsAccept(wsKey)}`,
            ];
            const protoMatch = hdrText.match(/^sec-websocket-protocol:\s*(.+)$/im);
            if (protoMatch) respLines.push(`Sec-WebSocket-Protocol: ${protoMatch[1].trim()}`);
            respLines.push('', '');
            clientSocket.write(respLines.join('\r\n'));

            if (head && head.length > 0) {
                try { clientParser(head); } catch (_) { cleanup(); return; }
            }
            if (rest.length > 0) {
                try { upstreamParser(rest); } catch (_) { cleanup(); return; }
            }
            return;
        }
        try { upstreamParser(chunk); } catch (_) { cleanup(); }
    });

    clientSocket.on('data', (chunk) => {
        if (closed || !upHandshakeDone) return;
        try { clientParser(chunk); } catch (_) { cleanup(); }
    });

    upSock.on('error', cleanup);
    upSock.on('end', cleanup);
    upSock.on('close', cleanup);
    clientSocket.on('error', cleanup);
    clientSocket.on('end', cleanup);
    clientSocket.on('close', cleanup);
}

module.exports = {
    encodeWsFrame,
    createWsFrameParser,
    computeWsAccept,
    proxyFirewalledWebSocket,
};

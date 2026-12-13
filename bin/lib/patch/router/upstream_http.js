// Multi-Account Router: Shared Upstream HTTP/2 Go Egress & Compression Helper
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { getProxyUrl, getProxyAgentForAccount } = require('./proxy_agent.js');
const { ensureGoEgress, openGoEgressRequestSync } = require('./go_egress.js');

const { decodeCompressedBuffer, createDecompressStream } = require('./stream_helpers.js');

function decodeUpstreamBuffer(rawBuf, contentEncoding = '') {
    return decodeCompressedBuffer(rawBuf, contentEncoding);
}

function openDirectOrNodeRequest(opts, callback) {
    const isHttp = opts.protocol === 'http:';
    const transport = isHttp ? http : https;
    const reqOpts = {
        hostname: opts.hostname,
        port: opts.port || (isHttp ? 80 : 443),
        path: opts.path,
        method: opts.method || 'GET',
        headers: opts.headers || {},
        ...(typeof opts.timeout === 'number' ? { timeout: opts.timeout } : {}),
    };
    if (opts.agent !== undefined) {
        if (opts.agent) reqOpts.agent = opts.agent;
    } else if (!isHttp && opts.useProxyAgent !== false) {
        const ag = getProxyAgentForAccount(opts.accountKey || 'default');
        if (ag) reqOpts.agent = ag;
    }
    return transport.request(reqOpts, callback);
}

function openUpstreamRequestSync(opts, callback) {
    const canUseGo = opts.useGoEgress !== false && opts.protocol !== 'http:';
    if (canUseGo) {
        const proxyUrl = opts.proxyUrl !== undefined ? opts.proxyUrl : (opts.useProxyAgent === false ? '' : (getProxyUrl() || ''));
        const goReq = openGoEgressRequestSync({
            ...opts,
            proxyUrl,
        }, callback);
        if (goReq) return goReq;
    }
    return openDirectOrNodeRequest(opts, callback);
}

async function bufferedUpstreamRequest(opts) {
    const canUseGo = opts.useGoEgress !== false && opts.protocol !== 'http:';
    if (canUseGo) {
        await ensureGoEgress().catch(() => null);
    }

    const bodyBuf = opts.body == null
        ? null
        : (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body), 'utf8'));

    const headers = { ...(opts.headers || {}) };
    const hasAcceptEncoding = Object.keys(headers).some(k => k.toLowerCase() === 'accept-encoding');
    if (!hasAcceptEncoding) headers['Accept-Encoding'] = 'gzip';
    if (bodyBuf && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
        headers['Content-Length'] = Buffer.byteLength(bodyBuf);
    }

    return new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            resolve(res);
        };

        const req = openUpstreamRequestSync({
            ...opts,
            headers,
        }, (res) => {
            const maxBytes = opts.maxResponseBytes || (8 * 1024 * 1024);
            const maxRawCap = Math.max(maxBytes * 4, 8 * 1024 * 1024);
            const resHdrs = res.headers || {};
            const enc = String(resHdrs['content-encoding'] || '').toLowerCase().trim();
            const decomp = enc && enc !== 'identity' ? createDecompressStream(enc, { syncFlush: false }) : null;
            const chunks = [];
            let total = 0;
            let rawTotal = 0;
            let resEnded = false;

            const pushDecoded = (buf) => {
                if (total >= maxBytes) return;
                const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''), 'utf8');
                const rem = maxBytes - total;
                const slice = b.length > rem ? b.subarray(0, rem) : b;
                chunks.push(slice);
                total += slice.length;
            };

            const finalizeOk = () => {
                if (decomp) { try { decomp.destroy(); } catch (_) {} }
                const decoded = Buffer.concat(chunks);
                finish({
                    ok: true,
                    statusCode: Number(res.statusCode || 0),
                    headers: resHdrs,
                    rawBody: decoded,
                    text: decoded.toString('utf8'),
                    error: '',
                });
            };

            if (decomp) {
                decomp.on('data', pushDecoded);
                decomp.on('end', finalizeOk);
                decomp.on('close', finalizeOk);
                decomp.on('error', (err) => {
                    if (chunks.length > 0) finalizeOk();
                    else finish({ ok: false, statusCode: Number(res.statusCode || 0), headers: resHdrs, rawBody: Buffer.alloc(0), text: '', error: err?.message || 'decompress error' });
                });
            }

            res.on('data', (c) => {
                const bufChunk = Buffer.isBuffer(c) ? c : Buffer.from(String(c || ''), 'utf8');
                rawTotal += bufChunk.length;
                if (decomp) {
                    if (rawTotal <= maxRawCap && total < maxBytes) {
                        try { decomp.write(bufChunk); } catch (_) {}
                    } else {
                        try { decomp.end(); } catch (_) {}
                    }
                    return;
                }
                pushDecoded(bufChunk);
            });
            res.on('error', (err) => {
                if (decomp && resEnded) return;
                if (decomp) { try { decomp.destroy(); } catch (_) {} }
                finish({ ok: false, statusCode: 0, headers: {}, rawBody: Buffer.alloc(0), text: '', error: err?.message || 'response error' });
            });
            res.on('end', () => {
                resEnded = true;
                if (decomp) {
                    try { decomp.end(); } catch (_) { finalizeOk(); }
                } else {
                    finalizeOk();
                }
            });
            res.once('close', () => {
                if (settled) return;
                if (decomp && resEnded) return;
                if (decomp) { try { decomp.destroy(); } catch (_) {} }
                finish({ ok: false, statusCode: Number(res.statusCode || 0), headers: resHdrs, rawBody: Buffer.alloc(0), text: '', error: 'response closed prematurely' });
            });
        });

        req.on('timeout', () => {
            try { req.destroy(new Error('timeout')); } catch (_) {}
        });
        req.on('error', (err) => {
            finish({ ok: false, statusCode: 0, headers: {}, rawBody: Buffer.alloc(0), text: '', error: err?.message || 'network error' });
        });

        if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
        req.end();
    });
}

module.exports = {
    decodeUpstreamBuffer,
    openUpstreamRequestSync,
    bufferedUpstreamRequest,
};

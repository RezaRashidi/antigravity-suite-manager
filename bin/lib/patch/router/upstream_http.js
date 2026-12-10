// Multi-Account Router: Shared Upstream HTTP/2 Go Egress & Compression Helper
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { getProxyUrl, getProxyAgentForAccount } = require('./proxy_agent.js');
const { ensureGoEgress, openGoEgressRequestSync } = require('./go_egress.js');

function decodeUpstreamBuffer(rawBuf, contentEncoding = '') {
    if (!Buffer.isBuffer(rawBuf) || rawBuf.length === 0) return rawBuf;
    const enc = String(contentEncoding || '').toLowerCase().trim();
    if (enc === 'gzip' || enc === 'x-gzip') {
        try { return zlib.gunzipSync(rawBuf); } catch (_) { return rawBuf; }
    }
    if (enc === 'deflate') {
        try { return zlib.inflateSync(rawBuf); } catch (_) { return rawBuf; }
    }
    if (enc === 'br' && typeof zlib.brotliDecompressSync === 'function') {
        try { return zlib.brotliDecompressSync(rawBuf); } catch (_) { return rawBuf; }
    }
    return rawBuf;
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
            const chunks = [];
            let total = 0;
            const maxBytes = opts.maxResponseBytes || (8 * 1024 * 1024);
            res.on('data', (c) => {
                if (total < maxBytes) {
                    const bufChunk = Buffer.isBuffer(c) ? c : Buffer.from(String(c || ''), 'utf8');
                    chunks.push(bufChunk);
                    total += bufChunk.length;
                }
            });
            res.on('error', (err) => {
                finish({ ok: false, statusCode: 0, headers: {}, rawBody: Buffer.alloc(0), text: '', error: err?.message || 'response error' });
            });
            res.on('end', () => {
                const rawBuf = Buffer.concat(chunks);
                const resHdrs = res.headers || {};
                const decoded = decodeUpstreamBuffer(rawBuf, resHdrs['content-encoding']);
                finish({
                    ok: true,
                    statusCode: Number(res.statusCode || 0),
                    headers: resHdrs,
                    rawBody: decoded,
                    text: decoded.toString('utf8'),
                    error: '',
                });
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

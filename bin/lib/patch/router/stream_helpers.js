'use strict';
/**
 * Shared HTTP stream decoding, zlib decompression, and lifecycle helpers for router modules.
 */
const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');

function normalizeEncoding(contentEncoding = '') {
    return String(contentEncoding || '').toLowerCase().trim();
}

function createDecompressStream(contentEncoding = '', opts = {}) {
    const enc = normalizeEncoding(contentEncoding);
    const syncFlush = opts.syncFlush !== false;
    if (enc.includes('gzip')) {
        return syncFlush ? zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH }) : zlib.createGunzip();
    }
    if (enc.includes('deflate')) {
        return syncFlush ? zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH }) : zlib.createInflate();
    }
    if (enc.includes('br') && typeof zlib.createBrotliDecompress === 'function') {
        return zlib.createBrotliDecompress();
    }
    return null;
}

function decodeCompressedBuffer(rawBuf, contentEncoding = '') {
    if (!Buffer.isBuffer(rawBuf) || rawBuf.length === 0) return rawBuf;
    const enc = normalizeEncoding(contentEncoding);
    if (enc === 'gzip' || enc === 'x-gzip' || enc.includes('gzip')) {
        try { return zlib.gunzipSync(rawBuf); } catch (_) { return rawBuf; }
    }
    if (enc === 'deflate' || enc.includes('deflate')) {
        try { return zlib.inflateSync(rawBuf); } catch (_) { return rawBuf; }
    }
    if ((enc === 'br' || enc.includes('br')) && typeof zlib.brotliDecompressSync === 'function') {
        try { return zlib.brotliDecompressSync(rawBuf); } catch (_) { return rawBuf; }
    }
    return rawBuf;
}

/**
 * Buffer a readable HTTP response stream and decompress gzip/deflate/br BEFORE
 * enforcing the decoded text cap, preventing truncated compressed bytes from leaking.
 */
function bufferStreamDecoded(stream, limitOrOpts = {}) {
    const limit = typeof limitOrOpts === 'number'
        ? limitOrOpts
        : (Number(limitOrOpts?.limit) || 512 * 1024);
    const maxRawBytes = (typeof limitOrOpts === 'object' && Number(limitOrOpts?.maxRawBytes))
        ? Number(limitOrOpts.maxRawBytes)
        : Math.max(limit * 4, 8 * 1024 * 1024);

    return new Promise((resolve) => {
        if (!stream || typeof stream.on !== 'function') {
            return resolve('');
        }
        const enc = normalizeEncoding(stream?.headers?.['content-encoding']);
        const decomp = enc && enc !== 'identity' ? createDecompressStream(enc, { syncFlush: false }) : null;
        const decoder = new StringDecoder('utf8');
        let text = '';
        let decodedBytes = 0;
        let rawBytes = 0;
        let streamEnded = false;
        let settled = false;
        let sawBinaryFallback = false;
        const rawFallbackChunks = [];
        let rawFallbackBytes = 0;

        const appendDecoded = (buf) => {
            if (settled || decodedBytes >= limit) return;
            const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''), 'utf8');
            const remaining = limit - decodedBytes;
            const slice = b.length > remaining ? b.subarray(0, remaining) : b;
            decodedBytes += slice.length;
            text += decoder.write(slice);
        };

        const finish = (fromDecompError = false) => {
            if (settled) return;
            settled = true;
            try { text += decoder.end(); } catch (_) {}
            if (fromDecompError && !text && rawFallbackChunks.length > 0 && !sawBinaryFallback) {
                const rawHead = Buffer.concat(rawFallbackChunks);
                // Only fall back to raw bytes if they look like plain UTF-8 text rather than binary zlib garbage.
                const hasNul = rawHead.includes(0);
                if (!hasNul) {
                    text = rawHead.toString('utf8').slice(0, limit);
                }
            }
            if (decomp) {
                try { decomp.destroy(); } catch (_) {}
            }
            resolve(text);
        };

        if (decomp) {
            decomp.on('data', (decChunk) => {
                appendDecoded(decChunk);
            });
            decomp.on('end', () => finish(false));
            decomp.on('close', () => finish(false));
            decomp.on('error', () => {
                sawBinaryFallback = decodedBytes === 0 && rawFallbackChunks.length > 0 && (rawFallbackChunks[0][0] === 0x1f || rawFallbackChunks[0][0] === 0x78);
                finish(true);
            });
        }

        stream.on('data', (c) => {
            if (settled) return;
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c || ''), 'utf8');
            rawBytes += buf.length;
            if (decomp) {
                if (rawFallbackBytes < 4096) {
                    const take = buf.subarray(0, 4096 - rawFallbackBytes);
                    rawFallbackChunks.push(take);
                    rawFallbackBytes += take.length;
                }
                if (rawBytes <= maxRawBytes && decodedBytes < limit) {
                    try { decomp.write(buf); } catch (_) {}
                } else {
                    try { decomp.end(); } catch (_) {}
                }
                return;
            }
            appendDecoded(buf);
        });

        stream.on('end', () => {
            streamEnded = true;
            if (decomp) {
                try { decomp.end(); } catch (_) { finish(false); }
            } else {
                finish(false);
            }
        });

        stream.on('error', () => {
            if (decomp && streamEnded) return;
            finish(false);
        });

        stream.on('close', () => {
            if (settled) return;
            if (decomp && streamEnded) return;
            finish(false);
        });
    });
}

module.exports = {
    createDecompressStream,
    decodeCompressedBuffer,
    bufferStreamDecoded,
};

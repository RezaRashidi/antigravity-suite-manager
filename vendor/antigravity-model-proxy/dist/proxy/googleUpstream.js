"use strict";
/**
 * Google upstream / multi-account forwarding bridge and fileData attachment resolver.
 */
const http = require("http");
const https = require("https");
const { getProxyAgent } = require("./proxyAgent");
const { readSafeLocalFileUri } = require("./translators/utils");
const { log, logProxyDebug, tryLogProxyError, extractProxyReqModel } = require("./proxyLog");

const MULTI_ACCOUNT_PORT = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
let _multiAccountAvailable = null;
let _lastMultiAccountCheck = 0;
let _healthCheckInFlight = false;

function isMultiAccountAvailable() {
    const ttl = _multiAccountAvailable === true ? 15000 : 300;
    if (_multiAccountAvailable !== null && Date.now() - _lastMultiAccountCheck < ttl) {
        return _multiAccountAvailable;
    }
    if (!_healthCheckInFlight) {
        _healthCheckInFlight = true;
        _lastMultiAccountCheck = Date.now();
        let settled = false;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            _healthCheckInFlight = false;
            _multiAccountAvailable = ok;
            _lastMultiAccountCheck = Date.now();
        };
        try {
            const testReq = http.request(
                { hostname: "127.0.0.1", port: MULTI_ACCOUNT_PORT, path: "/healthz", method: "GET", timeout: 250 },
                (testRes) => {
                    testRes.on("error", () => finish(false));
                    testRes.once("close", () => finish(false));
                    testRes.on("end", () => finish(testRes.statusCode === 200));
                    try { testRes.resume(); } catch (_) {}
                }
            );
            testReq.on("error", () => finish(false));
            testReq.on("timeout", () => { try { testReq.destroy(); } catch (_) {} finish(false); });
            testReq.end();
        } catch (_) {
            finish(false);
        }
    }
    return _multiAccountAvailable ?? true;
}

function checkMultiAccountNow() {
    if (_multiAccountAvailable === true && Date.now() - _lastMultiAccountCheck < 15000) {
        return Promise.resolve(true);
    }
    return new Promise((resolve) => {
        _lastMultiAccountCheck = Date.now();
        let done = false;
        const finish = (ok) => {
            if (done) return;
            done = true;
            _multiAccountAvailable = ok;
            resolve(ok);
        };
        try {
            const testReq = http.request(
                { hostname: "127.0.0.1", port: MULTI_ACCOUNT_PORT, path: "/healthz", method: "GET", timeout: 150 },
                (testRes) => {
                    testRes.on("error", () => finish(false));
                    testRes.once("close", () => finish(false));
                    testRes.on("end", () => finish(testRes.statusCode === 200));
                    try { testRes.resume(); } catch (_) {}
                }
            );
            testReq.on("error", () => finish(false));
            testReq.on("timeout", () => { try { testReq.destroy(); } catch (_) {} finish(false); });
            testReq.end();
        } catch (_) {
            finish(false);
        }
    });
}

function proxyToGoogle(req, res, reqBody, allowMultiAccount = true) {
    const isCloudCodeUrl = req.url.includes("v1internal") || req.url.includes("daily-cloudcode");
    if (isCloudCodeUrl && allowMultiAccount && _multiAccountAvailable !== true) {
        checkMultiAccountNow().then((ok) => _proxyToGoogleWithMode(req, res, reqBody, allowMultiAccount, ok));
        return;
    }
    _proxyToGoogleWithMode(req, res, reqBody, allowMultiAccount, isCloudCodeUrl && allowMultiAccount && isMultiAccountAvailable());
}

function _proxyToGoogleWithMode(req, res, reqBody, allowMultiAccount, useMultiAccount) {
    const isCloudCodeUrl = req.url.includes("v1internal") || req.url.includes("daily-cloudcode");
    const targetUrl = useMultiAccount
        ? `http://127.0.0.1:${MULTI_ACCOUNT_PORT}`
        : isCloudCodeUrl
            ? "https://daily-cloudcode-pa.googleapis.com"
            : "https://generativelanguage.googleapis.com";
    const parsedUrl = new URL(req.url, targetUrl);
    const headers = { ...req.headers };
    headers["host"] = useMultiAccount
        ? `127.0.0.1:${MULTI_ACCOUNT_PORT}`
        : (isCloudCodeUrl ? "daily-cloudcode-pa.googleapis.com" : "generativelanguage.googleapis.com");
    delete headers["connection"];
    delete headers["keep-alive"];
    const isGeneration = req.url.includes("generateContent") || req.url.includes("streamGenerateContent");
    const shouldBufferAndModify = isCloudCodeUrl && !isGeneration;
    const transport = useMultiAccount ? http : https;
    const options = {
        method: req.method,
        headers,
        agent: useMultiAccount ? undefined : getProxyAgent(),
    };
    const proxyReq = transport.request(parsedUrl, options, (proxyRes) => {
        const reqModel = extractProxyReqModel(reqBody);
        if (shouldBufferAndModify) {
            const responseChunks = [];
            let resEnded = false;
            proxyRes.on("data", (chunk) => responseChunks.push(chunk));
            proxyRes.on("end", () => {
                resEnded = true;
                const fullResBody = Buffer.concat(responseChunks);
                let text;
                const zlibMod = require("zlib");
                const encoding = String(proxyRes.headers["content-encoding"] || "").toLowerCase().trim();
                if (encoding === "gzip" || encoding === "x-gzip") {
                    try {
                        text = zlibMod.gunzipSync(fullResBody).toString("utf-8");
                    } catch (e) {
                        log.error("[Proxy] gunzipSync failed:", e);
                        text = fullResBody.toString("utf-8");
                    }
                } else if (encoding === "deflate") {
                    try {
                        text = zlibMod.inflateSync(fullResBody).toString("utf-8");
                    } catch (e) {
                        log.error("[Proxy] inflateSync failed:", e);
                        text = fullResBody.toString("utf-8");
                    }
                } else if (encoding === "br" && typeof zlibMod.brotliDecompressSync === "function") {
                    try {
                        text = zlibMod.brotliDecompressSync(fullResBody).toString("utf-8");
                    } catch (e) {
                        log.error("[Proxy] brotliDecompressSync failed:", e);
                        text = fullResBody.toString("utf-8");
                    }
                } else {
                    text = fullResBody.toString("utf-8");
                }
                if (!useMultiAccount && (proxyRes.statusCode || 200) >= 400) {
                    tryLogProxyError({ category: "http_error", statusCode: proxyRes.statusCode, model: reqModel, path: req.url, error: `Upstream HTTP ${proxyRes.statusCode}`, bodySnippet: text });
                }
                logProxyDebug(`[Proxy] Response for ${req.url} (status: ${proxyRes.statusCode}, encoding: ${encoding}, length: ${text.length})`);
                const proxyHost = req.headers.host || "localhost";
                text = text.replace(/https:(\/\/)daily-cloudcode-pa\.googleapis\.com/g, `http:$1${proxyHost}`);
                text = text.replace(/https:(\/\/)cloudcode-pa\.googleapis\.com/g, `http:$1${proxyHost}`);
                text = text.replace(/https:(\/\/)generativelanguage\.googleapis\.com/g, `http:$1${proxyHost}`);
                const modifiedHeaders = { ...proxyRes.headers };
                delete modifiedHeaders["content-encoding"];
                delete modifiedHeaders["transfer-encoding"];
                const modifiedBuffer = Buffer.from(text, "utf-8");
                modifiedHeaders["content-length"] = String(modifiedBuffer.length);
                if (!res.headersSent) {
                    res.writeHead(proxyRes.statusCode || 200, modifiedHeaders);
                    res.end(modifiedBuffer);
                }
            });
            proxyRes.once("close", () => {
                if (resEnded) return;
                if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                    res.writeHead(502, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: { message: "Upstream response closed prematurely" } }));
                }
            });
            proxyRes.on("error", (err) => {
                log.error("[Proxy] Upstream response error:", err.message);
                tryLogProxyError({ category: "network_error", statusCode: proxyRes.statusCode || 0, model: reqModel, path: req.url, error: err.message });
                if (!res.headersSent) {
                    res.writeHead(502, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: { message: "Upstream stream error: " + err.message } }));
                } else if (!res.destroyed && !res.writableEnded) {
                    res.destroy(err);
                }
            });
        } else {
            const isErr = (proxyRes.statusCode || 200) >= 400 && !useMultiAccount;
            const errChunks = isErr ? [] : null;
            let errLen = 0;
            if (isErr) {
                proxyRes.on("data", (ch) => {
                    if (errLen < 8192) {
                        errChunks.push(ch);
                        errLen += ch.length;
                    }
                });
                proxyRes.on("end", () => {
                    const txt = Buffer.concat(errChunks).toString("utf8");
                    tryLogProxyError({ category: "http_error", statusCode: proxyRes.statusCode, model: reqModel, path: req.url, error: `Upstream HTTP ${proxyRes.statusCode}`, bodySnippet: txt });
                });
            }
            res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
            proxyRes.on("error", (err) => {
                log.error("[Proxy] Upstream stream error:", err.message);
                tryLogProxyError({ category: "network_error", statusCode: proxyRes.statusCode || 0, model: reqModel, path: req.url, error: err.message });
                if (!res.destroyed && !res.writableEnded) {
                    res.destroy(err);
                }
            });
            proxyRes.once("close", () => {
                if (!proxyRes.complete && !res.writableEnded && !res.destroyed) {
                    try { res.end(); } catch (_) {}
                }
            });
            proxyRes.pipe(res);
        }
    });
    proxyReq.setTimeout(120000, () => {
        log.error("[Proxy] Google proxy request timed out after 120s");
        tryLogProxyError({ category: "stream_timeout", statusCode: 504, model: extractProxyReqModel(reqBody), path: req.url, error: "Google proxy request timed out after 120s" });
        proxyReq.destroy();
        if (!res.headersSent) {
            res.writeHead(504, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "Google API request timed out" } }));
        } else if (!res.destroyed && !res.writableEnded) {
            res.destroy(new Error("Google API stream timed out"));
        }
    });
    res.on("close", () => {
        if (!res.writableEnded && !proxyReq.destroyed) proxyReq.destroy();
    });
    proxyReq.on("error", async (err) => {
        if (useMultiAccount && allowMultiAccount && (err.code === "ECONNREFUSED" || err.code === "ECONNRESET") && !res.headersSent) {
            _multiAccountAvailable = null;
            _lastMultiAccountCheck = 0;
            let recovered = await checkMultiAccountNow();
            if (!recovered) {
                await new Promise((r) => setTimeout(r, 150));
                _multiAccountAvailable = null;
                _lastMultiAccountCheck = 0;
                recovered = await checkMultiAccountNow();
            }
            if (res.destroyed || res.writableEnded || res.headersSent) return;
            if (recovered) {
                log.warn("[Proxy] MultiAccountRouter transient error recovered; retrying via router:", err.message);
                return _proxyToGoogleWithMode(req, res, reqBody, false, true);
            }
            _multiAccountAvailable = false;
            log.warn("[Proxy] MultiAccountRouter unreachable, falling back directly to Google:", err.message);
            return _proxyToGoogleWithMode(req, res, reqBody, false, false);
        }
        log.error("[Proxy] Google Forwarding Error:", err);
        tryLogProxyError({ category: "network_error", statusCode: 500, model: extractProxyReqModel(reqBody), path: req.url, error: err && err.message ? err.message : String(err) });
        if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "Proxy forwarding failed: " + err.message } }));
        } else if (!res.destroyed && !res.writableEnded) {
            res.destroy(err);
        }
    });
    if (reqBody) proxyReq.write(reqBody);
    proxyReq.end();
}

function isGoogleFileHost(hostname) {
    const h = String(hostname || "").toLowerCase();
    return h === "googleapis.com" || h.endsWith(".googleapis.com") || h === "google.com" || h.endsWith(".google.com");
}

function downloadFileContent(fileUrl, authHeader) {
    return new Promise((resolve, reject) => {
        const u = new URL(fileUrl);
        if (u.protocol !== "https:" || !isGoogleFileHost(u.hostname)) {
            reject(new Error("Blocked external file download host"));
            return;
        }
        const MAX_FILE_BYTES = 5 * 1024 * 1024;
        const req = https.request(
            { hostname: u.hostname, path: u.pathname + u.search, method: "GET", headers: { Authorization: authHeader }, agent: getProxyAgent(), timeout: 30000 },
            (res) => {
                if (res.statusCode !== 200) {
                    res.resume();
                    reject(new Error("HTTP " + res.statusCode));
                    return;
                }
                const chunks = [];
                let size = 0;
                res.on("data", (c) => {
                    size += c.length;
                    if (size > MAX_FILE_BYTES) {
                        req.destroy(new Error("Downloaded file too large"));
                        return;
                    }
                    chunks.push(c);
                });
                res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
                res.on("error", reject);
            }
        );
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", reject);
        req.end();
    });
}

async function resolveFileData(body, reqHeaders) {
    const contents = body.contents;
    if (!contents) return;
    const authHeader = reqHeaders["authorization"] || reqHeaders["Authorization"] || "";
    for (const item of contents) {
        if (!item.parts) continue;
        for (let i = 0; i < item.parts.length; i++) {
            const p = item.parts[i];
            const fd = p.fileData;
            if (!fd?.fileUri) continue;
            try {
                const uri = fd.fileUri;
                let fileContent = "";
                if (uri.startsWith("file://")) {
                    fileContent = readSafeLocalFileUri(uri);
                } else if (authHeader && uri.startsWith("https://")) {
                    fileContent = await downloadFileContent(uri, authHeader);
                }
                if (fileContent) {
                    item.parts[i] = { text: "[File content]:\n\n" + fileContent };
                }
            } catch (e) {
                log.warn("[Proxy] File resolve failed:", e.message);
            }
        }
    }
}

function isMultiAccountConfirmed() {
    return _multiAccountAvailable === true;
}

function invalidateMultiAccountCheck() {
    _multiAccountAvailable = null;
    _lastMultiAccountCheck = 0;
}

module.exports = {
    MULTI_ACCOUNT_PORT,
    isMultiAccountAvailable,
    isMultiAccountConfirmed,
    invalidateMultiAccountCheck,
    checkMultiAccountNow,
    proxyToGoogle,
    resolveFileData,
    isGoogleFileHost,
    downloadFileContent,
};

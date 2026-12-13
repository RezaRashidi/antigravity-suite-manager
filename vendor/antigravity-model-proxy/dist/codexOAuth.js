"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CODEX_CLIENT_ID = exports.CODEX_AUTHORIZATION_URL = exports.CODEX_TOKEN_URL = void 0;
exports.parseJwtClaims = parseJwtClaims;
exports.parseCodexCallbackInput = parseCodexCallbackInput;
exports.resolveCodexProxyAgent = resolveCodexProxyAgent;
exports.importCodexCliAuth = importCodexCliAuth;
exports.refreshCodexToken = refreshCodexToken;
exports.loginCodexOAuth = loginCodexOAuth;
exports.startRemoteCodexOAuthSession = startRemoteCodexOAuthSession;
exports.completeRemoteCodexOAuthSession = completeRemoteCodexOAuthSession;
exports.getRemoteCodexOAuthStatus = getRemoteCodexOAuthStatus;
exports.clearRemoteCodexOAuthSessionsForTest = clearRemoteCodexOAuthSessionsForTest;

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const https = require("node:https");
const { createHash, randomBytes, randomUUID, timingSafeEqual } = require("node:crypto");

exports.CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
exports.CODEX_AUTHORIZATION_URL = "https://auth.openai.com/oauth/authorize";
exports.CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_SCOPES = "openid profile email offline_access";
const DEFAULT_CALLBACK_PORT = 1455;
const MAX_TOKEN_RESPONSE = 256 * 1024;
const SESSION_TTL_MS = 5 * 60 * 1000;
const _remoteCodexSessions = new Map();

function isTestMode() {
    return process.env.ANTIGRAVITY_TEST === "1" || Boolean(process.env.NODE_TEST_CONTEXT);
}

function escapeCodexHtml(text) {
    return String(text || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function resolveCodexProxyAgent(dependencies = {}) {
    if (dependencies.agent) return dependencies.agent;
    const candidates = [
        path.join(__dirname, "..", "router", "proxy_agent.js"),
        path.join(__dirname, "../../../bin/lib/patch/router/proxy_agent.js"),
        path.join(__dirname, "proxy", "proxyAgent.js"),
    ];
    for (const cand of candidates) {
        try {
            if (!fs.existsSync(cand)) continue;
            const mod = require(cand);
            if (typeof mod?.getProxyAgent === "function") {
                const ag = mod.getProxyAgent();
                if (ag) return ag;
            }
        } catch {}
    }
    return undefined;
}

function parseCodexCallbackInput(rawInput) {
    const cleaned = String(rawInput || "").trim().replace(/^['"]+|['"]+$/g, "");
    if (!cleaned) return { code: "", state: "", error: "", errorDescription: "" };
    if (/^https?:\/\//i.test(cleaned)) {
        const u = new URL(cleaned);
        return {
            code: u.searchParams.get("code") || "",
            state: u.searchParams.get("state") || "",
            error: u.searchParams.get("error") || "",
            errorDescription: u.searchParams.get("error_description") || "",
        };
    }
    if (cleaned.startsWith("?") || cleaned.includes("code=") || cleaned.includes("error=")) {
        const qs = cleaned.startsWith("?") ? cleaned.slice(1) : cleaned;
        const p = new URLSearchParams(qs);
        return {
            code: p.get("code") || "",
            state: p.get("state") || "",
            error: p.get("error") || "",
            errorDescription: p.get("error_description") || "",
        };
    }
    return { code: cleaned, state: "", error: "", errorDescription: "" };
}

function openCodexBrowser(authUrl, dependencies = {}) {
    if (typeof dependencies.openExternal === "function") {
        dependencies.openExternal(authUrl);
        return true;
    }
    if (isTestMode()) return false;
    try {
        const electron = require("electron");
        if (electron?.shell && typeof electron.shell.openExternal === "function") {
            electron.shell.openExternal(authUrl);
            return true;
        }
    } catch {}
    try {
        if (!/^https?:\/\//i.test(String(authUrl || "").trim())) return false;
        const { spawn } = require("node:child_process");
        const onErr = () => {};
        if (process.platform === "win32") {
            const c = spawn("rundll32", ["url.dll,FileProtocolHandler", authUrl], { detached: true, stdio: "ignore", windowsHide: true });
            c.on("error", onErr);
            c.unref();
        } else if (process.platform === "darwin") {
            const c = spawn("open", [authUrl], { detached: true, stdio: "ignore" });
            c.on("error", onErr);
            c.unref();
        } else {
            const c = spawn("xdg-open", [authUrl], { detached: true, stdio: "ignore" });
            c.on("error", onErr);
            c.unref();
        }
        return true;
    } catch {
        return false;
    }
}

function copyCodexClipboard(text, dependencies = {}) {
    if (!text) return false;
    if (typeof dependencies.copyToClipboard === "function") {
        return Boolean(dependencies.copyToClipboard(text));
    }
    if (isTestMode()) return false;
    try {
        const electron = require("electron");
        if (electron?.clipboard && typeof electron.clipboard.writeText === "function") {
            electron.clipboard.writeText(String(text));
            return true;
        }
    } catch {}
    try {
        const { spawn } = require("node:child_process");
        const cmds = process.platform === "darwin"
            ? [["pbcopy", []]]
            : process.platform === "win32"
                ? [["clip", []]]
                : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];
        const tryAsync = (idx) => {
            if (idx >= cmds.length) return;
            const [bin, args] = cmds[idx];
            try {
                const c = spawn(bin, args, { detached: true, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
                let handled = false;
                const next = () => {
                    if (handled) return;
                    handled = true;
                    tryAsync(idx + 1);
                };
                c.on("error", next);
                c.on("exit", (code) => { if (code !== 0) next(); else handled = true; });
                c.stdin?.on("error", () => {});
                c.stdin?.end(String(text));
                c.unref?.();
            } catch {
                tryAsync(idx + 1);
            }
        };
        tryAsync(0);
        return true;
    } catch {}
    return false;
}

function parseJwtClaims(jwtToken) {
    if (!jwtToken || typeof jwtToken !== "string") return {};
    const parts = jwtToken.split(".");
    if (parts.length < 2) return {};
    try {
        const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
        const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
        const json = Buffer.from(b64 + pad, "base64").toString("utf8");
        const claims = JSON.parse(json);
        const authBlock = claims["https://api.openai.com/auth"] || {};
        return {
            email: typeof claims.email === "string" ? claims.email.trim() : "",
            name: typeof claims.name === "string" ? claims.name.trim() : "",
            sub: typeof claims.sub === "string" ? claims.sub.trim() : "",
            chatgptAccountId: String(authBlock.chatgpt_account_id || claims.chatgpt_account_id || "").trim(),
            chatgptPlanType: String(authBlock.chatgpt_plan_type || claims.chatgpt_plan_type || "").trim(),
            exp: Number(claims.exp) || 0,
        };
    } catch {
        return {};
    }
}

function getDefaultCodexAuthPath() {
    const base = process.env.CODEX_HOME && process.env.CODEX_HOME.trim()
        ? process.env.CODEX_HOME.trim()
        : path.join(process.env.REAL_HOME || os.homedir(), ".codex");
    return path.join(base, "auth.json");
}

function importCodexCliAuth(customPath) {
    const filePath = customPath || getDefaultCodexAuthPath();
    if (!fs.existsSync(filePath)) {
        return { ok: false, error: `Codex auth file not found at ${filePath}` };
    }
    try {
        const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
        const tokens = raw && typeof raw.tokens === "object" ? raw.tokens : null;
        if (tokens && tokens.access_token) {
            const idClaims = parseJwtClaims(tokens.id_token || "");
            const accClaims = parseJwtClaims(tokens.access_token || "");
            const email = idClaims.email || accClaims.email || "";
            const chatgptAccountId = String(tokens.account_id || idClaims.chatgptAccountId || accClaims.chatgptAccountId || "").trim();
            const plan = idClaims.chatgptPlanType || accClaims.chatgptPlanType || "";
            const expMs = accClaims.exp > 0 ? accClaims.exp * 1000 : Date.now() + 3600 * 1000;
            const idSuffix = chatgptAccountId ? chatgptAccountId.slice(-6) : "cli";
            const id = email ? `codex-${email}` : `codex-${idSuffix}`;
            return {
                ok: true,
                provider: "codex_oauth",
                id,
                email: email || `${id}@codex.local`,
                label: email ? `${email}${plan ? ` (${plan})` : ""}` : `Codex (${idSuffix})`,
                accessToken: tokens.access_token,
                refreshToken: tokens.refresh_token || "",
                chatgptAccountId,
                planType: plan,
                expiresAt: expMs,
                source: "codex_cli",
            };
        }
        if (typeof raw?.OPENAI_API_KEY === "string" && raw.OPENAI_API_KEY.trim()) {
            const key = raw.OPENAI_API_KEY.trim();
            const suffix = key.length >= 4 ? key.slice(-4) : key;
            return {
                ok: true,
                provider: "openai_api_key",
                id: `openai-key-codex-cli-${suffix}`,
                label: `OpenAI Key (CLI ••••${suffix})`,
                apiKey: key,
                source: "codex_cli",
            };
        }
        return { ok: false, error: "Codex auth.json contains no tokens or OPENAI_API_KEY" };
    } catch (e) {
        return { ok: false, error: `Failed to parse Codex auth.json: ${e.message}` };
    }
}

function postFormTokenRequest(params, signal, customUrl, dependencies = {}) {
    return new Promise((resolve, reject) => {
        const body = params.toString();
        const endpoint = new URL(customUrl || exports.CODEX_TOKEN_URL);
        const isHttp = endpoint.protocol === "http:";
        const transport = isHttp ? http : https;
        const agent = isHttp ? undefined : resolveCodexProxyAgent(dependencies);
        const req = transport.request(endpoint, {
            method: "POST",
            ...(agent ? { agent } : {}),
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                "Accept": "application/json",
                "Content-Length": String(Buffer.byteLength(body)),
            },
            timeout: 15000,
        }, (res) => {
            const chunks = [];
            let bytes = 0;
            res.on("data", (c) => {
                bytes += c.length;
                if (bytes > MAX_TOKEN_RESPONSE) {
                    req.destroy(new Error("OAuth token response too large"));
                    return;
                }
                chunks.push(c);
            });
            res.on("end", () => {
                const raw = Buffer.concat(chunks).toString("utf8");
                let data = {};
                try { data = raw ? JSON.parse(raw) : {}; } catch {
                    return reject(new Error("OpenAI OAuth returned non-JSON response"));
                }
                if ((res.statusCode || 500) >= 400 || data.error) {
                    return reject(new Error(data.error_description || data.error?.message || data.error || `HTTP ${res.statusCode}`));
                }
                resolve(data);
            });
            res.on("error", reject);
        });
        const onAbort = () => req.destroy(new Error("Cancelled"));
        signal?.addEventListener("abort", onAbort, { once: true });
        req.on("timeout", () => req.destroy(new Error("OpenAI OAuth token request timed out")));
        req.on("error", reject);
        req.once("close", () => signal?.removeEventListener("abort", onAbort));
        req.end(body);
    });
}

async function refreshCodexToken(refreshToken, dependencies = {}) {
    if (!refreshToken || typeof refreshToken !== "string") {
        throw new Error("Missing Codex refresh_token");
    }
    const params = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: exports.CODEX_CLIENT_ID,
        refresh_token: refreshToken,
    });
    const tokens = await (dependencies.exchangeToken
        ? dependencies.exchangeToken(params, dependencies.signal)
        : postFormTokenRequest(params, dependencies.signal, dependencies.tokenUrl, dependencies));
    if (!tokens.access_token) {
        throw new Error("Codex token refresh response missing access_token");
    }
    const idClaims = parseJwtClaims(tokens.id_token || "");
    const accClaims = parseJwtClaims(tokens.access_token || "");
    const expiresSec = Number(tokens.expires_in) || 3600;
    return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || refreshToken,
        expiresAt: accClaims.exp > 0 ? accClaims.exp * 1000 : Date.now() + expiresSec * 1000,
        email: idClaims.email || accClaims.email || "",
        chatgptAccountId: idClaims.chatgptAccountId || accClaims.chatgptAccountId || "",
        planType: idClaims.chatgptPlanType || accClaims.chatgptPlanType || "",
    };
}

function listenLoopbackWithFallback(server, preferredPort) {
    return new Promise((resolve, reject) => {
        const tryListen = (port, allowFallback) => {
            const onErr = (err) => {
                if (allowFallback && (err.code === "EADDRINUSE" || err.code === "EACCES")) {
                    return tryListen(0, false);
                }
                reject(err);
            };
            server.once("error", onErr);
            server.listen(port, "127.0.0.1", () => {
                server.removeListener("error", onErr);
                const addr = server.address();
                if (!addr || typeof addr === "string") return reject(new Error("Invalid loopback address"));
                resolve(addr.port);
            });
        };
        tryListen(preferredPort, preferredPort !== 0);
    });
}

function buildCodexAccountResult(tokens, customLabel) {
    if (!tokens || !tokens.access_token) {
        throw new Error("OpenAI did not return an access_token");
    }
    const idClaims = parseJwtClaims(tokens.id_token || "");
    const accClaims = parseJwtClaims(tokens.access_token || "");
    const email = idClaims.email || accClaims.email || "";
    const chatgptAccountId = idClaims.chatgptAccountId || accClaims.chatgptAccountId || "";
    const planType = idClaims.chatgptPlanType || accClaims.chatgptPlanType || "";
    const expiresSec = Number(tokens.expires_in) || 3600;
    const suffix = chatgptAccountId ? chatgptAccountId.slice(-6) : randomUUID().slice(0, 6);
    return {
        id: email ? `codex-${email}` : `codex-${suffix}`,
        email: email || `codex-${suffix}@codex.local`,
        label: String(customLabel || "").trim() || (email ? `${email}${planType ? ` (${planType})` : ""}` : `Codex (${suffix})`),
        provider: "codex_oauth",
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || "",
        chatgptAccountId,
        planType,
        expiresAt: accClaims.exp > 0 ? accClaims.exp * 1000 : Date.now() + expiresSec * 1000,
    };
}

function buildCodexAuthorizeUrl(redirectUri, challenge, state, authorizeUrl) {
    const authUrl = new URL(authorizeUrl || exports.CODEX_AUTHORIZATION_URL);
    authUrl.search = new URLSearchParams({
        response_type: "code",
        client_id: exports.CODEX_CLIENT_ID,
        redirect_uri: redirectUri,
        scope: CODEX_SCOPES,
        code_challenge: challenge,
        code_challenge_method: "S256",
        id_token_add_organizations: "true",
        codex_cli_simplified_flow: "true",
        state,
        originator: "codex_cli_rs",
    }).toString();
    return authUrl.toString();
}

function closeCodexSessionServer(sess) {
    if (!sess) return;
    if (sess.timer) { clearTimeout(sess.timer); sess.timer = null; }
    try { sess.tokenController?.abort(); } catch {}
    if (sess.server) {
        try { sess.server.closeAllConnections?.(); } catch {}
        try { sess.server.close(); } catch {}
        sess.server = null;
    }
}

function pruneRemoteCodexSessions() {
    const now = Date.now();
    for (const [sid, sess] of _remoteCodexSessions.entries()) {
        if (sess.status === "pending" && now >= sess.expiresAt) {
            sess.status = "expired";
            closeCodexSessionServer(sess);
        }
        if (now - sess.createdAt > SESSION_TTL_MS * 3) {
            closeCodexSessionServer(sess);
            _remoteCodexSessions.delete(sid);
        }
    }
}

async function finishRemoteCodexExchange(sess, parsed, dependencies = {}) {
    if (!sess) return { ok: false, error: "Codex OAuth session not found" };
    if (sess.status === "success") {
        return { ok: true, email: sess.email, account: sess.account, status: "success" };
    }
    if (sess.status === "expired" || Date.now() >= sess.expiresAt) {
        sess.status = "expired";
        closeCodexSessionServer(sess);
        return { ok: false, error: "Codex OAuth session expired. Start login again." };
    }
    if (parsed.error) {
        const msg = parsed.errorDescription || parsed.error;
        sess.status = "error";
        sess.error = msg;
        closeCodexSessionServer(sess);
        return { ok: false, error: msg };
    }
    if (parsed.state) {
        const a = Buffer.from(String(parsed.state));
        const b = Buffer.from(String(sess.state));
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
            return { ok: false, error: "OAuth state mismatch (CSRF protection triggered)." };
        }
    } else if (!dependencies.allowMissingState) {
        return { ok: false, error: "Missing OAuth state." };
    }
    if (!parsed.code) return { ok: false, error: "Missing authorization code." };
    if (sess.inFlight) return await sess.inFlight;

    sess.inFlight = (async () => {
        try {
            const params = new URLSearchParams({
                grant_type: "authorization_code",
                client_id: exports.CODEX_CLIENT_ID,
                code: parsed.code,
                code_verifier: sess.verifier,
                redirect_uri: sess.redirectUri,
            });
            const tokens = await (dependencies.exchangeToken
                ? dependencies.exchangeToken(params, sess.tokenController.signal)
                : postFormTokenRequest(params, sess.tokenController.signal, dependencies.tokenUrl, dependencies));
            const account = buildCodexAccountResult(tokens, sess.customLabel);
            let persisted = account;
            if (typeof sess.onSuccess === "function") {
                const hookOut = await sess.onSuccess(account);
                if (hookOut && typeof hookOut === "object") persisted = hookOut;
            }
            sess.status = "success";
            sess.email = persisted.email || account.email;
            sess.account = persisted;
            sess.error = "";
            if (!dependencies.deferServerClose) closeCodexSessionServer(sess);
            return { ok: true, email: sess.email, account: persisted, status: "success" };
        } catch (err) {
            sess.status = "error";
            sess.error = err?.message || "Codex token exchange failed";
            if (!dependencies.deferServerClose) closeCodexSessionServer(sess);
            return { ok: false, error: sess.error };
        } finally {
            sess.inFlight = null;
        }
    })();
    return await sess.inFlight;
}

async function startRemoteCodexOAuthSession(options = {}, dependencies = {}) {
    pruneRemoteCodexSessions();
    if (isTestMode() && !options.allowTestMode && typeof dependencies.openExternal !== "function" && options.openBrowser === true) {
        throw new Error("Codex OAuth browser launch blocked in test mode");
    }
    // Close any prior pending local listener so retries can bind port 1455 immediately.
    for (const prev of _remoteCodexSessions.values()) {
        if (prev.status === "pending" && prev.server) {
            prev.status = "expired";
            closeCodexSessionServer(prev);
        }
    }

    const ttlMs = Number(options.timeoutMs) || SESSION_TTL_MS;
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(24).toString("base64url");
    const sessionId = randomUUID();
    const now = Date.now();
    const preferredPort = options.port !== undefined ? Number(options.port) : DEFAULT_CALLBACK_PORT;

    const sess = {
        sessionId,
        status: "pending",
        verifier,
        state,
        customLabel: String(options.label || "").trim(),
        onSuccess: typeof options.onSuccess === "function" ? options.onSuccess : null,
        tokenController: new AbortController(),
        createdAt: now,
        expiresAt: now + ttlMs,
        redirectPort: 0,
        redirectUri: "",
        authUrl: "",
        email: "",
        account: null,
        error: "",
        server: null,
        timer: null,
        inFlight: null,
    };

    return new Promise((resolve) => {
        const srv = http.createServer(async (req, res) => {
            try {
                const u = new URL(req.url || "/", `http://localhost:${sess.redirectPort || DEFAULT_CALLBACK_PORT}`);
                if (u.pathname === "/favicon.ico") {
                    res.writeHead(204);
                    res.end();
                    return;
                }
                if (u.pathname !== "/auth/callback") {
                    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
                    res.end("Not found.");
                    return;
                }
                const parsed = parseCodexCallbackInput(u.search);
                const result = await finishRemoteCodexExchange(sess, parsed, { ...dependencies, deferServerClose: true });
                setTimeout(() => closeCodexSessionServer(sess), 400).unref?.();
                if (result.ok) {
                    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
                    res.end(`<!doctype html><html><body style="font-family:system-ui;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;background:#1e293b;padding:28px;border-radius:12px;border:1px solid #334155;"><h2>Codex Connected!</h2><p>Successfully authenticated <b>${escapeCodexHtml(result.email)}</b>.</p><p>You can close this browser tab and return to Antigravity.</p></div></body></html>`);
                } else {
                    res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
                    res.end(`<!doctype html><html><body style="font-family:system-ui;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;background:#1e293b;padding:28px;border-radius:12px;border:1px solid #7f1d1d;"><h2>Codex Login Failed</h2><p>${escapeCodexHtml(result.error)}</p></div></body></html>`);
                }
            } catch (err) {
                res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
                res.end(`<!doctype html><html><body style="font-family:system-ui;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;background:#1e293b;padding:28px;border-radius:12px;border:1px solid #7f1d1d;"><h2>Codex Login Failed</h2><p>${escapeCodexHtml(err?.message || "Invalid callback")}</p></div></body></html>`);
            }
        });

        srv.on("error", (err) => {
            const msg = err?.code === "EADDRINUSE"
                ? `Port ${preferredPort} is busy (another Codex OAuth login may be active)`
                : (err?.message || "Failed to start local Codex callback listener");
            resolve({ ok: false, error: msg });
        });

        srv.listen(preferredPort, "127.0.0.1", () => {
            const addr = srv.address();
            const boundPort = addr && typeof addr === "object" ? addr.port : preferredPort;
            srv.unref?.();
            sess.server = srv;
            sess.redirectPort = boundPort;
            sess.redirectUri = `http://localhost:${boundPort}/auth/callback`;
            sess.authUrl = buildCodexAuthorizeUrl(sess.redirectUri, challenge, state, dependencies.authorizeUrl);
            sess.timer = setTimeout(() => {
                if (sess.status === "pending") sess.status = "expired";
                closeCodexSessionServer(sess);
            }, Math.max(5000, sess.expiresAt - Date.now()));
            sess.timer.unref?.();
            _remoteCodexSessions.set(sessionId, sess);

            const clipboardCopied = options.copyUrl !== false ? copyCodexClipboard(sess.authUrl, dependencies) : false;
            if (!options.remote && options.openBrowser !== false) {
                openCodexBrowser(sess.authUrl, dependencies);
            }
            resolve({
                ok: true,
                remote: Boolean(options.remote),
                sessionId,
                authUrl: sess.authUrl,
                redirectUri: sess.redirectUri,
                redirectPort: boundPort,
                expiresAt: sess.expiresAt,
                clipboardCopied,
            });
        });
    });
}

async function completeRemoteCodexOAuthSession(sessionId, callbackInput, dependencies = {}) {
    pruneRemoteCodexSessions();
    const sid = String(sessionId || "").trim();
    const sess = _remoteCodexSessions.get(sid);
    if (!sess) return { ok: false, error: "Invalid or expired Codex OAuth session" };
    const parsed = parseCodexCallbackInput(callbackInput);
    return await finishRemoteCodexExchange(sess, parsed, { ...dependencies, allowMissingState: true });
}

function getRemoteCodexOAuthStatus(sessionId) {
    pruneRemoteCodexSessions();
    const sid = String(sessionId || "").trim();
    const sess = _remoteCodexSessions.get(sid);
    if (!sess) return { ok: false, status: "not_found", error: "Codex OAuth session not found" };
    const status = sess.status === "pending" && Date.now() >= sess.expiresAt ? "expired" : sess.status;
    return {
        ok: true,
        sessionId: sess.sessionId,
        status,
        email: sess.email || "",
        error: sess.error || "",
        account: sess.account || null,
        redirectUri: sess.redirectUri,
        redirectPort: sess.redirectPort,
        expiresAt: sess.expiresAt,
    };
}

function clearRemoteCodexOAuthSessionsForTest() {
    for (const sess of _remoteCodexSessions.values()) closeCodexSessionServer(sess);
    _remoteCodexSessions.clear();
}

async function loginCodexOAuth(options = {}, dependencies = {}) {
    if (isTestMode() && typeof dependencies.openExternal !== "function") {
        throw new Error("Codex OAuth browser launch blocked in test mode");
    }
    const timeoutMs = Number(options.timeoutMs) || 300000;
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(24).toString("base64url");

    return new Promise((resolve, reject) => {
        let finished = false;
        let exchanging = false;
        let redirectUri = "";
        let timer = null;
        const tokenController = new AbortController();

        const server = http.createServer((req, res) => {
            const reply = (status, text) => {
                res.writeHead(status, {
                    "Content-Type": "text/plain; charset=utf-8",
                    "Cache-Control": "no-store",
                    Connection: "close",
                });
                res.end(text);
            };
            if (finished || !redirectUri) return reply(410, "Login attempt ended.");
            if (req.method !== "GET") return reply(405, "Method not allowed.");
            let cb;
            try { cb = new URL(req.url || "/", redirectUri); } catch { return reply(400, "Invalid callback."); }
            if (cb.pathname !== "/auth/callback") return reply(404, "Not found.");

            const rxState = cb.searchParams.get("state") || "";
            const rxBuf = Buffer.from(rxState, "utf8");
            const stBuf = Buffer.from(state, "utf8");
            if (!/^[A-Za-z0-9_-]+$/.test(rxState) || rxBuf.length !== stBuf.length || !timingSafeEqual(rxBuf, stBuf)) {
                return reply(400, "Invalid OAuth state.");
            }
            if (cb.searchParams.has("error")) {
                reply(400, "Codex login cancelled.");
                return finish(new Error(cb.searchParams.get("error_description") || "Codex login denied"));
            }
            const code = cb.searchParams.get("code") || "";
            if (!code) return reply(400, "Missing authorization code.");
            if (exchanging) return reply(409, "Exchange already in progress.");
            exchanging = true;

            const params = new URLSearchParams({
                grant_type: "authorization_code",
                client_id: exports.CODEX_CLIENT_ID,
                code,
                code_verifier: verifier,
                redirect_uri: redirectUri,
            });
            Promise.resolve(
                dependencies.exchangeToken
                    ? dependencies.exchangeToken(params, tokenController.signal)
                    : postFormTokenRequest(params, tokenController.signal, dependencies.tokenUrl, dependencies)
            )
                .then((tokens) => {
                    if (finished) return reply(410, "Session already completed.");
                    const account = buildCodexAccountResult(tokens, options.label);
                    reply(200, "OpenAI Codex login completed! You can close this browser tab and return to Antigravity.");
                    finish(null, account);
                })
                .catch((err) => {
                    reply(502, `Codex token exchange failed: ${err.message}`);
                    finish(err);
                });
        });

        const onAbort = () => finish(new Error("Codex login cancelled."));
        const finish = (err, result) => {
            if (finished) return;
            finished = true;
            if (timer) clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            tokenController.abort();
            try { server.closeAllConnections?.(); } catch {}
            try { server.close(); } catch {}
            if (err) reject(err);
            else resolve(result);
        };

        options.signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => finish(new Error("Codex login timed out.")), timeoutMs);
        timer?.unref?.();

        listenLoopbackWithFallback(server, options.port ?? DEFAULT_CALLBACK_PORT)
            .then((boundPort) => {
                if (finished) return;
                redirectUri = `http://localhost:${boundPort}/auth/callback`;
                const authUrl = buildCodexAuthorizeUrl(redirectUri, challenge, state, dependencies.authorizeUrl);
                if (typeof dependencies.onAuthUrl === "function") dependencies.onAuthUrl(authUrl);
                openCodexBrowser(authUrl, dependencies);
            })
            .catch((err) => finish(err));
    });
}

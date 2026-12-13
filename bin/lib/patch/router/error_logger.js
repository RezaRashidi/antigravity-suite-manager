// Persistent Model/Router Error Logger with Daily Rotation, 200MB Cap & 7-Day Retention
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { redactProxyCredentials } = require('./proxy_agent.js');

const ACTIVE_FILENAME = 'errors.jsonl';
const RETENTION_DAYS = 7;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
const MAX_SINGLE_FILE_BYTES = 200 * 1024 * 1024;
const MAX_BODY_SNIPPET = 1500;
const SWEEP_INTERVAL_MS = 60 * 1000;

let _lastSweepAt = 0;
let _lastActiveDate = null;
let _lastDir = null;
let _uiEventSeq = 0;
const _uiEvents = [];
const MAX_UI_EVENTS = 80;

function generateErrorId(nowMs = Date.now()) {
    const dayCompact = formatLocalDate(nowMs).replace(/-/g, '');
    const hex = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `ERR-${dayCompact}-${hex}`;
}

function recordRouterUiEvent(ev = {}) {
    const nowMs = Date.now();
    const typeStr = String(ev.type || 'info');
    if (typeStr === 'failover') {
        const fromA = String(ev.fromAccount || '').toLowerCase();
        const toA = String(ev.toAccount || '').toLowerCase();
        const cid = String(ev.cascadeId || 'general').toLowerCase();
        for (let i = _uiEvents.length - 1; i >= 0; i--) {
            const prev = _uiEvents[i];
            const prevMs = Date.parse(prev.ts || '');
            if (Number.isFinite(prevMs) && (nowMs - prevMs) > 6000) break;
            if (prev.type === 'failover' &&
                String(prev.toAccount || '').toLowerCase() === toA &&
                String(prev.fromAccount || '').toLowerCase() === fromA &&
                String(prev.cascadeId || 'general').toLowerCase() === cid) {
                return prev;
            }
        }
    }
    _uiEventSeq += 1;
    const item = {
        seq: _uiEventSeq,
        ts: new Date(nowMs).toISOString(),
        type: String(ev.type || 'info'),
        fromAccount: ev.fromAccount || '',
        toAccount: ev.toAccount || '',
        account: ev.account || '',
        requestedAccount: ev.requestedAccount || '',
        statusCode: ev.statusCode ? Number(ev.statusCode) : null,
        reason: ev.reason ? String(ev.reason) : '',
        model: ev.model ? String(ev.model) : '',
        cascadeId: ev.cascadeId ? String(ev.cascadeId) : '',
        errorId: ev.errorId ? String(ev.errorId) : '',
        message: ev.message ? String(ev.message) : '',
    };
    _uiEvents.push(item);
    if (_uiEvents.length > MAX_UI_EVENTS) {
        _uiEvents.splice(0, _uiEvents.length - MAX_UI_EVENTS);
    }
    return item;
}

function getRouterUiEvents(sinceSeq = 0) {
    const s = Number(sinceSeq) || 0;
    const events = s > 0 ? _uiEvents.filter((e) => e.seq > s) : _uiEvents.slice(-10);
    return { seq: _uiEventSeq, events };
}

function getErrorLogDir() {
    if (process.env.ANTIGRAVITY_ERROR_LOG_DIR && process.env.ANTIGRAVITY_ERROR_LOG_DIR.trim()) {
        return process.env.ANTIGRAVITY_ERROR_LOG_DIR.trim();
    }
    const isTest = process.env.ANTIGRAVITY_TEST === '1' || Boolean(process.env.NODE_TEST_CONTEXT);
    if (isTest) {
        if (process.env.REAL_HOME && process.env.REAL_HOME !== os.homedir()) {
            return path.join(process.env.REAL_HOME, '.config', 'antigravity', 'logs');
        }
        if (process.env.ANTIGRAVITY_ACCOUNTS_DIR) {
            return path.join(process.env.ANTIGRAVITY_ACCOUNTS_DIR, 'logs');
        }
        return path.join(os.tmpdir(), 'antigravity-test-logs');
    }
    const rh = process.env.REAL_HOME || os.homedir();
    return path.join(rh, '.config', 'antigravity', 'logs');
}

function getActiveErrorLogPath() {
    return path.join(getErrorLogDir(), ACTIVE_FILENAME);
}

function ensureErrorLogDir() {
    const dir = getErrorLogDir();
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try { fs.chmodSync(dir, 0o700); } catch (_) {}
    return dir;
}

function formatLocalDate(ms) {
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

function formatLocalDateTime(ms) {
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${formatLocalDate(ms)} ${hh}:${mm}:${ss}`;
}

function parseDayOrdinal(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
    if (!m) return null;
    const utcMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Math.floor(utcMs / 86400000);
}

function sanitizeErrorText(raw) {
    if (raw === undefined || raw === null) return '';
    let s = String(raw);
    s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]');
    s = s.replace(/("(?:access_token|refresh_token|id_token|token|password|api_key|apiKey)"\s*:\s*")[^"]+"/gi, '$1[REDACTED]"');
    s = s.replace(/([?&](?:key|api_key|token|access_token|refresh_token)=)[^&\s"'`]+/gi, '$1[REDACTED]');
    s = s.replace(/\b(ya29\.[A-Za-z0-9._-]+|AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED_TOKEN]');
    s = s.replace(/(https?|socks5h?|socks4a?|socks):\/\/[^/\s:@]+:[^/\s@]+@/gi, '$1://***:***@');
    return s;
}

function nextArchivePath(dir, dateStr) {
    const base = path.join(dir, `errors-${dateStr}.jsonl`);
    if (!fs.existsSync(base)) return base;
    for (let idx = 1; idx < 1000; idx++) {
        const candidate = path.join(dir, `errors-${dateStr}.${idx}.jsonl`);
        if (!fs.existsSync(candidate)) return candidate;
    }
    return path.join(dir, `errors-${dateStr}.${Date.now()}.jsonl`);
}

function rotateErrorLogsIfNeeded(nowMs = Date.now(), opts = {}) {
    try {
        const dir = ensureErrorLogDir();
        const todayStr = formatLocalDate(nowMs);
        const todayOrd = parseDayOrdinal(todayStr);
        const retentionDays = Number(opts.retentionDays || RETENTION_DAYS) || RETENTION_DAYS;
        const retentionMs = retentionDays * 24 * 60 * 60 * 1000;
        const maxBytes = Number(opts.maxSingleFileBytes || MAX_SINGLE_FILE_BYTES) || MAX_SINGLE_FILE_BYTES;
        const activePath = path.join(dir, ACTIVE_FILENAME);

        if (fs.existsSync(activePath)) {
            const st = fs.statSync(activePath);
            if (st.size > 0) {
                const activeDate = formatLocalDate(st.mtimeMs);
                if (activeDate !== todayStr || st.size >= maxBytes) {
                    const archivePath = nextArchivePath(dir, activeDate);
                    try {
                        fs.renameSync(activePath, archivePath);
                    } catch (_) {}
                }
            }
        }

        const rotatedFiles = [];
        for (const name of fs.readdirSync(dir)) {
            const m = /^errors-(\d{4}-\d{2}-\d{2})(?:\.\d+)?\.jsonl$/.exec(name);
            if (!m) continue;
            const full = path.join(dir, name);
            let st;
            try {
                st = fs.statSync(full);
                if (!st.isFile()) continue;
            } catch (_) {
                continue;
            }
            const fileOrd = parseDayOrdinal(m[1]);
            const dayAge = (todayOrd !== null && fileOrd !== null) ? (todayOrd - fileOrd) : 0;
            const mtimeExpired = (nowMs - st.mtimeMs) >= retentionMs;
            if (dayAge >= retentionDays || mtimeExpired) {
                try { fs.unlinkSync(full); } catch (_) {}
            } else {
                rotatedFiles.push(name);
            }
        }

        _lastSweepAt = nowMs;
        _lastActiveDate = todayStr;
        _lastDir = dir;
        return {
            dir,
            activePath,
            retentionDays,
            rotatedFiles: rotatedFiles.sort(),
        };
    } catch (_) {
        return null;
    }
}

function extractHttpErrorMessage(bodyText, statusCode) {
    const raw = String(bodyText || '').trim();
    if (!raw) return statusCode ? `Upstream HTTP ${statusCode}` : 'Unknown upstream error';
    try {
        const parsed = JSON.parse(raw);
        if (parsed?.error?.message) return String(parsed.error.message);
        if (typeof parsed?.error === 'string') return parsed.error;
        if (parsed?.message) return String(parsed.message);
    } catch (_) {}
    const oneLine = raw.replace(/\s+/g, ' ').trim();
    return oneLine.slice(0, 300);
}

function logModelError(entry = {}, nowMs = Date.now()) {
    try {
        const dir = ensureErrorLogDir();
        const todayStr = formatLocalDate(nowMs);
        const activePath = path.join(dir, ACTIVE_FILENAME);

        if (optsShouldRotate(dir, activePath, todayStr, nowMs)) {
            rotateErrorLogsIfNeeded(nowMs);
        }

        const proxySafe = entry.proxy && entry.proxy !== 'direct'
            ? (redactProxyCredentials(entry.proxy) || sanitizeErrorText(entry.proxy))
            : 'direct';

        const errorId = entry.errorId ? String(entry.errorId).trim() : generateErrorId(nowMs);
        const rec = {
            errorId,
            ts: new Date(nowMs).toISOString(),
            localTime: formatLocalDateTime(nowMs),
            source: entry.source || 'router',
            category: entry.category || 'error',
            model: entry.model || 'unknown',
            cascadeId: entry.cascadeId || 'general',
            account: entry.account || null,
            requestedAccount: entry.requestedAccount || entry.account || null,
            actualAccount: entry.actualAccount || entry.account || null,
            failoverChain: Array.isArray(entry.failoverChain) ? entry.failoverChain.slice(-8) : [],
            statusCode: entry.statusCode !== undefined && entry.statusCode !== null ? Number(entry.statusCode) : null,
            reason: entry.reason ? String(entry.reason) : '',
            path: entry.path ? sanitizeErrorText(String(entry.path)) : '',
            proxy: proxySafe,
            latencyMs: entry.latencyMs !== undefined && entry.latencyMs !== null ? Math.round(Number(entry.latencyMs)) : null,
            attempt: entry.attempt !== undefined ? Number(entry.attempt) : 1,
            error: sanitizeErrorText(entry.error || '').slice(0, 500),
        };
        if (entry.bodySnippet) {
            rec.bodySnippet = sanitizeErrorText(String(entry.bodySnippet)).slice(0, MAX_BODY_SNIPPET);
        }

        fs.appendFileSync(activePath, JSON.stringify(rec) + '\n', { encoding: 'utf8', mode: 0o600 });
        return rec;
    } catch (_) {
        return null;
    }
}

function optsShouldRotate(dir, activePath, todayStr, nowMs) {
    if (_lastDir !== dir || _lastActiveDate !== todayStr || (nowMs - _lastSweepAt) >= SWEEP_INTERVAL_MS) {
        return true;
    }
    try {
        if (fs.existsSync(activePath) && fs.statSync(activePath).size >= MAX_SINGLE_FILE_BYTES) {
            return true;
        }
    } catch (_) {}
    return false;
}

function readRecentErrors(opts = {}) {
    const nowMs = Number(opts.nowMs || Date.now());
    const limit = Math.max(1, Math.min(1000, Number(opts.limit || 100) || 100));
    const modelFilter = opts.model ? String(opts.model).trim().toLowerCase() : '';
    const categoryFilter = opts.category ? String(opts.category).trim().toLowerCase() : '';
    const errorIdFilter = (opts.errorId || opts.id) ? String(opts.errorId || opts.id).trim().toLowerCase() : '';
    const searchFilter = (opts.search || opts.q) ? String(opts.search || opts.q).trim().toLowerCase() : '';

    const rot = rotateErrorLogsIfNeeded(nowMs, { retentionDays: opts.retentionDays }) || {
        dir: getErrorLogDir(),
        activePath: getActiveErrorLogPath(),
        retentionDays: RETENTION_DAYS,
        rotatedFiles: [],
    };

    const filesToRead = [];
    for (const name of rot.rotatedFiles) {
        filesToRead.push(path.join(rot.dir, name));
    }
    if (fs.existsSync(rot.activePath)) {
        filesToRead.push(rot.activePath);
    }

    const entries = [];
    const byModel = {};
    const byCategory = {};
    for (const filePath of filesToRead) {
        try {
            const raw = fs.readFileSync(filePath, 'utf8');
            for (const line of raw.split('\n')) {
                const t = line.trim();
                if (!t) continue;
                try {
                    const obj = JSON.parse(t);
                    if (errorIdFilter && !String(obj.errorId || '').toLowerCase().includes(errorIdFilter)) continue;
                    if (modelFilter && !String(obj.model || '').toLowerCase().includes(modelFilter)) continue;
                    if (categoryFilter && String(obj.category || '').toLowerCase() !== categoryFilter) continue;
                    if (searchFilter) {
                        const hay = [
                            obj.errorId, obj.model, obj.account, obj.requestedAccount,
                            obj.actualAccount, obj.error, obj.reason, obj.cascadeId, obj.bodySnippet,
                        ].filter(Boolean).join(' ').toLowerCase();
                        if (!hay.includes(searchFilter)) continue;
                    }
                    entries.push(obj);
                    const mKey = String(obj.model || 'unknown');
                    const cKey = String(obj.category || 'error');
                    byModel[mKey] = (byModel[mKey] || 0) + 1;
                    byCategory[cKey] = (byCategory[cKey] || 0) + 1;
                } catch (_) {}
            }
        } catch (_) {}
    }

    entries.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
    const sliced = entries.slice(0, limit);

    return {
        ok: true,
        logDir: rot.dir,
        activeFile: rot.activePath,
        retentionDays: rot.retentionDays,
        rotatedFiles: rot.rotatedFiles,
        totalMatched: entries.length,
        count: sliced.length,
        summary: { byModel, byCategory },
        errors: sliced,
    };
}

function resetErrorLoggerStateForTest() {
    _lastSweepAt = 0;
    _lastActiveDate = null;
    _lastDir = null;
    _uiEventSeq = 0;
    _uiEvents.length = 0;
}

module.exports = {
    ACTIVE_FILENAME,
    RETENTION_DAYS,
    RETENTION_MS,
    MAX_SINGLE_FILE_BYTES,
    getErrorLogDir,
    getActiveErrorLogPath,
    formatLocalDate,
    generateErrorId,
    recordRouterUiEvent,
    getRouterUiEvents,
    sanitizeErrorText,
    extractHttpErrorMessage,
    rotateErrorLogsIfNeeded,
    logModelError,
    readRecentErrors,
    resetErrorLoggerStateForTest,
};

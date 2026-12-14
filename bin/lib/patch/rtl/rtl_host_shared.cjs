'use strict';

/**
 * Shared Host RTL Utilities for Antigravity App (CJS) & Antigravity IDE (ESM via createRequire).
 * Single source of truth for canonical config (~/.config/antigravity/rtl_config.json),
 * refreshable OS font discovery, live user font @font-face asset loading, and cross-frame sync.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const SAFE_STR_RE = /^[\p{L}\p{N} ._-]{0,64}$/u;
const FONT_CACHE_TTL_MS = 5000;
const MAX_FONT_FILES_PER_FAMILY = 6;
const MAX_FONT_BYTES_PER_FAMILY = 3 * 1024 * 1024;
const DEFAULT_CONFIG = Object.freeze({
    faFont: '',
    enFont: '',
    codeFont: '',
    lh: '1.6',
    fs: '16',
    fw: '',
    isRTL: true,
    forceRTL: false,
    panelSeen: false,
});

function getEffectiveHome() {
    if (process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS === '1') return os.homedir();
    return process.env.REAL_HOME || os.homedir();
}

function getRtlConfigPath() {
    if (process.env.ANTIGRAVITY_RTL_CONFIG_PATH) return process.env.ANTIGRAVITY_RTL_CONFIG_PATH;
    return path.join(getEffectiveHome(), '.config', 'antigravity', 'rtl_config.json');
}

function getLegacyRtlConfigPath() {
    return path.join(getEffectiveHome(), '.antigravity-rtl.json');
}

function sanitizeConfigPatch(obj) {
    const clean = {};
    if (!obj || typeof obj !== 'object') return clean;
    for (const k of ['faFont', 'enFont', 'codeFont', 'lh', 'fs', 'fw']) {
        if (typeof obj[k] === 'string' && SAFE_STR_RE.test(obj[k])) {
            clean[k] = obj[k];
        }
    }
    for (const k of ['isRTL', 'forceRTL', 'panelSeen']) {
        if (typeof obj[k] === 'boolean') {
            clean[k] = obj[k];
        }
    }
    return clean;
}

function readJsonSafe(filePath) {
    try {
        if (!filePath || !fs.existsSync(filePath)) return null;
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
        return null;
    }
}

function loadRtlConfig() {
    const primaryPath = getRtlConfigPath();
    const legacyPath = getLegacyRtlConfigPath();
    const primary = readJsonSafe(primaryPath);
    if (primary) {
        return { ...DEFAULT_CONFIG, ...sanitizeConfigPatch(primary) };
    }
    const legacy = readJsonSafe(legacyPath);
    if (legacy) {
        const migrated = { ...DEFAULT_CONFIG, ...sanitizeConfigPatch(legacy) };
        try {
            fs.mkdirSync(path.dirname(primaryPath), { recursive: true });
            fs.writeFileSync(primaryPath, JSON.stringify(migrated, null, 2) + '\n', 'utf8');
        } catch (_) {}
        return migrated;
    }
    return { ...DEFAULT_CONFIG };
}

function atomicWriteJsonSync(filePath, dataObj) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, JSON.stringify(dataObj, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
}

function fcWeightToCss(w) {
    if (w <= 20) return 100;
    if (w <= 45) return 200;
    if (w <= 65) return 300;
    if (w <= 90) return 400;
    if (w <= 140) return 500;
    if (w <= 190) return 600;
    if (w <= 202) return 700;
    if (w <= 207) return 800;
    return 900;
}

function fontFormatFromExt(filePath) {
    const ext = path.extname(String(filePath || '')).toLowerCase();
    if (ext === '.woff2') return { fmt: 'woff2', mime: 'font/woff2' };
    if (ext === '.woff') return { fmt: 'woff', mime: 'font/woff' };
    if (ext === '.otf') return { fmt: 'opentype', mime: 'font/otf' };
    if (ext === '.ttf') return { fmt: 'truetype', mime: 'font/ttf' };
    return null;
}

let cachedFontBase64 = null;
function getFontBase64(baseDir) {
    if (cachedFontBase64 === null) {
        const fontPath = path.join(baseDir, 'Vazirmatn-Variable.woff2');
        cachedFontBase64 = fs.existsSync(fontPath) ? fs.readFileSync(fontPath).toString('base64') : '';
    }
    return cachedFontBase64;
}

let cachedSystemFonts = null;
let cachedFontsAt = 0;
let fontsPromise = null;
let familyFilesMap = new Map(); // familyLower -> [{ weight: number, file: string }]
const fontDataUriCache = new Map(); // filePath -> { mtimeMs, size, dataUri, format }

function emptyFontsCatalog() {
    return { all: [], fa: [], en: [], code: [], weights: {} };
}

function parseFcListOutput(stdout) {
    const allMap = new Map();
    const faSet = new Set();
    const enSet = new Set();
    const codeSet = new Set();
    const weightsMap = new Map();
    const filesMap = new Map();

    for (const line of String(stdout || '').split('\n')) {
        if (!line) continue;
        const parts = line.split('\t');
        const families = parts[0] || '';
        const lang = parts[1] || '';
        const spacing = Number(parts[2] || '0');
        const rawWeight = (parts[3] || '').trim();
        const filePath = (parts[4] || '').trim();
        const isFa = /(?:^|\|)(?:fa|ar)(?:\||$)/.test(lang);
        const isEn = /(?:^|\|)en(?:\||$)/.test(lang);
        const isMono = spacing === 100 || spacing === 110;

        const familyAliases = families.split(',').map((s) => s.replace(/\\-/g, '-').trim()).filter(Boolean);
        const primaryFamily = familyAliases[0] || '';
        if (!primaryFamily || !SAFE_STR_RE.test(primaryFamily)) continue;

        const key = primaryFamily.toLowerCase();
        if (!allMap.has(key)) allMap.set(key, primaryFamily);
        const canonical = allMap.get(key);
        if (isFa) faSet.add(canonical);
        if (isEn) enSet.add(canonical);
        if (isMono) codeSet.add(canonical);

        if (!weightsMap.has(key)) weightsMap.set(key, new Set());
        const wSet = weightsMap.get(key);
        let parsedWeight = 400;
        const rangeMatch = rawWeight.match(/^\[(\d+)\s+(\d+)\]$/);
        if (rangeMatch) {
            const minC = fcWeightToCss(Number(rangeMatch[1]));
            const maxC = fcWeightToCss(Number(rangeMatch[2]));
            parsedWeight = minC <= 400 && maxC >= 400 ? 400 : minC;
            for (let cw = 100; cw <= 900; cw += 100) {
                if (cw >= minC && cw <= maxC) wSet.add(cw);
            }
        } else if (/^\d+$/.test(rawWeight)) {
            parsedWeight = fcWeightToCss(Number(rawWeight));
            wSet.add(parsedWeight);
        }

        if (filePath && fontFormatFromExt(filePath)) {
            for (const alias of familyAliases) {
                const aKey = alias.toLowerCase();
                if (!filesMap.has(aKey)) filesMap.set(aKey, []);
                const arr = filesMap.get(aKey);
                if (!arr.some((x) => x.file === filePath)) {
                    arr.push({ weight: parsedWeight, minW: rangeMatch ? fcWeightToCss(Number(rangeMatch[1])) : parsedWeight, maxW: rangeMatch ? fcWeightToCss(Number(rangeMatch[2])) : parsedWeight, file: filePath });
                }
            }
        }
    }

    const sortAlpha = (iter) => Array.from(iter).sort((a, b) => a.localeCompare(b));
    const weights = {};
    for (const [k, set] of weightsMap.entries()) {
        if (set.size > 0) weights[k] = Array.from(set).sort((a, b) => a - b);
    }
    return {
        catalog: {
            all: sortAlpha(allMap.values()),
            fa: sortAlpha(faSet),
            en: sortAlpha(enSet),
            code: sortAlpha(codeSet),
            weights,
        },
        filesMap,
    };
}

function findTurboBinaryForFonts() {
    const rh = getEffectiveHome();
    const la = process.env.LOCALAPPDATA || path.join(rh, 'AppData', 'Local');
    const binName = process.platform === 'win32' ? 'antigravity-turbo.exe' : 'antigravity-turbo';
    const cands = [
        process.env.ANTIGRAVITY_TURBO_BIN,
        path.join(rh, '.local', 'bin', binName),
        path.join(rh, '.config', 'antigravity', 'bin', binName),
        path.join(la, 'antigravity-turbo', 'antigravity-turbo.exe'),
        '/usr/local/bin/' + binName,
    ];
    const direct = cands.find((c) => c && fs.existsSync(c));
    if (direct) return direct;
    const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
        const cand = path.join(dir, binName);
        if (fs.existsSync(cand)) return cand;
    }
    return null;
}

function getSystemFontsAsync(forceRefresh = false) {
    if (!forceRefresh && cachedSystemFonts !== null && (Date.now() - cachedFontsAt) < FONT_CACHE_TTL_MS) {
        return Promise.resolve(cachedSystemFonts);
    }
    if (fontsPromise) return fontsPromise;
    fontsPromise = new Promise((resolve) => {
        if (process.platform === 'win32') {
            const turboBin = findTurboBinaryForFonts();
            if (turboBin) {
                execFile(turboBin, ['fonts', '--json'], { timeout: 3500, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
                    if (!err && stdout) {
                        try {
                            cachedSystemFonts = JSON.parse(stdout);
                            cachedFontsAt = Date.now();
                            fontsPromise = null;
                            return resolve(cachedSystemFonts);
                        } catch (_) {}
                    }
                    cachedSystemFonts = cachedSystemFonts || emptyFontsCatalog();
                    cachedFontsAt = Date.now();
                    fontsPromise = null;
                    resolve(cachedSystemFonts);
                });
                return;
            }
            cachedSystemFonts = emptyFontsCatalog();
            cachedFontsAt = Date.now();
            fontsPromise = null;
            resolve(cachedSystemFonts);
            return;
        }
        execFile('fc-list', ['--format=%{family}\t%{lang}\t%{spacing}\t%{weight}\t%{file}\n'], { timeout: 3500, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
            if (err || !stdout) {
                cachedSystemFonts = cachedSystemFonts || emptyFontsCatalog();
                cachedFontsAt = Date.now();
                fontsPromise = null;
                return resolve(cachedSystemFonts);
            }
            const parsed = parseFcListOutput(stdout);
            cachedSystemFonts = parsed.catalog;
            familyFilesMap = parsed.filesMap;
            cachedFontsAt = Date.now();
            fontsPromise = null;
            resolve(cachedSystemFonts);
        });
    });
    return fontsPromise;
}

function readFontFileAsDataUri(filePath) {
    const meta = fontFormatFromExt(filePath);
    if (!meta) return null;
    try {
        const st = fs.statSync(filePath);
        if (!st.isFile() || st.size <= 0 || st.size > MAX_FONT_BYTES_PER_FAMILY) return null;
        const cached = fontDataUriCache.get(filePath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
            return { dataUri: cached.dataUri, format: cached.format, size: st.size };
        }
        const b64 = fs.readFileSync(filePath).toString('base64');
        const dataUri = `data:${meta.mime};base64,${b64}`;
        if (fontDataUriCache.size > 48) fontDataUriCache.clear();
        fontDataUriCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, dataUri, format: meta.fmt });
        return { dataUri, format: meta.fmt, size: st.size };
    } catch (_) {
        return null;
    }
}

function resolveFamilyFontFacesSync(familyName) {
    const clean = String(familyName || '').trim();
    if (!clean || !SAFE_STR_RE.test(clean)) return [];
    const base = clean.replace(/[-\s]?(?:Variable|Regular|Bold|Medium|SemiBold|Light|Thin|Black)$/i, '').trim().toLowerCase();
    const candidates = familyFilesMap.get(clean.toLowerCase()) || familyFilesMap.get(base) || [];
    if (!candidates.length) return [];

    // Prioritize regular (400), bold (700), medium (500), semi (600), light (300) within size cap
    const sorted = [...candidates].sort((a, b) => {
        const score = (w) => (w.weight === 400 ? 0 : w.weight === 700 ? 1 : w.weight === 500 ? 2 : Math.abs(w.weight - 400));
        return score(a) - score(b);
    });
    const out = [];
    let totalBytes = 0;
    for (const item of sorted) {
        if (out.length >= MAX_FONT_FILES_PER_FAMILY) break;
        const encoded = readFontFileAsDataUri(item.file);
        if (!encoded) continue;
        if (totalBytes + encoded.size > MAX_FONT_BYTES_PER_FAMILY && out.length > 0) continue;
        totalBytes += encoded.size;
        const minW = Number(item.minW || item.weight || 400);
        const maxW = Number(item.maxW || item.weight || 400);
        out.push({
            weight: Number(item.weight || 400),
            weightRange: minW === maxW ? String(minW) : `${minW} ${maxW}`,
            dataUri: encoded.dataUri,
            format: encoded.format,
        });
    }
    return out;
}

async function resolveUserFontAssets(cfg) {
    const c = cfg || {};
    const needLookup = Boolean((c.faFont && c.faFont.trim()) || (c.enFont && c.enFont.trim()) || (c.codeFont && c.codeFont.trim()));
    if (!needLookup) return { fa: [], en: [], code: [] };
    await getSystemFontsAsync(familyFilesMap.size === 0);
    let fa = resolveFamilyFontFacesSync(c.faFont);
    let en = resolveFamilyFontFacesSync(c.enFont);
    let code = resolveFamilyFontFacesSync(c.codeFont);
    // If user just installed a font seconds ago after previous fc-list cache, force a single refresh when missing
    if ((c.faFont && !fa.length) || (c.enFont && !en.length) || (c.codeFont && !code.length)) {
        await getSystemFontsAsync(true);
        if (c.faFont && !fa.length) fa = resolveFamilyFontFacesSync(c.faFont);
        if (c.enFont && !en.length) en = resolveFamilyFontFacesSync(c.enFont);
        if (c.codeFont && !code.length) code = resolveFamilyFontFacesSync(c.codeFont);
    }
    return { fa, en, code };
}

function createWindowSyncManager({ isEligibleTarget }) {
    const trackedContents = new Set();
    let saveChain = Promise.resolve();
    let configWatcherStarted = false;
    let watchDebounce = null;
    let lastBroadcastJson = '';

    function collectFramesForWebContents(wc) {
        const targets = [];
        try {
            if (!wc || wc.isDestroyed?.()) return targets;
            targets.push(wc);
            const root = wc.mainFrame;
            const frames = root && Array.isArray(root.framesInSubtree) ? root.framesInSubtree : [];
            for (const f of frames) {
                if (f && f !== root && !f.isDestroyed?.()) targets.push(f);
            }
        } catch (_) {}
        return targets;
    }

    async function broadcastState(options = {}) {
        const cfg = loadRtlConfig();
        const fonts = await getSystemFontsAsync(Boolean(options.forceFonts));
        const userFontAssets = await resolveUserFontAssets(cfg);
        const script = `;window.__AGY_RTL_FONTS__ = ${JSON.stringify(fonts)};` +
            `window.__AGY_RTL_USER_FONTS__ = ${JSON.stringify(userFontAssets)};` +
            `if (window.__antigravityRtlController && typeof window.__antigravityRtlController.syncExternal === 'function') {` +
            `  window.__antigravityRtlController.syncExternal(${JSON.stringify(cfg)}, ${JSON.stringify(fonts)}, ${JSON.stringify(userFontAssets)});` +
            `} else {` +
            `  try { window.dispatchEvent(new CustomEvent('suite:rtl-fonts-updated', { detail: { fonts: ${JSON.stringify(fonts)} } })); } catch (_) {}` +
            `}`;
        lastBroadcastJson = JSON.stringify(cfg);

        for (const wc of Array.from(trackedContents)) {
            if (!wc || wc.isDestroyed?.()) {
                trackedContents.delete(wc);
                continue;
            }
            for (const target of collectFramesForWebContents(wc)) {
                try {
                    const u = (typeof target.getURL === 'function' ? target.getURL() : target.url) || '';
                    if (typeof isEligibleTarget === 'function' && !isEligibleTarget(u, target)) continue;
                    if (typeof target.executeJavaScript === 'function') {
                        void target.executeJavaScript(script).catch(() => {});
                    }
                } catch (_) {}
            }
        }
    }

    function ensureConfigFileWatch() {
        if (configWatcherStarted) return;
        if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return;
        configWatcherStarted = true;
        const cfgPath = getRtlConfigPath();
        const triggerIfChanged = () => {
            if (watchDebounce) clearTimeout(watchDebounce);
            watchDebounce = setTimeout(() => {
                watchDebounce = null;
                const current = JSON.stringify(loadRtlConfig());
                if (current !== lastBroadcastJson) {
                    void broadcastState({ forceFonts: false });
                }
            }, 120);
            if (watchDebounce.unref) watchDebounce.unref();
        };
        try {
            fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
            const watcher = fs.watch(path.dirname(cfgPath), { persistent: false }, (_ev, filename) => {
                if (!filename || filename === path.basename(cfgPath)) triggerIfChanged();
            });
            if (watcher && watcher.on) watcher.on('error', () => {});
        } catch (_) {}
        try {
            const leg = getLegacyRtlConfigPath();
            if (fs.existsSync(leg)) {
                const lw = fs.watch(leg, { persistent: false }, () => triggerIfChanged());
                if (lw && lw.on) lw.on('error', () => {});
            }
        } catch (_) {}
    }

    function registerWebContents(wc) {
        if (!wc || wc.isDestroyed?.()) return;
        trackedContents.add(wc);
        ensureConfigFileWatch();
        if (typeof wc.once === 'function') {
            wc.once('destroyed', () => { trackedContents.delete(wc); });
        }
    }

    function saveRtlConfigAndBroadcast(rawJson) {
        let incoming;
        try {
            incoming = sanitizeConfigPatch(typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson);
        } catch (_) {
            return;
        }
        saveChain = saveChain.then(async () => {
            const cfgPath = getRtlConfigPath();
            const merged = { ...loadRtlConfig(), ...incoming };
            lastBroadcastJson = JSON.stringify(merged);
            atomicWriteJsonSync(cfgPath, merged);
            await broadcastState({ forceFonts: false });
        }).catch(() => {});
    }

    function handleRefreshFontsRequest() {
        void broadcastState({ forceFonts: true });
    }

    return {
        registerWebContents,
        saveRtlConfigAndBroadcast,
        handleRefreshFontsRequest,
        broadcastState,
    };
}

module.exports = {
    DEFAULT_CONFIG,
    SAFE_STR_RE,
    getRtlConfigPath,
    getLegacyRtlConfigPath,
    sanitizeConfigPatch,
    loadRtlConfig,
    atomicWriteJsonSync,
    getFontBase64,
    getSystemFontsAsync,
    parseFcListOutput,
    resolveUserFontAssets,
    createWindowSyncManager,
};

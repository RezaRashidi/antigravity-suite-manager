/**
 * Antigravity Suite Internal RTL Stylesheet Builder & Shared Font Autocomplete
 * Table-safe, zero :has(), zero global Tailwind class overrides.
 */
(function (root) {
    'use strict';

    const SAFE_VAL_RE = /^[\p{L}\p{N} ._-]{0,64}$/u;
    const UNICODE_RANGE_FA = 'U+0600-06FF, U+0750-077F, U+08A0-08FF, U+FB50-FDFF, U+FE70-FEFF';
    const VAZIRMATN_GOOGLE_FONTS_URL = 'https://fonts.googleapis.com/css2?family=Vazirmatn:wght@100..900&display=swap';

    function sanitizeFontOrMetric(val, fallback) {
        if (typeof val !== 'string') return fallback;
        const trimmed = val.trim();
        return SAFE_VAL_RE.test(trimmed) ? trimmed : fallback;
    }

    function uniqLocals(names) {
        const seen = new Set();
        const out = [];
        for (const n of names) {
            if (!n) continue;
            const key = n.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(`local('${n}')`);
        }
        return out.join(', ');
    }

    function pickAssetDataSuffix(assets, targetWeight) {
        if (!Array.isArray(assets) || assets.length === 0) return '';
        let best = null;
        let bestDist = Infinity;
        for (let i = 0; i < assets.length; i++) {
            const a = assets[i];
            if (!a || !a.dataUri) continue;
            const w = Number(a.weight || 400);
            const dist = Math.abs(w - targetWeight);
            if (dist < bestDist) {
                bestDist = dist;
                best = a;
            }
        }
        return best ? `, url('${best.dataUri}') format('${best.format || 'truetype'}')` : '';
    }

    function buildUserFontRules(faFont, fontBase64 = '', userFaAssets = null) {
        if (!faFont) return '';
        const base = faFont.replace(/[-\s]?(?:Variable|Regular|Bold|Medium|SemiBold|Light|Thin|Black)$/i, '').trim() || faFont;
        const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
        const baseCap = cap(base);
        const rawCap = cap(faFont);
        const isVazirFamily = /^(?:vazirmatn(?:\s+(?:variable|regular))?|vazir)$/i.test(faFont.trim());
        const b64Suffix = (isVazirFamily && fontBase64) ? `, url('data:font/woff2;base64,${fontBase64}') format('woff2')` : '';
        const dataFor = (w) => pickAssetDataSuffix(userFaAssets, w) || b64Suffix;

        const thinSrc = uniqLocals([
            `${baseCap} Thin`, `${baseCap}-Thin`, `${base} Thin`, `${base}-Thin`,
            `${baseCap} Light`, `${baseCap}-Light`, `${baseCap} Regular`, `${baseCap}-Regular`, baseCap, base
        ]);
        const lightSrc = uniqLocals([
            `${baseCap} Light`, `${baseCap}-Light`, `${baseCap} ExtraLight`, `${baseCap}-ExtraLight`,
            `${base} Light`, `${base}-Light`, `${baseCap} Regular`, `${baseCap}-Regular`, baseCap, base
        ]);
        const regSrc = uniqLocals([
            `${baseCap} Regular`, `${baseCap}-Regular`, `${baseCap}Regular`,
            `${base} Regular`, `${base}-Regular`, `${base}Regular`,
            `${rawCap}`, faFont, baseCap, base
        ]);
        const medSrc = uniqLocals([
            `${baseCap} Medium`, `${baseCap}-Medium`, `${base} Medium`, `${base}-Medium`,
            `${baseCap} SemiBold`, `${baseCap}-SemiBold`,
            `${baseCap} Regular`, `${baseCap}-Regular`, baseCap, base
        ]);
        const semiSrc = uniqLocals([
            `${baseCap} SemiBold`, `${baseCap}-SemiBold`, `${base} SemiBold`, `${base}-SemiBold`,
            `${baseCap} Bold`, `${baseCap}-Bold`, `${baseCap}Bold`,
            `${base} Bold`, `${base}-Bold`, `${base}Bold`
        ]);
        const boldSrc = uniqLocals([
            `${baseCap} Bold`, `${baseCap}-Bold`, `${baseCap}Bold`,
            `${base} Bold`, `${base}-Bold`, `${base}Bold`
        ]);
        const blackSrc = uniqLocals([
            `${baseCap} Black`, `${baseCap}-Black`, `${base} Black`, `${base}-Black`,
            `${baseCap} ExtraBold`, `${baseCap}-ExtraBold`,
            `${baseCap} Bold`, `${baseCap}-Bold`, `${base} Bold`, `${base}-Bold`
        ]);

        return `
            @font-face {
                font-family: 'UserPersianFont';
                src: ${thinSrc}${dataFor(100)};
                font-weight: 100 199;
                unicode-range: ${UNICODE_RANGE_FA};
            }
            @font-face {
                font-family: 'UserPersianFont';
                src: ${lightSrc}${dataFor(300)};
                font-weight: 200 399;
                unicode-range: ${UNICODE_RANGE_FA};
            }
            @font-face {
                font-family: 'UserPersianFont';
                src: ${regSrc}${dataFor(400)};
                font-weight: 400 499;
                unicode-range: ${UNICODE_RANGE_FA};
            }
            @font-face {
                font-family: 'UserPersianFont';
                src: ${medSrc}${dataFor(500)};
                font-weight: 500 599;
                unicode-range: ${UNICODE_RANGE_FA};
            }
            @font-face {
                font-family: 'UserPersianFont';
                src: ${semiSrc}${dataFor(600)};
                font-weight: 600 699;
                unicode-range: ${UNICODE_RANGE_FA};
            }
            @font-face {
                font-family: 'UserPersianFont';
                src: ${boldSrc}${dataFor(700)};
                font-weight: 700 799;
                unicode-range: ${UNICODE_RANGE_FA};
            }
            @font-face {
                font-family: 'UserPersianFont';
                src: ${blackSrc}${dataFor(900)};
                font-weight: 800 900;
                unicode-range: ${UNICODE_RANGE_FA};
            }
        `;
    }

    function buildDirectUserFaces(cssFamilyName, rawFontName, assets) {
        if (!rawFontName || !Array.isArray(assets) || assets.length === 0) return '';
        return assets.map((a) => {
            if (!a || !a.dataUri) return '';
            return `@font-face { font-family: '${cssFamilyName}'; src: local('${rawFontName}'), url('${a.dataUri}') format('${a.format || 'truetype'}'); font-weight: ${a.weightRange || String(a.weight || 400)}; }`;
        }).join('\n');
    }

    function buildBaseFontCSS(fontBase64) {
        const embeddedSrc = fontBase64
            ? `local('Vazirmatn'), local('Vazirmatn Variable'), local('Vazirmatn-Regular'), local('Vazir'), url('data:font/woff2;base64,${fontBase64}') format('woff2')`
            : `local('Vazirmatn'), local('Vazirmatn Variable'), local('Vazirmatn-Regular'), local('Vazir')`;
        const importRule = fontBase64 ? '' : `@import url('${VAZIRMATN_GOOGLE_FONTS_URL}');\n`;
        return `${importRule}
            @font-face {
                font-family: 'PersianOnlyFont';
                src: ${embeddedSrc};
                font-weight: 100 900;
                unicode-range: ${UNICODE_RANGE_FA};
            }
        `;
    }

    function buildDisabledCSS() {
        return `
            [data-testid="conversation-view"] p,
            [data-testid="conversation-view"] li,
            [data-testid="conversation-view"] blockquote,
            [data-testid="user-input-step"],
            [data-testid="user-message-bubble"],
            [data-testid="user-input-step"] [data-quotable="true"],
            [data-queued-msg-id] [data-queued-text-clip],
            .leading-relaxed p,
            .leading-relaxed li,
            .prose p,
            .prose li,
            .markdown-body p,
            .markdown-body li,
            [contenteditable="true"],
            [contenteditable="true"] p {
                direction: ltr !important;
                text-align: left !important;
                unicode-bidi: normal !important;
            }
            .md-table-host,
            .md-table-scroll,
            [data-md-table],
            table {
                direction: ltr !important;
            }
        `;
    }

    function buildDynamicCSS(config, fontBase64, userFontAssets) {
        const cfg = config || {};
        const faFont = sanitizeFontOrMetric(cfg.faFont, '');
        const enFont = sanitizeFontOrMetric(cfg.enFont, '');
        const codeFont = sanitizeFontOrMetric(cfg.codeFont, '');
        const lh = sanitizeFontOrMetric(String(cfg.lh || '1.6'), '1.6') || '1.6';
        const fsNum = Number(cfg.fs);
        const fs = Number.isFinite(fsNum) && fsNum >= 11 && fsNum <= 24 ? String(fsNum) : '16';
        const fwNum = Number(cfg.fw);
        const hasCustomFw = Number.isInteger(fwNum) && fwNum >= 100 && fwNum <= 900;
        const fwStr = hasCustomFw ? String(fwNum) : '';
        const boldFwStr = hasCustomFw ? (fwNum >= 700 ? '900' : '700') : '';
        const forceRTL = Boolean(cfg.forceRTL);
        const assetsObj = (userFontAssets && typeof userFontAssets === 'object' && !Array.isArray(userFontAssets))
            ? userFontAssets
            : { fa: Array.isArray(userFontAssets) ? userFontAssets : [], en: [], code: [] };

        const faFontRule = buildUserFontRules(faFont, fontBase64, assetsObj.fa);
        const enFontRule = buildDirectUserFaces('UserEnglishFont', enFont, assetsObj.en);
        const codeFontRule = buildDirectUserFaces('UserCodeFont', codeFont, assetsObj.code);
        const faFontName = faFont ? "'UserPersianFont', 'PersianOnlyFont', 'Vazirmatn'" : "'PersianOnlyFont', 'Vazirmatn'";
        const inlineFontFace = fontBase64 ? buildBaseFontCSS(fontBase64) : `@import url('${VAZIRMATN_GOOGLE_FONTS_URL}');\n`;

        const enFontStr = enFont
            ? (enFontRule ? `'UserEnglishFont', '${enFont}', ui-sans-serif, system-ui, sans-serif` : `'${enFont}', ui-sans-serif, system-ui, sans-serif`)
            : 'ui-sans-serif, system-ui, sans-serif';
        const fontStack = `${faFontName}, ${enFontStr}, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji"`;
        const codeFontStr = codeFont
            ? (codeFontRule ? `'UserCodeFont', '${codeFont}', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace` : `'${codeFont}', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace`)
            : 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';

        const forceRule = forceRTL ? `
            .leading-relaxed p:not([dir="ltr"]),
            .leading-relaxed li:not([dir="ltr"]),
            .leading-relaxed h1:not([dir="ltr"]),
            .leading-relaxed h2:not([dir="ltr"]),
            .leading-relaxed h3:not([dir="ltr"]),
            .leading-relaxed h4:not([dir="ltr"]),
            .leading-relaxed h5:not([dir="ltr"]),
            .leading-relaxed h6:not([dir="ltr"]),
            .leading-relaxed blockquote:not([dir="ltr"]),
            .prose p, .prose li, .prose blockquote,
            .markdown-body p, .markdown-body li, .markdown-body blockquote,
            [data-testid="user-input-step"],
            [data-testid="user-message-bubble"],
            [data-testid="user-input-step"] [data-quotable="true"],
            [data-testid="user-input-step"] .whitespace-pre-wrap,
            [data-queued-msg-id] [data-queued-text-clip],
            label[for^="ask-opt-"],
            textarea[data-testid="ask-question-writein"] {
                direction: rtl !important;
                text-align: right !important;
                unicode-bidi: isolate !important;
            }
            .leading-relaxed table,
            .prose table,
            .markdown-body table,
            [data-testid="conversation-view"] table {
                direction: rtl !important;
            }
        ` : '';

        const weightRule = hasCustomFw ? `
            .leading-relaxed,
            .leading-relaxed p,
            .leading-relaxed li,
            .prose p, .prose li,
            .markdown-body p, .markdown-body li,
            [data-testid="user-input-step"] [data-quotable="true"],
            [data-testid="user-input-step"] .whitespace-pre-wrap,
            [data-queued-msg-id] [data-queued-text-clip],
            [data-queued-msg-id] [data-queued-text-clip] :is(p, li, span, div):not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(code):not(code *),
            [contenteditable="true"],
            [contenteditable="true"] p {
                font-weight: ${fwStr} !important;
            }
            .leading-relaxed strong, .leading-relaxed b,
            .leading-relaxed h1, .leading-relaxed h2, .leading-relaxed h3,
            .leading-relaxed th,
            .prose strong, .prose b, .prose h1, .prose h2, .prose th,
            .markdown-body strong, .markdown-body b, .markdown-body h1, .markdown-body h2, .markdown-body th,
            [data-testid="user-input-step"] strong, [data-testid="user-input-step"] b {
                font-weight: ${boldFwStr} !important;
            }
        ` : '';

        return `
            ${inlineFontFace}
            ${faFontRule}
            ${enFontRule}
            ${codeFontRule}

            :root {
                --vscode-chat-font-family: ${fontStack};
            }

            /* Apply Persian-safe font stack via inheritance & text/input elements (zero universal * selectors; protect icons, math & code) */
            [dir="rtl"],
            [dir="rtl"] :is(p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, a, strong, b, em, label, button, input, textarea, span, .truncate, .font-sans):not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(.katex-display):not(.katex-display *):not(pre):not(code):not(kbd):not(samp):not(.monaco-editor):not(.monaco-editor *):not(.xterm):not(.xterm *),
            [role="navigation"][aria-label="Sidebar"],
            [role="navigation"][aria-label="Sidebar"] :is(p, li, a, button, span, label, input, .truncate, .font-sans):not(.codicon):not([class*="codicon-"]):not(.google-symbols),
            [data-testid^="conversation-row-"],
            [data-testid^="conversation-row-"] :is(span, a, button, div.truncate, .font-sans):not(.codicon):not([class*="codicon-"]):not(.google-symbols),
            [data-testid="section-header"],
            [data-testid="section-header"] .truncate,
            [data-testid="breadcrumb-segment"],
            [data-testid="breadcrumb-segment"] :is(span, a, button, .truncate):not(.codicon):not([class*="codicon-"]):not(.google-symbols),
            [data-testid="history-search-input"],
            input[placeholder="Search conversations..."],
            [data-aux-pane-open] .truncate[title],
            [data-testid="diff-view-mode-detail"],
            [data-testid="diff-view-mode-option"],
            [data-testid="artifact-view"],
            [data-testid="artifact-view"] :is(p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, a, strong, b, em, span, button, .truncate, .font-sans):not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(pre):not(code),
            [data-testid="commentable-content"],
            [data-testid="commentable-content"] :is(p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, a, strong, b, em, span, .truncate, .font-sans):not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(pre):not(code),
            .artifact-card span:not(.codicon):not([class*="codicon-"]):not(.google-symbols),
            .artifact-card p,
            [data-testid="conversation-view"] p,
            [data-testid="conversation-view"] li,
            [data-testid="conversation-view"] span:not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *),
            [data-testid="conversation-view"] h1,
            [data-testid="conversation-view"] h2,
            [data-testid="conversation-view"] h3,
            [data-testid="conversation-view"] h4,
            [data-testid="conversation-view"] th,
            [data-testid="conversation-view"] td,
            .leading-relaxed,
            .leading-relaxed p,
            .leading-relaxed li,
            .leading-relaxed th,
            .leading-relaxed td,
            .rendered-markdown,
            .rendered-markdown p,
            .rendered-markdown li,
            .prose, .prose p, .prose li, .prose th, .prose td,
            .markdown-body, .markdown-body p, .markdown-body li, .markdown-body th, .markdown-body td,
            [data-testid="user-input-step"],
            [data-testid="user-message-bubble"],
            [data-testid="user-input-step"] [data-quotable="true"],
            [data-testid="user-input-step"] .whitespace-pre-wrap,
            [data-testid="queued-messages-card"],
            [data-testid="queued-messages-card"] :is(p, li, a, strong, b, em, span, div):not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(pre):not(code):not(code *),
            [data-queued-msg-id],
            [data-queued-msg-id] :is(p, li, a, strong, b, em, span, div):not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(pre):not(code):not(code *),
            [data-testid="queued-message-drag-overlay"],
            [data-testid="queued-message-drag-overlay"] :is(p, li, a, strong, b, em, span, div):not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(pre):not(code):not(code *),
            [contenteditable="true"],
            [contenteditable="true"] p,
            [contenteditable="true"] span,
            [data-lexical-text="true"],
            label[for^="ask-opt-"],
            textarea[data-testid="ask-question-writein"] {
                font-family: ${fontStack} !important;
            }

            [data-testid="conversation-view"],
            [data-testid="conversation-view"] .leading-relaxed,
            [data-testid="conversation-view"] p:not(.text-xs),
            [data-testid="conversation-view"] li:not(.text-xs),
            [data-testid="conversation-view"] blockquote,
            [data-testid="conversation-view"] th,
            [data-testid="conversation-view"] td,
            [data-testid="conversation-view"] td > div,
            [data-testid="conversation-view"] th > div,
            .leading-relaxed,
            .leading-relaxed p,
            .leading-relaxed li,
            .leading-relaxed blockquote,
            .leading-relaxed th,
            .leading-relaxed td,
            .leading-relaxed td > div,
            .leading-relaxed th > div,
            .leading-relaxed strong,
            .leading-relaxed b,
            .leading-relaxed em,
            .leading-relaxed a,
            .leading-relaxed span:not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(.text-xs):not(code *),
            .prose, .prose p, .prose li, .prose blockquote, .prose th, .prose td, .prose strong, .prose b, .prose span:not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(code *),
            .markdown-body, .markdown-body p, .markdown-body li, .markdown-body blockquote, .markdown-body th, .markdown-body td, .markdown-body strong, .markdown-body b, .markdown-body span:not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(code *),
            [data-testid="chat-message"],
            [data-testid="chat-message"] p,
            [data-testid="chat-message"] li,
            [data-testid="chat-message"] span:not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(.text-xs),
            [data-testid="user-input-step"] p,
            [data-testid="user-input-step"] [data-quotable="true"],
            [data-testid="user-input-step"] .whitespace-pre-wrap,
            [data-testid="user-message-bubble"] [data-quotable="true"],
            [data-testid="user-message-bubble"] .whitespace-pre-wrap,
            [data-testid="user-message-bubble"] span:not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(.text-xs),
            [data-queued-msg-id] [data-queued-text-clip],
            [data-queued-msg-id] [data-queued-text-clip] :is(p, li, span, div):not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(code):not(code *),
            [contenteditable="true"],
            [contenteditable="true"] p,
            [contenteditable="true"] span,
            [data-lexical-text="true"],
            label[for^="ask-opt-"],
            textarea[data-testid="ask-question-writein"] {
                font-size: ${fs}px !important;
            }
            .leading-relaxed h1, .prose h1, .markdown-body h1, [data-testid="conversation-view"] h1 { font-size: calc(${fs}px * 1.4) !important; line-height: ${lh} !important; }
            .leading-relaxed h2, .prose h2, .markdown-body h2, [data-testid="conversation-view"] h2 { font-size: calc(${fs}px * 1.25) !important; line-height: ${lh} !important; }
            .leading-relaxed h3, .prose h3, .markdown-body h3, [data-testid="conversation-view"] h3 { font-size: calc(${fs}px * 1.12) !important; line-height: ${lh} !important; }
            .leading-relaxed h4, .prose h4, .markdown-body h4, [data-testid="conversation-view"] h4 { font-size: calc(${fs}px * 1.05) !important; line-height: ${lh} !important; }

            [data-testid="conversation-view"] p:not(.text-xs),
            [data-testid="conversation-view"] li:not(.text-xs),
            [data-testid="conversation-view"] blockquote,
            [data-testid="conversation-view"] th,
            [data-testid="conversation-view"] td,
            [data-testid="conversation-view"] td > div,
            [data-testid="conversation-view"] th > div,
            .leading-relaxed,
            .leading-relaxed p,
            .leading-relaxed li,
            .leading-relaxed blockquote,
            .leading-relaxed th,
            .leading-relaxed td,
            .leading-relaxed td > div,
            .leading-relaxed th > div,
            .leading-relaxed strong,
            .leading-relaxed b,
            .leading-relaxed em,
            .leading-relaxed a,
            .leading-relaxed span:not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(.text-xs):not(code *),
            .prose p, .prose li, .prose blockquote, .prose th, .prose td, .prose strong, .prose b, .prose span:not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(code *),
            .markdown-body p, .markdown-body li, .markdown-body blockquote, .markdown-body th, .markdown-body td, .markdown-body strong, .markdown-body b, .markdown-body span:not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(code *),
            [data-testid="chat-message"] p,
            [data-testid="chat-message"] li,
            [data-testid="chat-message"] .leading-relaxed,
            [data-testid="user-input-step"] p,
            [data-testid="user-input-step"] [data-quotable="true"],
            [data-testid="user-input-step"] .whitespace-pre-wrap,
            [data-testid="user-message-bubble"] [data-quotable="true"],
            [data-testid="user-message-bubble"] .whitespace-pre-wrap,
            [data-queued-msg-id] [data-queued-text-clip],
            [data-queued-msg-id] [data-queued-text-clip] :is(p, li, span, div):not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.katex):not(.katex *):not(code):not(code *),
            [data-lexical-text="true"],
            [contenteditable="true"],
            [contenteditable="true"] p,
            [contenteditable="true"] span,
            label[for^="ask-opt-"],
            textarea[data-testid="ask-question-writein"] {
                line-height: ${lh} !important;
            }

            [dir="rtl"] {
                direction: rtl !important;
                text-align: right !important;
                unicode-bidi: isolate;
            }
            [dir="ltr"] {
                direction: ltr !important;
                text-align: left !important;
                unicode-bidi: isolate;
            }

            /* User Prompt Bubbles: align Persian bubble card itself to the physical RIGHT edge */
            [data-testid="user-input-step"][dir="rtl"],
            [data-testid="user-input-step"][dir="rtl"] [data-ag-rtl-bubble="1"],
            [data-ag-rtl-bubble="1"],
            [data-testid="user-message-bubble"][dir="rtl"] {
                margin-left: auto !important;
                margin-right: 0 !important;
                direction: rtl !important;
                text-align: right !important;
            }
            [data-testid="user-input-step"][dir="rtl"] > div,
            [data-testid="user-input-step"][dir="rtl"] > div > div,
            [data-testid="user-message-bubble"][dir="rtl"] [data-quotable="true"],
            [data-testid="user-message-bubble"][dir="rtl"] .whitespace-pre-wrap {
                margin-left: auto !important;
                margin-right: 0 !important;
                direction: rtl !important;
                text-align: right !important;
            }
            [data-testid="user-message-bubble"][dir="rtl"] .user-input-buttons-container {
                right: auto !important;
                left: 0.25rem !important;
                margin-left: 0 !important;
                direction: ltr !important;
            }
            [data-queued-msg-id] [data-queued-text-clip][dir="rtl"],
            [data-queued-msg-id] [dir="rtl"],
            [data-testid="queued-message-drag-overlay"] [dir="rtl"] {
                direction: rtl !important;
                text-align: right !important;
                unicode-bidi: isolate !important;
            }
            [data-queued-msg-id] [data-no-drag],
            [data-queued-msg-id] [data-queued-drag-grip],
            [data-queued-msg-id] button[data-queued-action] {
                direction: ltr !important;
            }

            ${weightRule}
            ${forceRule}

            /* Table Safety: host & scroll container ALWAYS stay LTR */
            .md-table-host,
            .md-table-scroll,
            [data-md-table],
            .md-table-host .sticky,
            [data-testid="markdown-table-menu"] {
                direction: ltr !important;
            }

            /* Reversed RTL table columns & border correction */
            table[dir="rtl"] {
                direction: rtl !important;
            }
            table[dir="rtl"] th:first-child:not(:last-child),
            table[dir="rtl"] td:first-child:not(:last-child) {
                border-left-width: 1px !important;
                border-right-width: 0px !important;
            }
            table[dir="rtl"] th:last-child:not(:first-child),
            table[dir="rtl"] td:last-child:not(:first-child) {
                border-right-width: 1px !important;
                border-left-width: 0px !important;
            }
            table[dir="rtl"] th:only-child,
            table[dir="rtl"] td:only-child {
                border-left-width: 0px !important;
                border-right-width: 0px !important;
            }

            table[dir="rtl"] th:not([dir="ltr"]),
            table[dir="rtl"] td:not([dir="ltr"]),
            table[dir="rtl"] th:not([dir="ltr"]) > div,
            table[dir="rtl"] td:not([dir="ltr"]) > div,
            table th[dir="rtl"],
            table td[dir="rtl"],
            table th[dir="rtl"] > div,
            table td[dir="rtl"] > div {
                direction: rtl !important;
                text-align: right !important;
            }
            table[dir="ltr"] th:not([dir="rtl"]),
            table[dir="ltr"] td:not([dir="rtl"]),
            table[dir="ltr"] th:not([dir="rtl"]) > div,
            table[dir="ltr"] td:not([dir="rtl"]) > div,
            table th[dir="ltr"],
            table td[dir="ltr"],
            table th[dir="ltr"] > div,
            table td[dir="ltr"] > div {
                direction: ltr !important;
                text-align: left !important;
            }

            /* RTL List Padding Fix */
            ul[dir="rtl"], ol[dir="rtl"],
            [dir="rtl"] > ul:not([dir="ltr"]), [dir="rtl"] > ol:not([dir="ltr"]) {
                padding-left: 0 !important;
                padding-right: 1.5rem !important;
            }
            ul[dir="rtl"] ul[dir="rtl"], ul[dir="rtl"] ol[dir="rtl"],
            ol[dir="rtl"] ul[dir="rtl"], ol[dir="rtl"] ol[dir="rtl"] {
                padding-left: 0 !important;
                padding-right: 1.75rem !important;
            }

            /* RTL Blockquote & Markdown Alert Border Flip */
            blockquote[dir="rtl"] {
                border-left: none !important;
                border-right: 4px solid var(--border) !important;
                text-align: right !important;
            }
            .markdown-alert[dir="rtl"] {
                border-left: none !important;
                direction: rtl !important;
                text-align: right !important;
            }
            .markdown-alert[dir="rtl"] .markdown-alert-title {
                direction: rtl !important;
                text-align: right !important;
            }

            /* Prompt Lexical Input */
            [contenteditable="true"][dir="rtl"],
            [contenteditable="true"] p[dir="rtl"],
            textarea[data-testid="ask-question-writein"][dir="rtl"] {
                direction: rtl !important;
                text-align: right !important;
                unicode-bidi: isolate !important;
            }
            [contenteditable="true"][dir="ltr"],
            [contenteditable="true"] p[dir="ltr"],
            textarea[data-testid="ask-question-writein"][dir="ltr"] {
                direction: ltr !important;
                text-align: left !important;
                unicode-bidi: isolate !important;
            }

            /* Sidebar, History, Home Chat Lists, For Turn Chip & Artifact Card Summary */
            [role="navigation"][aria-label="Sidebar"] .truncate,
            [data-testid^="conversation-row-"] .truncate {
                unicode-bidi: plaintext !important;
                text-align: start !important;
            }
            [role="navigation"][aria-label="Sidebar"] .truncate[dir="rtl"],
            [data-testid^="conversation-row-"] .truncate[dir="rtl"],
            [data-testid="section-header"] .truncate[dir="rtl"],
            [data-testid="breadcrumb-segment"] .truncate[dir="rtl"],
            [data-testid="artifact-view"] [dir="rtl"],
            [data-testid="commentable-content"] [dir="rtl"],
            [data-aux-pane-open] [dir="rtl"],
            .truncate[dir="rtl"] {
                direction: rtl !important;
                text-align: right !important;
                unicode-bidi: isolate !important;
            }
            .artifact-card [dir="rtl"],
            .artifact-card > span.line-clamp-3[dir="rtl"] {
                width: 100% !important;
                align-self: stretch !important;
                direction: rtl !important;
                text-align: right !important;
                unicode-bidi: isolate !important;
            }

            /* Protect Icon Fonts */
            .codicon, [class*="codicon-"] {
                font-family: codicon !important;
            }
            .google-symbols {
                font-family: "Google Symbols" !important;
            }

            /* Protect KaTeX Math Rendering (LTR + preserve KaTeX fonts/sizing) */
            .katex,
            .katex-display,
            .md-math-display {
                direction: ltr !important;
                unicode-bidi: isolate !important;
                font-family: KaTeX_Main, "Times New Roman", serif !important;
            }
            .katex *,
            .katex-display *,
            .md-math-display * {
                direction: ltr !important;
            }

            /* Inline Code & Code Blocks Stay Strictly LTR */
            pre, code, kbd, samp,
            pre *, code *,
            .monaco-editor, .monaco-editor *,
            .monaco-diff-editor, .monaco-diff-editor *,
            .part.terminal, .part.terminal *,
            .terminal-wrapper, .terminal-wrapper *,
            .xterm, .xterm * {
                direction: ltr !important;
                text-align: left !important;
                unicode-bidi: isolate !important;
                font-family: ${codeFontStr} !important;
            }
        `;
    }

    function filterFonts(fontCatalog, query, kind) {
        const isObj = fontCatalog && !Array.isArray(fontCatalog) && typeof fontCatalog === 'object';
        const all = isObj ? (Array.isArray(fontCatalog.all) ? fontCatalog.all : []) : (Array.isArray(fontCatalog) ? fontCatalog : []);
        const preferred = isObj && Array.isArray(fontCatalog[kind]) ? fontCatalog[kind] : [];
        const preferredSet = new Set(preferred);
        const q = (query || '').trim().toLowerCase();

        // When query is empty, show OS-classified fonts for this field (e.g. lang=fa/ar for FA, spacing=mono for Code)
        if (!q && preferred.length > 0) {
            return preferred.slice(0, 60);
        }

        const prefixPref = [];
        const prefixOther = [];
        const subPref = [];
        const subOther = [];

        for (let i = 0; i < all.length; i++) {
            const name = all[i];
            const lower = name.toLowerCase();
            if (q && !lower.includes(q)) continue;
            const isPref = preferredSet.has(name);
            const isPrefix = !q || lower.startsWith(q);
            if (isPrefix && isPref) prefixPref.push(name);
            else if (isPrefix) prefixOther.push(name);
            else if (isPref) subPref.push(name);
            else subOther.push(name);
        }

        return prefixPref.concat(prefixOther, subPref, subOther).slice(0, 60);
    }

    /**
     * Lightweight themed autocomplete menu shared by App & IDE font inputs.
     * Renders zero DOM rows while closed.
     */
    function attachFontAutocomplete(doc, input, kind, getFonts, onSelect, openUpward) {
        if (!doc || !input) return { close: () => {}, destroy: () => {} };
        if (typeof input.__agyFontAutoDestroy === 'function') {
            try { input.__agyFontAutoDestroy(); } catch (_) {}
        }

        let menu = doc.getElementById('ag-rtl-font-menu');
        if (!menu) {
            menu = doc.createElement('div');
            menu.id = 'ag-rtl-font-menu';
            menu.style.cssText = `
                display: none;
                position: fixed;
                z-index: 2147483580;
                max-height: 184px;
                overflow-y: auto;
                border-radius: 6px;
                padding: 4px;
                box-sizing: border-box;
                direction: ltr;
                font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
                font-size: 12px;
                background: var(--popover, var(--vscode-editorWidget-background, #18181b));
                color: var(--popover-foreground, var(--vscode-editorWidget-foreground, #f4f4f5));
                border: 1px solid var(--border, var(--vscode-widget-border, rgba(255,255,255,0.16)));
                box-shadow: 0 10px 26px rgba(0, 0, 0, 0.42);
            `;
            (doc.body || doc.documentElement).appendChild(menu);
        }

        let activeIdx = -1;
        let currentItems = [];

        function isMine() {
            return menu._ownerInput === input && menu.style.display === 'block';
        }

        function close() {
            if (menu._ownerInput === input) {
                menu.style.display = 'none';
                menu.textContent = '';
                menu._ownerInput = null;
                activeIdx = -1;
                currentItems = [];
            }
        }

        function highlight(idx) {
            const rows = menu.children;
            for (let i = 0; i < rows.length; i++) {
                rows[i].style.background = i === idx
                    ? 'var(--secondary, var(--vscode-list-activeSelectionBackground, rgba(59,130,246,0.28)))'
                    : 'transparent';
            }
            activeIdx = idx;
            if (idx >= 0 && rows[idx] && rows[idx].scrollIntoView) {
                rows[idx].scrollIntoView({ block: 'nearest' });
            }
        }

        function pick(fontName) {
            input.value = fontName;
            close();
            if (typeof onSelect === 'function') onSelect(fontName);
        }

        function render() {
            const matches = filterFonts(getFonts(), input.value, kind);
            currentItems = matches;
            menu.textContent = '';
            if (matches.length === 0) {
                close();
                return;
            }
            const rect = input.getBoundingClientRect();
            const win = doc.defaultView;
            const vw = (win && win.visualViewport ? win.visualViewport.width : (win ? win.innerWidth : 1024)) || 1024;
            const vh = (win && win.visualViewport ? win.visualViewport.height : (win ? win.innerHeight : 768)) || 768;
            const width = Math.min(Math.max(rect.width, 168), Math.max(168, vw - 16));
            menu.style.width = width + 'px';
            menu.style.left = Math.max(6, Math.min(rect.left, vw - width - 8)) + 'px';
            const shouldFlipUp = openUpward || (vh - rect.bottom < 165 && rect.top > 165);
            if (shouldFlipUp) {
                menu.style.top = 'auto';
                menu.style.bottom = Math.max(8, vh - rect.top + 4) + 'px';
            } else {
                menu.style.bottom = 'auto';
                menu.style.top = Math.min(vh - 60, rect.bottom + 4) + 'px';
            }

            const frag = doc.createDocumentFragment();
            for (let i = 0; i < matches.length; i++) {
                const name = matches[i];
                const row = doc.createElement('div');
                row.textContent = name;
                row.style.cssText = 'padding: 5px 8px; border-radius: 4px; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;';
                row.addEventListener('mouseenter', () => highlight(i));
                row.addEventListener('mousedown', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    pick(name);
                });
                frag.appendChild(row);
            }
            menu.appendChild(frag);
            menu._ownerInput = input;
            menu.style.display = 'block';
            activeIdx = -1;
        }

        input.setAttribute('autocomplete', 'off');
        input.addEventListener('focus', render);
        input.addEventListener('input', render);
        input.addEventListener('blur', () => {
            setTimeout(() => { if (isMine()) close(); }, 120);
        });
        input.addEventListener('keydown', (e) => {
            if (!isMine()) return;
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                highlight((activeIdx + 1) % currentItems.length);
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                highlight(activeIdx <= 0 ? currentItems.length - 1 : activeIdx - 1);
            } else if (e.key === 'Enter' && activeIdx >= 0 && currentItems[activeIdx]) {
                e.preventDefault();
                e.stopPropagation();
                pick(currentItems[activeIdx]);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                close();
            }
        });

        const winObj = doc.defaultView;
        const onFontsUpdated = () => { if (isMine()) render(); };
        if (winObj && winObj.addEventListener) {
            winObj.addEventListener('suite:rtl-fonts-updated', onFontsUpdated);
        }
        const destroy = () => {
            close();
            if (winObj && winObj.removeEventListener) {
                winObj.removeEventListener('suite:rtl-fonts-updated', onFontsUpdated);
            }
            if (input.__agyFontAutoDestroy === destroy) delete input.__agyFontAutoDestroy;
        };
        input.__agyFontAutoDestroy = destroy;

        return { close, destroy, refresh: () => { if (isMine()) render(); } };
    }

    const WEIGHT_LABELS = {
        100: '100 - Thin',
        200: '200 - ExtraLight',
        300: '300 - Light',
        400: '400 - Regular',
        500: '500 - Medium',
        600: '600 - SemiBold',
        700: '700 - Bold',
        800: '800 - ExtraBold',
        900: '900 - Black'
    };
    const ALL_CSS_WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900];

    function getAvailableWeights(fontCatalog, faFont) {
        const raw = (faFont || '').trim();
        let list = ALL_CSS_WEIGHTS;
        if (raw && fontCatalog && fontCatalog.weights) {
            const base = raw.replace(/[-\s]?(?:Variable|Regular|Bold|Medium|SemiBold|Light|Thin|Black)$/i, '').trim().toLowerCase();
            const found = fontCatalog.weights[raw.toLowerCase()] || fontCatalog.weights[base];
            if (Array.isArray(found) && found.length > 0) {
                list = found;
            }
        }
        return [{ value: '', label: 'Auto' }].concat(
            list.map((w) => ({ value: String(w), label: WEIGHT_LABELS[w] || String(w) }))
        );
    }

    function getLineHeightOptions() {
        return ['1.2', '1.3', '1.4', '1.5', '1.6', '1.7', '1.8', '1.9', '2.0', '2.2', '2.4', '2.5'].map((v) => ({
            value: v,
            label: v === '1.6' ? '1.6 (Default)' : v
        }));
    }

    function getFontSizeOptions() {
        const out = [];
        for (let px = 11; px <= 24; px++) {
            const v = String(px);
            out.push({ value: v, label: px === 16 ? '16px (Default)' : `${v}px` });
        }
        return out;
    }

    function ensureGoogleFontLink(doc) {
        try {
            const d = doc || (typeof document !== 'undefined' ? document : null);
            if (!d || typeof d.createElement !== 'function') return false;
            if (d.getElementById && d.getElementById('ag-rtl-google-vazirmatn')) return true;
            const target = d.head || d.documentElement;
            if (!target || typeof target.appendChild !== 'function') return false;
            const link = d.createElement('link');
            link.id = 'ag-rtl-google-vazirmatn';
            link.rel = 'stylesheet';
            link.href = VAZIRMATN_GOOGLE_FONTS_URL;
            target.appendChild(link);
            return true;
        } catch (_) {
            return false;
        }
    }

    const api = {
        VAZIRMATN_GOOGLE_FONTS_URL,
        ensureGoogleFontLink,
        sanitizeFontOrMetric,
        buildBaseFontCSS,
        buildDynamicCSS,
        buildDisabledCSS,
        filterFonts,
        getAvailableWeights,
        getLineHeightOptions,
        getFontSizeOptions,
        attachFontAutocomplete
    };
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.__antigravityRtlStyles = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);

'use strict';

/**
 * Clean Markdown & PDF Exporter for Antigravity Chat Responses.
 * Shared by Electron main process hooks in Antigravity App and IDE.
 * Renders UTF-8 Markdown + print-friendly HTML (with bundled Vazirmatn RTL font)
 * to a private directory in /tmp via Electron BrowserWindow.printToPDF (javascript: false),
 * then opens the folder in the system file manager.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_EXPORT_MARKDOWN_BYTES = 4 * 1024 * 1024;
const RTL_CHAR_RE = /[\u0591-\u07FF\u08A0-\u08FF\uFB1D-\uFDFD\uFE70-\uFEFC]/g;
const LTR_CHAR_RE = /[A-Za-z\u00C0-\u024F\u0370-\u052F]/g;

function escapeHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function sanitizeHref(raw) {
    const val = String(raw || '').trim();
    if (!val) return '';
    try {
        const u = new URL(val);
        if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') {
            return u.toString();
        }
    } catch (_) {}
    return '';
}

function detectTextDir(text) {
    const cleaned = String(text || '')
        .replace(/`[^`]*`/g, ' ')
        .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ')
        .replace(/(?:~|\.{1,2})?(?:\/[\w.@+-]+){2,}/g, ' ');
    const rtlMatches = cleaned.match(RTL_CHAR_RE);
    const ltrMatches = cleaned.match(LTR_CHAR_RE);
    const rtlCount = rtlMatches ? rtlMatches.length : 0;
    const ltrCount = ltrMatches ? ltrMatches.length : 0;
    if (rtlCount === 0) return 'ltr';
    if (rtlCount * 2 >= ltrCount) return 'rtl';
    return 'ltr';
}

function renderInlineMarkdown(text) {
    const raw = String(text || '');
    // Extract inline code spans first so inline formatting doesn't touch code contents
    const codeTokens = [];
    const withPlaceholders = raw.replace(/`([^`\n]+)`/g, (_m, code) => {
        const idx = codeTokens.length;
        codeTokens.push(`<code class="inline-code" dir="ltr">${escapeHtml(code)}</code>`);
        return `\u0000CODE${idx}\u0000`;
    });

    let html = escapeHtml(withPlaceholders);
    // Links [label](url)
    html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, href) => {
        const safe = sanitizeHref(href.replace(/&amp;/g, '&'));
        if (!safe) return label;
        return `<a href="${escapeHtml(safe)}">${label}</a>`;
    });
    // Bold & italic
    html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    html = html.replace(/(^|[^_\w])_([^_\n]+)_(?![_\w])/g, '$1<em>$2</em>');

    html = html.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeTokens[Number(idx)] || '');
    return html;
}

function parseTableRow(line) {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparator(line) {
    const trimmed = line.trim();
    if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
    return /^\|?(?:\s*:?-+:?\s*\|)+\s*(?::?-+:?\s*\|?)?$/.test(trimmed);
}

function resolveVazirmatnFontBase64() {
    const candidates = [
        path.join(__dirname, 'Vazirmatn-Variable.woff2'),
        path.join(__dirname, '..', 'Vazirmatn-Variable.woff2'),
        path.join(__dirname, '..', 'rtl', 'Vazirmatn-Variable.woff2'),
    ];
    for (const p of candidates) {
        try {
            if (fs.existsSync(p)) return fs.readFileSync(p).toString('base64');
        } catch (_) {}
    }
    return '';
}

function markdownBodyToHtml(markdown) {
    const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;

    while (i < lines.length) {
        const line = lines[i];

        // Blank line
        if (!line.trim()) {
            i++;
            continue;
        }

        // Fenced code block
        const fenceMatch = line.match(/^\s*(```|~~~)\s*([^\s`]*).*$/);
        if (fenceMatch) {
            const fence = fenceMatch[1];
            const lang = fenceMatch[2] || '';
            i++;
            const codeLines = [];
            while (i < lines.length && !lines[i].trim().startsWith(fence)) {
                codeLines.push(lines[i]);
                i++;
            }
            if (i < lines.length) i++;
            const langTag = lang ? `<div class="code-lang">${escapeHtml(lang)}</div>` : '';
            out.push(`<pre dir="ltr">${langTag}<code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
            continue;
        }

        // Horizontal rule
        if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
            out.push('<hr>');
            i++;
            continue;
        }

        // ATX Heading
        const hMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
        if (hMatch) {
            const level = hMatch[1].length;
            const txt = hMatch[2];
            const dir = detectTextDir(txt);
            out.push(`<h${level} dir="${dir}">${renderInlineMarkdown(txt)}</h${level}>`);
            i++;
            continue;
        }

        // GFM Table
        if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
            const headers = parseTableRow(line);
            const tableTextSample = [line];
            i += 2;
            const rows = [];
            while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
                tableTextSample.push(lines[i]);
                rows.push(parseTableRow(lines[i]));
                i++;
            }
            const tDir = detectTextDir(tableTextSample.join(' '));
            const thead = `<thead><tr>${headers.map((h) => `<th dir="${detectTextDir(h)}">${renderInlineMarkdown(h)}</th>`).join('')}</tr></thead>`;
            const tbody = rows.length
                ? `<tbody>${rows.map((r) => `<tr>${headers.map((_, idx) => `<td dir="${detectTextDir(r[idx] || '')}">${renderInlineMarkdown(r[idx] || '')}</td>`).join('')}</tr>`).join('')}</tbody>`
                : '';
            out.push(`<table dir="${tDir}">${thead}${tbody}</table>`);
            continue;
        }

        // Blockquote
        if (/^\s*>\s?/.test(line)) {
            const qLines = [];
            while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
                qLines.push(lines[i].replace(/^\s*>\s?/, ''));
                i++;
            }
            const qText = qLines.join('\n');
            const dir = detectTextDir(qText);
            out.push(`<blockquote dir="${dir}">${renderInlineMarkdown(qText).replace(/\n/g, '<br>')}</blockquote>`);
            continue;
        }

        // List (ul or ol)
        if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
            const isOrdered = /^\s*\d+[.)]\s+/.test(line);
            const listTag = isOrdered ? 'ol' : 'ul';
            const items = [];
            while (i < lines.length) {
                const m = lines[i].match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)$/);
                if (m) {
                    items.push(m[1]);
                    i++;
                } else if (items.length > 0 && /^\s{2,}\S/.test(lines[i]) && !/^\s*(?:```|~~~|#{1,6}\s|>)/.test(lines[i])) {
                    items[items.length - 1] += ' ' + lines[i].trim();
                    i++;
                } else {
                    break;
                }
            }
            const listDir = detectTextDir(items.join(' '));
            const liHtml = items.map((it) => `<li dir="${detectTextDir(it)}">${renderInlineMarkdown(it)}</li>`).join('');
            out.push(`<${listTag} dir="${listDir}">${liHtml}</${listTag}>`);
            continue;
        }

        // Paragraph
        const pLines = [];
        while (
            i < lines.length &&
            lines[i].trim() !== '' &&
            !/^\s*(?:```|~~~|#{1,6}\s|>\s?|(?:[-*+]|\d+[.)])\s+|(?:---|\*\*\*|___)\s*$)/.test(lines[i]) &&
            !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
        ) {
            pLines.push(lines[i]);
            i++;
        }
        const pText = pLines.join('\n');
        const dir = detectTextDir(pText);
        out.push(`<p dir="${dir}">${renderInlineMarkdown(pText).replace(/\n/g, '<br>')}</p>`);
    }

    return out.join('\n');
}

function markdownToPrintableHtml(markdown, opts = {}) {
    const title = String(opts.title || 'Antigravity Response').trim();
    const exportedAt = opts.exportedAt || new Date().toISOString().replace('T', ' ').slice(0, 19);
    const fontB64 = opts.fontBase64 !== undefined ? opts.fontBase64 : resolveVazirmatnFontBase64();
    const docDir = detectTextDir(markdown);
    const titleDir = detectTextDir(title);
    const bodyHtml = markdownBodyToHtml(markdown);

    const fontFaceCss = fontB64
        ? `@font-face { font-family: 'Vazirmatn'; src: url('data:font/woff2;base64,${fontB64}') format('woff2'); font-weight: 100 900; font-style: normal; font-display: block; }\n`
        : '';

    return `<!DOCTYPE html>
<html dir="${docDir}">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Vazirmatn:wght@100..900&display=swap">
<style>
${fontFaceCss}
* { box-sizing: border-box; }
html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #111827;
    font-family: 'Vazirmatn', system-ui, -apple-system, 'Segoe UI', Roboto, 'Noto Sans Arabic', sans-serif;
    font-size: 13.5px;
    line-height: 1.7;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
}
.doc-wrap {
    max-width: 780px;
    margin: 0 auto;
    padding: 20px 26px 28px;
}
.doc-header {
    border-bottom: 1px solid #e5e7eb;
    padding-bottom: 10px;
    margin-bottom: 18px;
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
}
.doc-title {
    font-size: 16px;
    font-weight: 700;
    color: #0f172a;
}
.doc-meta {
    font-size: 11px;
    color: #6b7280;
    direction: ltr;
    white-space: nowrap;
}
h1, h2, h3, h4, h5, h6 {
    color: #0f172a;
    margin: 16px 0 8px;
    line-height: 1.35;
    font-weight: 700;
    break-after: avoid;
}
h1 { font-size: 1.45em; border-bottom: 1px solid #e5e7eb; padding-bottom: 4px; }
h2 { font-size: 1.25em; }
h3 { font-size: 1.1em; }
p { margin: 0 0 10px; }
ul, ol { margin: 0 0 12px; padding-inline-start: 22px; }
li { margin: 3px 0; }
blockquote {
    margin: 10px 0;
    padding: 8px 14px;
    background: #f8fafc;
    border-inline-start: 3px solid #3b82f6;
    color: #334155;
    border-radius: 4px;
}
code.inline-code {
    font-family: 'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.88em;
    background: #f1f5f9;
    color: #0f172a;
    padding: 1px 5px;
    border-radius: 4px;
    border: 1px solid #e2e8f0;
    unicode-bidi: isolate;
}
pre {
    margin: 10px 0 14px;
    padding: 12px 14px;
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    font-family: 'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11.5px;
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
    overflow-wrap: anywhere;
    direction: ltr;
    text-align: left;
    break-inside: avoid;
}
pre .code-lang {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.4px;
    color: #64748b;
    margin-bottom: 6px;
    border-bottom: 1px solid #e2e8f0;
    padding-bottom: 3px;
}
table {
    width: 100%;
    border-collapse: collapse;
    margin: 12px 0;
    font-size: 12.5px;
    break-inside: avoid;
}
th, td {
    border: 1px solid #cbd5e1;
    padding: 6px 10px;
    text-align: start;
    vertical-align: top;
}
th {
    background: #f1f5f9;
    font-weight: 600;
}
a { color: #2563eb; text-decoration: none; }
hr { border: none; border-top: 1px solid #e5e7eb; margin: 14px 0; }
</style>
</head>
<body>
<div class="doc-wrap">
    <div class="doc-header">
        <div class="doc-title" dir="${titleDir}">${escapeHtml(title)}</div>
        <div class="doc-meta">${escapeHtml(exportedAt)}</div>
    </div>
    <div class="doc-body">
${bodyHtml}
    </div>
</div>
</body>
</html>`;
}

function buildSafeExportDir(baseTmp = os.tmpdir(), title = '') {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const slug = String(title || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 28);
    const prefix = `antigravity-response-${stamp}${slug ? '-' + slug : ''}-`;
    const rootTmp = path.resolve(baseTmp || '/tmp');
    fs.mkdirSync(rootTmp, { recursive: true });
    const dir = fs.mkdtempSync(path.join(rootTmp, prefix));
    try { fs.chmodSync(dir, 0o700); } catch (_) {}
    return dir;
}

async function renderHtmlToPdfBuffer(htmlContent, BrowserWindow) {
    if (!BrowserWindow) throw new Error('BrowserWindow unavailable');
    const tmpHtmlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-export-html-'));
    try { fs.chmodSync(tmpHtmlDir, 0o700); } catch (_) {}
    const tmpHtmlPath = path.join(tmpHtmlDir, `preview-${crypto.randomBytes(6).toString('hex')}.html`);
    fs.writeFileSync(tmpHtmlPath, htmlContent, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    let win = null;
    try {
        win = new BrowserWindow({
            show: false,
            width: 920,
            height: 1200,
            backgroundColor: '#ffffff',
            webPreferences: {
                javascript: false,
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
            },
        });
        await win.loadFile(tmpHtmlPath);
        const pdfBuf = await win.webContents.printToPDF({
            printBackground: true,
            pageSize: 'A4',
            margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 },
        });
        return pdfBuf;
    } finally {
        try { if (win && !win.isDestroyed()) win.destroy(); } catch (_) {}
        try { fs.rmSync(tmpHtmlDir, { recursive: true, force: true }); } catch (_) {}
    }
}

async function exportResponseBundle(rawPayload, deps = {}) {
    let data = rawPayload;
    if (typeof rawPayload === 'string') {
        if (Buffer.byteLength(rawPayload, 'utf8') > MAX_EXPORT_MARKDOWN_BYTES) {
            throw new Error('Export payload exceeds size limit');
        }
        data = JSON.parse(rawPayload);
    }
    const markdown = String(data?.markdown || '').trim();
    if (!markdown) throw new Error('Empty response markdown');
    if (Buffer.byteLength(markdown, 'utf8') > MAX_EXPORT_MARKDOWN_BYTES) {
        throw new Error('Markdown exceeds size limit');
    }
    const title = String(data?.title || 'Antigravity Response').slice(0, 120);
    const baseTmp = deps.baseTmp || os.tmpdir();
    const openFolder = deps.openFolder !== false;

    const exportDir = buildSafeExportDir(baseTmp, title);
    const mdPath = path.join(exportDir, 'response.md');
    const pdfPath = path.join(exportDir, 'response.pdf');

    fs.writeFileSync(mdPath, markdown + '\n', { encoding: 'utf8', mode: 0o600 });

    const html = markdownToPrintableHtml(markdown, { title, fontBase64: deps.fontBase64 });
    let pdfWritten = false;
    if (typeof deps.renderPdf === 'function') {
        const buf = await deps.renderPdf(html);
        fs.writeFileSync(pdfPath, buf, { mode: 0o600 });
        pdfWritten = true;
    } else if (deps.BrowserWindow) {
        const buf = await renderHtmlToPdfBuffer(html, deps.BrowserWindow);
        fs.writeFileSync(pdfPath, buf, { mode: 0o600 });
        pdfWritten = true;
    }

    if (openFolder && deps.shell && typeof deps.shell.openPath === 'function') {
        void deps.shell.openPath(exportDir);
    }

    return { ok: true, exportDir, mdPath, pdfPath: pdfWritten ? pdfPath : null };
}

module.exports = {
    detectTextDir,
    markdownBodyToHtml,
    markdownToPrintableHtml,
    buildSafeExportDir,
    exportResponseBundle,
};

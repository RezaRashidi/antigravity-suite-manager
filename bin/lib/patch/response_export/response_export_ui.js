/**
 * Clean Copy (strip tool execution logs) & Save Response Button (Markdown + PDF in /tmp).
 * Pure DOM builders (Trusted Types safe, DOM-only).
 */
(function (root) {
    'use strict';

    const _C = root.__AntigravitySuiteUICommon || {};
    const {
        scope: _suiteFeaturesScope,
        registerUiAttachCallback,
        showActionToast,
        setExpSnapshot,
        isExpFlagEnabled,
    } = _C;

    const TOOL_SUMMARY_PATTERNS = [
        /^Ran\s+(?:command(?::|\s|$)|[A-Za-z0-9_'"`/.~-].*)$/i,
        /^Searched\s+(?:for\s+"[^"]*"|for\s+files:|files$|web(?::|\s|$)).*$/i,
        /^(?:Code|Internal)\s+search(?::|$).*$/i,
        /^Listed\s+directory\s+\S+.*$/i,
        /^(?:Browser\s+task|Opened\s+browser|Read\s+URL|Invoked\s+subagent|Generated\s+image)(?::|\s|$).*$/i,
        /^Git\s+commit$/i,
        /^Used\s+(?:MCP\s+)?tool(?::|\s|$).*$/i,
        /^Worked\s+for\s+\d+.*$/i,
        /^(?:Viewed|Edited|Created|Deleted)\s+(?:<unknown>|~\/|\/|\.{1,2}\/|[A-Za-z0-9_.-]+\/[A-Za-z0-9_./:-]+|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}(?::[L\d-]+)?)$/i,
    ];

    function isToolExecutionSummaryLine(line) {
        const s = String(line || '').trim();
        if (!s) return false;
        if (/^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s?|```|~~~|\*\*|__|\|)/.test(s)) return false;
        if (/[\u0591-\u08FF]/.test(s)) return false;
        return TOOL_SUMMARY_PATTERNS.some((re) => re.test(s));
    }

    function stripToolExecutionText(rawText) {
        const text = String(rawText || '').replace(/\r\n?/g, '\n');
        if (!text.trim()) return '';
        const lines = text.split('\n');
        const keptSegments = [];
        let inFence = false;
        let fenceMarker = '';
        let plainBuf = [];

        const flushPlain = () => {
            if (!plainBuf.length) return;
            const chunk = plainBuf.join('\n');
            plainBuf = [];
            const paragraphs = chunk.split(/\n{2,}/);
            const cleanParas = [];
            for (const para of paragraphs) {
                const pLines = para.split('\n');
                const nonEmpty = pLines.filter((l) => l.trim() !== '');
                if (!nonEmpty.length) continue;
                if (nonEmpty.every(isToolExecutionSummaryLine)) continue;
                let start = 0;
                while (start < pLines.length && (pLines[start].trim() === '' || isToolExecutionSummaryLine(pLines[start]))) {
                    start++;
                }
                let end = pLines.length;
                while (end > start && (pLines[end - 1].trim() === '' || isToolExecutionSummaryLine(pLines[end - 1]))) {
                    end--;
                }
                const trimmed = pLines.slice(start, end).join('\n').trim();
                if (trimmed) cleanParas.push(trimmed);
            }
            if (cleanParas.length) keptSegments.push(cleanParas.join('\n\n'));
        };

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const fm = line.match(/^\s*(```+|~~~+)/);
            if (fm) {
                if (!inFence) {
                    flushPlain();
                    inFence = true;
                    fenceMarker = fm[1][0];
                    plainBuf.push(line);
                } else if (fm[1][0] === fenceMarker) {
                    plainBuf.push(line);
                    keptSegments.push(plainBuf.join('\n'));
                    plainBuf = [];
                    inFence = false;
                    fenceMarker = '';
                } else {
                    plainBuf.push(line);
                }
            } else {
                plainBuf.push(line);
            }
        }
        if (inFence && plainBuf.length) keptSegments.push(plainBuf.join('\n'));
        else flushPlain();

        return keptSegments.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
    }

    function extractCleanMarkdownFromSteps(steps) {
        if (!Array.isArray(steps) || !steps.length) return '';
        const parts = [];
        for (const item of steps) {
            if (!item || typeof item !== 'object') continue;
            const st = item.step;
            if (st && typeof st === 'object') {
                const c = st.case;
                const val = st.value;
                if (c === 'plannerResponse' && val) {
                    const txt = String(val.response || val.modifiedResponse || '').trim();
                    if (txt) parts.push(txt);
                } else if (c === 'notifyUser' && val) {
                    const txt = String(val.notificationContent || '').trim();
                    if (txt) parts.push(txt);
                }
                continue;
            }
            if (item.plannerResponse && typeof item.plannerResponse === 'object') {
                const txt = String(item.plannerResponse.response || item.plannerResponse.modifiedResponse || '').trim();
                if (txt) parts.push(txt);
            } else if (item.notifyUser && typeof item.notifyUser === 'object') {
                const txt = String(item.notifyUser.notificationContent || '').trim();
                if (txt) parts.push(txt);
            }
        }
        return parts.join('\n\n').trim();
    }

    function extractStepsFromToolbarFiber(toolbarEl) {
        try {
            let cur = toolbarEl;
            for (let depth = 0; cur && depth < 5; depth++, cur = cur.parentElement) {
                const fk = Object.keys(cur).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
                let fiber = fk ? cur[fk] : null;
                for (let hop = 0; fiber && hop < 28; hop++, fiber = fiber.return) {
                    const mp = fiber.memoizedProps;
                    if (mp && Array.isArray(mp.steps) && mp.steps.length > 0) return mp.steps;
                    const pp = fiber.pendingProps;
                    if (pp && Array.isArray(pp.steps) && pp.steps.length > 0) return pp.steps;
                }
            }
        } catch (_) {}
        return null;
    }

    function serializeInlineNodeToMd(node) {
        if (!node) return '';
        if (node.nodeType === 3) return node.nodeValue || '';
        if (node.nodeType !== 1) return '';
        const tag = node.tagName;
        if (tag === 'BR') return '\n';
        if (tag === 'CODE') return '`' + (node.textContent || '') + '`';
        let inner = '';
        for (const ch of node.childNodes || []) inner += serializeInlineNodeToMd(ch);
        if (tag === 'STRONG' || tag === 'B') return inner ? `**${inner}**` : '';
        if (tag === 'EM' || tag === 'I') return inner ? `*${inner}*` : '';
        if (tag === 'A') {
            const href = node.getAttribute?.('href') || '';
            return href && /^(https?:|mailto:|#)/i.test(href.trim()) ? `[${inner || href}](${href})` : inner;
        }
        return inner;
    }

    function serializeBlockNodeToMd(node) {
        if (!node || node.nodeType !== 1) return '';
        if (node.matches?.('[data-testid="worked-for-collapsible"], [data-testid="tool-group-collapsible"], [data-testid="turn-cards-container"], [data-testid="cascade-system-message-toolbar"], .suite-turn-telemetry-row, button, style, script, [data-testid="user-input-step"]')) {
            return '';
        }
        const tag = node.tagName;
        if (/^H[1-6]$/.test(tag)) {
            const lvl = Number(tag[1]);
            const txt = serializeInlineNodeToMd(node).trim();
            return txt ? `${'#'.repeat(lvl)} ${txt}` : '';
        }
        if (tag === 'PRE') {
            const codeEl = node.querySelector('code');
            const cls = (codeEl?.className || node.className || '');
            const lm = cls.match(/language-([A-Za-z0-9_+-]+)/);
            const lang = lm ? lm[1] : '';
            const rawCode = (codeEl ? codeEl.textContent : node.textContent) || '';
            return '```' + lang + '\n' + rawCode.replace(/\n$/, '') + '\n```';
        }
        if (tag === 'BLOCKQUOTE') {
            const inner = serializeInlineNodeToMd(node).trim();
            return inner ? inner.split('\n').map((l) => `> ${l}`).join('\n') : '';
        }
        if (tag === 'UL' || tag === 'OL') {
            const ordered = tag === 'OL';
            const lines = [];
            let idx = 1;
            for (const ch of node.children || []) {
                if (ch.tagName === 'LI') {
                    const txt = serializeInlineNodeToMd(ch).trim();
                    if (txt) lines.push(ordered ? `${idx++}. ${txt}` : `- ${txt}`);
                }
            }
            return lines.join('\n');
        }
        if (tag === 'TABLE') {
            const rows = Array.from(node.querySelectorAll('tr'));
            if (!rows.length) return '';
            const mdRows = rows.map((tr) => {
                const cells = Array.from(tr.children).map((c) => serializeInlineNodeToMd(c).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim());
                return `| ${cells.join(' | ')} |`;
            });
            if (mdRows.length >= 1) {
                const cols = rows[0].children.length || 1;
                mdRows.splice(1, 0, `| ${Array(cols).fill('---').join(' | ')} |`);
            }
            return mdRows.join('\n');
        }
        if (tag === 'HR') return '---';
        if (tag === 'P') return serializeInlineNodeToMd(node).trim();

        const sub = [];
        for (const ch of node.children || []) {
            const part = serializeBlockNodeToMd(ch);
            if (part) sub.push(part);
        }
        return sub.join('\n\n');
    }

    function extractCleanDomMarkdown(toolbarEl) {
        try {
            const turnRoot = toolbarEl?.closest?.('[data-turn-content]') || toolbarEl?.parentElement?.parentElement;
            if (!turnRoot) return '';
            const article = turnRoot.querySelector('[role="article"][aria-label="Agent response"], [data-testid="agent-response"]') || turnRoot;
            const blocks = [];
            const mdRoots = Array.from(article.querySelectorAll('.prose, .markdown-body, .rendered-markdown, .leading-relaxed'));
            const topRoots = mdRoots.filter((item) => !mdRoots.some((other) => other !== item && other.contains(item)));
            const scanTargets = topRoots.length ? topRoots : [article];
            for (const r of scanTargets) {
                if (r.closest('[data-testid="worked-for-collapsible"], [data-testid="tool-group-collapsible"], [data-testid="turn-cards-container"], [data-testid="cascade-system-message-toolbar"]')) continue;
                const txt = serializeBlockNodeToMd(r).trim();
                if (txt) blocks.push(txt);
            }
            return stripToolExecutionText(blocks.join('\n\n'));
        } catch (_) {
            return '';
        }
    }

    function extractCleanResponseMarkdown(toolbarEl) {
        const steps = extractStepsFromToolbarFiber(toolbarEl);
        if (steps) {
            const fromSteps = extractCleanMarkdownFromSteps(steps);
            if (fromSteps) return fromSteps;
        }
        return extractCleanDomMarkdown(toolbarEl);
    }

    function createSvgIcon(pathD, vb = '0 0 24 24', fillMode = false) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', '15');
        svg.setAttribute('height', '15');
        svg.setAttribute('viewBox', vb);
        svg.setAttribute('aria-hidden', 'true');
        svg.style.cssText = 'display:block;pointer-events:none;';
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        p.setAttribute('d', pathD);
        if (fillMode) {
            p.setAttribute('fill', 'currentColor');
        } else {
            p.setAttribute('fill', 'none');
            p.setAttribute('stroke', 'currentColor');
            p.setAttribute('stroke-width', '2');
            p.setAttribute('stroke-linecap', 'round');
            p.setAttribute('stroke-linejoin', 'round');
        }
        svg.appendChild(p);
        return svg;
    }

    function mountResponseCopyAndSave(isEnabledFn, sendExportFn) {
        if (window.__SUITE_COPY_SAVE_MOUNTED__) return;
        window.__SUITE_COPY_SAVE_MOUNTED__ = true;

        const enabledCheck = typeof isEnabledFn === 'function' ? isEnabledFn : () => true;
        let pendingCleanCopy = null;

        _suiteFeaturesScope.on(document, 'click', (e) => {
            if (!enabledCheck()) return;
            const copyBtn = e.target?.closest?.('[data-testid="cascade-system-message-toolbar"] button[aria-label="Copy"], [data-testid="cascade-system-message-toolbar"] button[aria-label="Copied"]');
            if (!copyBtn) return;
            const toolbar = copyBtn.closest('[data-testid="cascade-system-message-toolbar"]');
            if (!toolbar) return;
            const cleanMd = extractCleanResponseMarkdown(toolbar);
            pendingCleanCopy = { markdown: cleanMd || '', ts: Date.now() };
        }, true);

        try {
            const clip = navigator?.clipboard;
            const clipProto = typeof Clipboard !== 'undefined' ? Clipboard.prototype : (clip ? Object.getPrototypeOf(clip) : null);
            const origProtoWrite = clipProto && typeof clipProto.writeText === 'function' ? clipProto.writeText : null;
            const origInstWrite = clip && typeof clip.writeText === 'function' ? clip.writeText.bind(clip) : null;
            if ((origInstWrite || origProtoWrite) && !(clip?.writeText?.__suiteCleanCopyWrapped)) {
                const wrappedWriteText = function (rawText) {
                    let finalText = rawText;
                    if (enabledCheck() && pendingCleanCopy && (Date.now() - pendingCleanCopy.ts < 1200)) {
                        const snap = pendingCleanCopy;
                        pendingCleanCopy = null;
                        finalText = snap.markdown ? snap.markdown : stripToolExecutionText(rawText);
                    }
                    if (origProtoWrite && this && this === clip) return origProtoWrite.call(this, finalText);
                    if (origInstWrite) return origInstWrite(finalText);
                    return origProtoWrite.call(this, finalText);
                };
                wrappedWriteText.__suiteCleanCopyWrapped = true;
                let attached = false;
                if (clip) {
                    try { clip.writeText = wrappedWriteText; attached = clip.writeText === wrappedWriteText; } catch (_) {}
                    if (!attached) {
                        try { Object.defineProperty(clip, 'writeText', { value: wrappedWriteText, configurable: true, writable: true }); attached = true; } catch (_) {}
                    }
                }
                if (!attached && clipProto) {
                    try { Object.defineProperty(clipProto, 'writeText', { value: wrappedWriteText, configurable: true, writable: true }); } catch (_) {}
                }
            }
        } catch (_) {}

        try {
            if (typeof document.execCommand === 'function' && !document.execCommand.__suiteCleanCopyWrapped) {
                const origExec = document.execCommand.bind(document);
                const wrappedExec = function (cmd, showUI, val) {
                    if (cmd === 'copy' && enabledCheck() && pendingCleanCopy && (Date.now() - pendingCleanCopy.ts < 1200)) {
                        const snap = pendingCleanCopy;
                        pendingCleanCopy = null;
                        const active = document.activeElement;
                        if (active && active.tagName === 'TEXTAREA' && typeof active.value === 'string') {
                            active.value = snap.markdown ? snap.markdown : stripToolExecutionText(active.value);
                            active.select?.();
                        }
                    }
                    return origExec(cmd, showUI, val);
                };
                wrappedExec.__suiteCleanCopyWrapped = true;
                document.execCommand = wrappedExec;
            }
        } catch (_) {}

        const SAVE_ICON_D = 'M12 3v11m0 0l-4-4m4 4l4-4M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2';
        const CHECK_ICON_D = 'M5 13l4 4L19 7';

        function resolveExportTitle(_toolbar, md) {
            const firstHeading = String(md || '').match(/^#{1,3}\s+(.+)$/m)?.[1]?.trim();
            if (firstHeading) return firstHeading.slice(0, 80);
            const hdr = document.querySelector('[data-testid="section-header"] .truncate, title')?.textContent?.trim();
            if (hdr && hdr !== 'Antigravity') return hdr.slice(0, 80);
            return 'Antigravity Response';
        }

        const attachedToolbars = new WeakSet();
        let lastSaveEnabled = null;

        function attachSaveButtons() {
            const enabled = enabledCheck();
            if (lastSaveEnabled !== enabled) {
                lastSaveEnabled = enabled;
                const existingBtns = document.querySelectorAll('.suite-response-save-btn');
                for (const b of existingBtns) b.style.display = enabled ? '' : 'none';
            }
            if (!enabled) return;
            const toolbars = document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]');
            for (const toolbar of toolbars) {
                if (attachedToolbars.has(toolbar)) continue;
                attachedToolbars.add(toolbar);
                if (toolbar.querySelector('.suite-response-save-btn')) continue;
                const copyBtn = toolbar.querySelector('button[aria-label="Copy"], button[aria-label="Copied"]');
                if (!copyBtn || !copyBtn.parentElement) continue;

                const saveBtn = document.createElement('button');
                saveBtn.type = 'button';
                saveBtn.className = 'suite-response-save-btn text-secondary-foreground hover:text-foreground transition-colors cursor-pointer inline-flex items-center justify-center rounded-md h-7 w-7 hover:bg-muted/60';
                saveBtn.setAttribute('aria-label', 'Save response (Markdown & PDF)');
                saveBtn.setAttribute('title', 'Save MD & PDF to /tmp');
                saveBtn.style.cssText = 'background:transparent;border:none;padding:0;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:6px;';
                saveBtn.appendChild(createSvgIcon(SAVE_ICON_D));

                saveBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    if (typeof sendExportFn !== 'function') {
                        showActionToast('Export bridge unavailable in this frame');
                        return;
                    }
                    let md = extractCleanResponseMarkdown(toolbar);
                    if (!md) {
                        showActionToast('No clean response text found');
                        return;
                    }
                    const title = resolveExportTitle(toolbar, md);
                    sendExportFn({ markdown: md, title });
                    saveBtn.replaceChildren(createSvgIcon(CHECK_ICON_D));
                    saveBtn.style.color = '#10b981';
                    showActionToast('Saving response.md & response.pdf to /tmp...');
                    clearTimeout(saveBtn._resetTid);
                    saveBtn._resetTid = setTimeout(() => {
                        saveBtn.replaceChildren(createSvgIcon(SAVE_ICON_D));
                        saveBtn.style.color = '';
                    }, 2000);
                });

                copyBtn.insertAdjacentElement('afterend', saveBtn);
            }
        }

        attachSaveButtons();
        registerUiAttachCallback(attachSaveButtons);
        _suiteFeaturesScope.on(window, 'suite:flags-updated', attachSaveButtons);
        _suiteFeaturesScope.interval(() => {
            if (!document.hidden) attachSaveButtons();
        }, 30000);
        _suiteFeaturesScope.add(() => {
            window.__SUITE_COPY_SAVE_MOUNTED__ = false;
        });
    }

    const exportsObj = {
        stripToolExecutionText,
        extractCleanMarkdownFromSteps,
        mountResponseCopyAndSave,
    };
    root.__antigravitySuiteFeatures = Object.assign(root.__antigravitySuiteFeatures || {}, exportsObj);
    root.__antigravityResponseExport = exportsObj;
    root.__antigravityMountResponseExport = function mountResponseExportModule(payload, sendExportFn) {
        if (payload && typeof setExpSnapshot === 'function') setExpSnapshot(payload);
        if (root.__AGY_RESPONSE_EXPORT_LOADED__) return;
        root.__AGY_RESPONSE_EXPORT_LOADED__ = true;
        mountResponseCopyAndSave(
            () => (typeof isExpFlagEnabled === 'function' ? isExpFlagEnabled('enable-clean-copy-and-save', true) : true),
            sendExportFn
        );
    };
})(typeof window !== 'undefined' ? window : globalThis);

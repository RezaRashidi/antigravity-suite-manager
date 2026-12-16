function formatAbortReasonForUI(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^[a-z][a-z0-9_]{2,64}$/.test(s)) return s;
    let code = 0;
    let extracted = '';
    if (s.startsWith('{') || s.includes('"error"') || s.includes('"message"')) {
        try {
            const doc = JSON.parse(s);
            if (doc && typeof doc === 'object') {
                const errObj = doc.error && typeof doc.error === 'object' ? doc.error : null;
                code = Number((errObj && errObj.code) || doc.code || 0) || 0;
                extracted = String(
                    (errObj && (errObj.message || errObj.status || errObj.type)) ||
                    (typeof doc.error === 'string' ? (doc.error_description ? `${doc.error}: ${doc.error_description}` : doc.error) : '') ||
                    doc.message ||
                    doc.detail ||
                    ''
                ).trim();
            }
        } catch (_) {}
        if (!extracted) {
            const cm = s.match(/"code"\s*:\s*(\d{3})/);
            if (cm) code = Number(cm[1]) || 0;
            const mm = s.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/) ||
                s.match(/"error"\s*:\s*"((?:[^"\\]|\\.)*)"/) ||
                s.match(/"detail"\s*:\s*"((?:[^"\\]|\\.)*)"/) ||
                s.match(/"reason"\s*:\s*"([A-Z0-9_]+)"/) ||
                s.match(/"status"\s*:\s*"([A-Z0-9_]+)"/);
            if (mm) {
                try { extracted = JSON.parse('"' + mm[1] + '"'); } catch (_) { extracted = mm[1].replace(/\\"/g, '"'); }
            }
        }
    }
    if (!extracted) {
        if (/<html|<!doctype|<title/i.test(s)) {
            const tm = s.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
            extracted = (tm ? tm[1] : s).replace(/<[^>]+>/g, ' ').replace(/[!1]+$/, '').trim();
        } else {
            extracted = s;
        }
    }
    extracted = extracted.replace(/\s+/g, ' ').trim();
    if (!extracted) return code >= 100 && code <= 599 ? `HTTP ${code}` : '';
    if (code >= 100 && code <= 599) {
        const low = extracted.toLowerCase();
        if (!low.startsWith(`http ${code}`) && !low.startsWith(`error ${code}`)) {
            extracted = `HTTP ${code}: ${extracted}`;
        }
    }
    if (extracted.length > 160) {
        let cut = extracted.slice(0, 157);
        const sp = cut.lastIndexOf(' ');
        if (sp >= 80) cut = cut.slice(0, sp);
        extracted = cut.replace(/[\s,;:-]+$/, '') + '...';
    }
    return extracted;
}

// 5. Speed & Per-Turn Telemetry Pill
function mountSpeedTelemetry(isEnabledFn) {
    if (window.__SUITE_SPEED_MOUNTED__) return;
    window.__SUITE_SPEED_MOUNTED__ = true;
    let lastData = null;
    let popOpen = false;
    let popNode = null;

    const ns = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(ns, 'svg');
    icon.setAttribute('width', '14');
    icon.setAttribute('height', '14');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('fill', 'none');
    icon.setAttribute('stroke', 'currentColor');
    icon.setAttribute('stroke-width', '2');
    icon.setAttribute('stroke-linecap', 'round');
    icon.setAttribute('stroke-linejoin', 'round');
    icon.style.cssText = 'flex-shrink:0;';
    const needle = document.createElementNS(ns, 'path');
    needle.setAttribute('d', 'm12 14 4-4');
    const arc = document.createElementNS(ns, 'path');
    arc.setAttribute('d', 'M3.34 19a10 10 0 1 1 17.32 0');
    icon.appendChild(arc);
    icon.appendChild(needle);

    if (!document.getElementById('suite-speed-telemetry-style')) {
        const st = document.createElement('style');
        st.id = 'suite-speed-telemetry-style';
        st.textContent = `
            #suite-speed-telemetry-pill .suite-telemetry-txt { display: none; }
            #suite-speed-telemetry-pill[data-has-metrics="1"] .suite-telemetry-txt { display: inline; }
            #suite-speed-telemetry-pill[data-compact-bar="1"] .suite-telemetry-txt { display: none !important; }
            html[data-suite-telemetry="1"] [data-testid="agent-response"] {
                position: relative !important;
                padding-bottom: 22px !important;
            }
            html[data-suite-telemetry="1"] [data-testid="agent-response"] > .suite-turn-telemetry-row {
                position: absolute;
                left: 0;
                right: 0;
                bottom: 2px;
                height: 16px;
                line-height: 16px;
                padding-left: inherit;
                padding-right: inherit;
                box-sizing: border-box;
                contain: layout style;
                font-size: 10.5px;
                opacity: 0.62;
                font-variant-numeric: tabular-nums;
                direction: ltr;
                display: flex;
                gap: 8px;
                align-items: center;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            html[data-suite-telemetry="0"] .suite-turn-telemetry-row {
                display: none !important;
            }
            @container input-footer (max-width: 560px) {
                #suite-speed-telemetry-pill .suite-telemetry-txt { display: none !important; }
            }
            @media (max-width: 640px) {
                #suite-speed-telemetry-pill .suite-telemetry-txt { display: none !important; }
            }
        `;
        (document.head || document.documentElement).appendChild(st);
    }

    const txt = el('span', 'font-variant-numeric:tabular-nums;font-size:11px;font-weight:500;white-space:nowrap;', '', { className: 'suite-telemetry-txt' });
    const pill = el('button', 'display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;min-width:28px;padding:0 6px;border-radius:999px;border:none;background:transparent;color:inherit;cursor:pointer;font-size:11px;opacity:0.82;', [icon, txt], {
        id: 'suite-speed-telemetry-pill',
        type: 'button',
        className: 'flex cursor-pointer items-center h-7 gap-1 rounded-full px-1.5 text-xs text-secondary-foreground select-none outline-none hover:bg-muted transition-colors',
        title: 'Generation Speed, TTFT & Per-Turn Telemetry',
    });

    if (typeof document !== 'undefined' && document.head && !document.getElementById('suite-speed-pop-style')) {
        const pst = document.createElement('style');
        pst.id = 'suite-speed-pop-style';
        pst.textContent = [
            '@keyframes suite-pop-in{from{opacity:0;transform:translateY(4px) scale(0.985);}to{opacity:1;transform:none;}}',
            '.suite-speed-popover{animation:suite-pop-in 140ms cubic-bezier(0.16,1,0.3,1) both;transform-origin:bottom left;scrollbar-width:none;-webkit-font-smoothing:antialiased;}',
            '.suite-speed-popover::-webkit-scrollbar{display:none;}',
            '.suite-speed-popover.suite-pop-closing{opacity:0 !important;transform:translateY(3px) scale(0.985) !important;pointer-events:none !important;transition:opacity 110ms cubic-bezier(0.16,1,0.3,1),transform 110ms cubic-bezier(0.16,1,0.3,1) !important;}',
            '.suite-speed-popover button{transition:background-color 130ms ease,color 130ms ease,opacity 130ms ease;}',
            '.suite-speed-popover button:hover{filter:brightness(0.96);}',
        ].join('');
        document.head.appendChild(pst);
    }

    function closePop() {
        popOpen = false;
        if (!popNode) return;
        const closing = popNode;
        popNode = null;
        if (closing.isConnected && closing.classList && typeof closing.classList.add === 'function' && typeof setTimeout === 'function') {
            closing.classList.add('suite-pop-closing');
            setTimeout(() => { try { closing.remove(); } catch (_) {} }, 115);
        } else {
            try { closing.remove(); } catch (_) {}
        }
    }
    _suiteFeaturesScope.add(closePop);

    function renderPop() {
        if (!popNode) return;
        popNode.replaceChildren();
        const dark = isDarkSurface(popNode);
        const priClr = dark ? '#3B82F6' : '#1A73E8';
        const fgClr = dark ? '#f4f4f5' : '#0a0a0c';
        const mutClr = dark ? '#a1a1aa' : '#65656e';
        const secBg = dark ? 'rgba(255,255,255,0.08)' : 'rgba(10,10,12,0.055)';
        const borderClr = dark ? 'rgba(255,255,255,0.10)' : 'rgba(10,10,12,0.09)';
        const clrOk = dark ? '#34d399' : '#047857';
        const clrWarn = dark ? '#f59e0b' : '#b45309';
        const clrErr = dark ? '#f87171' : '#b91c1c';
        const d = lastData || {};
        const decSpeed = d.decodeTokPerSec || d.avgTokPerSec || 0;
        const liveBadge = d.isStreaming && !d.tokPerSec
            ? `${d.streamPhase === 'thinking' ? 'Thinking' : 'Waiting'} ${fmtMs(d.liveElapsedMs)}`
            : (d.tokPerSec ? `${d.tokPerSec} t/s` : 'Idle');
        popNode.appendChild(el('div', `display:flex;justify-content:space-between;align-items:center;gap:8px;padding-bottom:6px;margin-bottom:6px;border-bottom:1px solid ${borderClr};`, [
            el('span', `font-weight:600;font-size:12.5px;color:${fgClr};`, 'Speed & Telemetry'),
            el('span', `font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;padding:2px 8px;border-radius:9999px;background:${secBg};color:${mutClr};`, liveBadge),
        ]));
        const rows = [
            ['TTFT (latest / P50)', `${fmtMs(d.ttftMs)}${d.ttftMedianMs ? ` / P50 ${fmtMs(d.ttftMedianMs)}` : ''}`],
            ['Last Prompt Dur.', d.lastTurnPromptWallMs ? `${(d.lastTurnPromptWallMs / 1000).toFixed(1)}s (AI ${((d.lastTurnDurationMs || 0) / 1000).toFixed(1)}s${d.lastTurnToolExecMs > 0 ? ` · Tools ${(d.lastTurnToolExecMs / 1000).toFixed(1)}s` : ''}${d.lastTurnToolsCount > 0 ? ` · ${d.lastTurnToolsCount} tools` : ''})` : (d.lastTurnDurationMs ? `${(d.lastTurnDurationMs / 1000).toFixed(1)}s` : '-')],
            ['Stream Decode (Out+Think)', decSpeed ? `${decSpeed} t/s` : '-', '', 'Post-TTFT generation rate including thinking tokens (buffered bursts excluded)'],
            ['Wall E2E (w/ TTFT)', d.e2eTokPerSec ? `${d.tokPerSec ? d.e2eTokPerSec : '~' + d.e2eTokPerSec} t/s${d.lastTurnRateQuality === 'buffered' ? ' (buffered)' : ''}` : '-', '', d.lastTurnRateQuality === 'buffered' ? 'Buffered burst detected: upstream server/thinking held chunks before flushing together, so inflated decode rate is hidden and safe end-to-end throughput (with TTFT) is shown.' : 'End-to-end throughput across total request duration including TTFT'],
            d.stallMs > 0 ? ['Thinking/Stall', `${fmtMs(d.stallMs)} pause (kept)`, '', 'In-stream server thinking pauses >2.5s kept inside stream duration'] : null,
            d.watchdogExtendedMs > 0 ? ['Watchdog Mode', `Adaptive ${Math.round(d.watchdogExtendedMs / 1000)}s (cache kept)`, '', 'Same-account adaptive watchdog preserves prompt cache'] : null,
            d.quarantinedCount > 0 ? ['Filtered Samples', `${d.quarantinedCount} short/outlier excluded`] : null,
            ['Session Cache Hit', `${d.cacheHitPct || 0}% (saved ${fmtUsd(d.cacheSavingsUsd)})`],
            (() => {
                const cs = String(d.lastTurnCacheStatus || 'unknown');
                if (cs === 'hit') return ['Last Turn Cache', `CACHED · ${d.lastTurnCacheHitPct || 0}% (${fmtTok(d.lastTurnCacheReadTokens)} / ${fmtTok(d.lastTurnPromptTokens)})`, clrOk];
                if (cs === 'miss') return ['Last Turn Cache', `NOT CACHED · 0% (0 / ${fmtTok(d.lastTurnPromptTokens)})`, clrWarn];
                if (cs === 'below_min') return ['Last Turn Cache', `<1024 tok (${fmtTok(d.lastTurnPromptTokens)}, min not met)`, ''];
                if (cs === 'pending') return ['Last Turn Cache', d.promptCacheKeyActive ? 'Checking (cache key active)...' : 'Checking stream usage...', ''];
                return null;
            })(),
            ['Session Spend', `${fmtUsd(d.sessionCostUsd)} (${d.turns || 0} turns)`],
            (() => {
                const totTok = Number(d.totalTokens || 0) || ((d.promptTokens || 0) + (d.cachedTokens || 0) + (d.outputTokens || 0));
                if (totTok <= 0) return null;
                const tokTip = `${fmtTok(d.promptTokens)} in · ${fmtTok(d.cachedTokens)} cache · ${fmtTok(d.outputTokens)} out${(d.thoughtsTokens || 0) > 0 ? ` · ${fmtTok(d.thoughtsTokens)} think` : ''}`;
                return ['Total Tokens', `${fmtTok(totTok)} (${fmtTok(d.promptTokens)}/${fmtTok(d.cachedTokens)}/${fmtTok(d.outputTokens)})`, '', tokTip];
            })(),
            (() => {
                const accs = Array.isArray(d.accounts) ? d.accounts : [];
                const prim = d.accountDisplayEmail || formatUsageAccountLabel(d.accountEmail) || 'Default';
                if (accs.length > 1) return ['Accounts', `${accs.length} accounts · active: ${prim}`, '', accs.map((a) => `${a.displayEmail || a.email}: ${fmtTok(a.totalTokens)}`).join('\n')];
                return ['Account', d.provider ? `${prim} · ${d.provider}` : prim];
            })(),
        ].filter(Boolean);
        for (const [k, v, valColor, tip] of rows) {
            popNode.appendChild(el('div', 'display:flex;justify-content:space-between;align-items:baseline;gap:10px;padding:2px 0;font-size:11.5px;', [
                el('span', 'opacity:0.7;white-space:nowrap;flex-shrink:0;', k),
                el('span', `font-variant-numeric:tabular-nums;font-weight:500;white-space:nowrap;text-align:right;overflow:hidden;text-overflow:ellipsis;min-width:0;${valColor ? `color:${valColor};` : ''}`, v, { title: tip || String(v) }),
            ], tip ? { title: tip } : null));
        }
        const popAccs = Array.isArray(d.accounts) ? d.accounts : [];
        if (popAccs.length > 0) {
            popNode.appendChild(el('div', 'margin-top:6px;font-size:10.5px;font-weight:600;opacity:0.72;', `By Account (${popAccs.length})`));
            for (const a of popAccs.slice(0, 12)) {
                const accLbl = formatUsageAccountLabel(a.displayEmail || a.email || 'Unbound');
                const cntLbl = (a.turns || 0) > 0 ? `${a.turns} turns` : `${a.steps || 0} req`;
                const tip = `${a.displayEmail || a.email}${a.provider ? ` (${a.provider})` : ''}\n${a.turns || 0} turns · ${a.steps || 0} API reqs\n${fmtTok(a.inputTokens)} in · ${fmtTok(a.cacheReadTokens)} cache · ${fmtTok(a.outputTokens)} out\nCache: ${a.cacheHitPct || 0}% · Saved: ${fmtUsd(a.savingsUsd)}`;
                popNode.appendChild(el('div', 'display:flex;justify-content:space-between;gap:8px;font-size:10.5px;opacity:0.88;padding:1px 0;', [
                    el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:195px;', accLbl),
                    el('span', 'font-variant-numeric:tabular-nums;white-space:nowrap;flex-shrink:0;', `${cntLbl} · ${fmtTok(a.totalTokens)} · ${fmtUsd(a.costUsd)}`),
                ], { title: tip }));
            }
        }
        const popMods = Array.isArray(d.models) ? d.models : [];
        if (popMods.length > 0) {
            popNode.appendChild(el('div', 'margin-top:6px;font-size:10.5px;font-weight:600;opacity:0.72;', `By Model (${popMods.length})`));
            for (const m of popMods.slice(0, 12)) {
                const cntLbl = (m.turns || 0) > 0 ? `${m.turns} turns` : `${m.steps || 0} req`;
                const tip = `${m.model}\n${m.turns || 0} turns · ${m.steps || 0} API reqs\n${fmtTok(m.inputTokens)} in · ${fmtTok(m.cacheReadTokens)} cache · ${fmtTok(m.outputTokens)} out${(m.thoughtsTokens || 0) > 0 ? ` · ${fmtTok(m.thoughtsTokens)} think` : ''}\nCache: ${m.cacheHitPct || 0}% · Speed: ${m.decodeTokPerSec || 0} t/s`;
                popNode.appendChild(el('div', 'display:flex;justify-content:space-between;gap:8px;font-size:10.5px;opacity:0.88;padding:1px 0;', [
                    el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:205px;', m.model || 'unknown'),
                    el('span', 'font-variant-numeric:tabular-nums;white-space:nowrap;flex-shrink:0;', `${cntLbl} · ${fmtTok(m.totalTokens)} · ${fmtUsd(m.costUsd)}`),
                ], { title: tip }));
            }
        }
const isCtxTargetApplicable = d.contextTargetApplicable !== false;
const compactCtxCap = (isCtxTargetApplicable ? Number((d.contextTarget !== undefined ? d.contextTarget : globalThis.__SUITE_CONTEXT_TARGET) || 0) : 0) || d.contextLimit || 256000;
        const liveCtxTok = Number(d.currentContextTokens ?? d.lastTurnContext ?? 0);
        const highContext = liveCtxTok >= Math.min(160000, Math.round(compactCtxCap * 0.72));
        if (highContext) {
            const dark = isDarkSurface(popNode);
            const hintCss = dark
                ? 'margin-top:6px;padding:5px 8px;border-radius:6px;background:rgba(16,185,129,0.16);border:1px solid rgba(16,185,129,0.42);color:#6ee7b7;font-size:10.5px;font-weight:500;overflow-wrap:anywhere;'
                : 'margin-top:6px;padding:5px 8px;border-radius:6px;background:#d1fae5;border:1px solid #059669;color:#065f46;font-size:10.5px;font-weight:600;overflow-wrap:anywhere;';
            popNode.appendChild(el('div', hintCss, `High Context (${fmtTok(liveCtxTok)}) — Compact Chat cuts repeat token cost`));
        }
        if (Array.isArray(d.cacheAnomalies) && d.cacheAnomalies.length > 0) {
            const lastA = d.cacheAnomalies[d.cacheAnomalies.length - 1];
            const dark = isDarkSurface(popNode);
            const alertCss = dark
                ? 'margin-top:6px;padding:5px 7px;border-radius:6px;background:rgba(245,158,11,0.22);border:1px solid rgba(245,158,11,0.48);color:#fde68a;font-size:10.5px;font-weight:500;'
                : 'margin-top:6px;padding:5px 7px;border-radius:6px;background:#fef3c7;border:1px solid #d97706;color:#78350f;font-size:10.5px;font-weight:600;';
            const prefix = lastA.cause === 'compaction' ? 'Post-Compact Cache Reset' : 'Cold Cache Miss';
            popNode.appendChild(el('div', alertCss, `${prefix}: ${lastA.prevHitPct}% -> ${lastA.hitPct}% (-${lastA.dropPct}%)`));
        }
        if (d.lastTurnRateQuality === 'buffered' && !d.tokPerSec && d.e2eTokPerSec > 0) {
            const dark = isDarkSurface(popNode);
            const bufCss = dark
                ? 'margin-top:6px;padding:5px 7px;border-radius:6px;background:rgba(245,158,11,0.16);border:1px solid rgba(245,158,11,0.40);color:#fcd34d;font-size:10.5px;line-height:1.35;'
                : 'margin-top:6px;padding:5px 7px;border-radius:6px;background:#fef3c7;border:1px solid #d97706;color:#78350f;font-size:10.5px;line-height:1.35;';
            popNode.appendChild(el('div', bufCss, 'Buffered burst: upstream/thinking held chunks until flush — safe ~E2E rate (with TTFT) shown instead of inflated decode speed.', { 'data-suite-buffered-note': '1' }));
        }
        if (Array.isArray(d.subagents) && d.subagents.length > 0) {
            const subSum = d.subagentSummary || {};
            const subTot = Number(subSum.totalTokens || 0) || d.subagents.reduce((a, x) => a + Number(x.tokens || 0), 0);
            const subCost = Number(subSum.costUsd ?? d.subagents.reduce((a, x) => a + Number(x.costUsd || 0), 0));
            popNode.appendChild(el('div', 'margin-top:7px;font-size:10.5px;font-weight:600;opacity:0.75;display:flex;justify-content:space-between;gap:8px;', [
                el('span', '', `Subagents (${d.subagents.length})`),
                el('span', 'font-variant-numeric:tabular-nums;', `${fmtTok(subTot)} · ${fmtUsd(subCost)}`),
            ]));
            for (const s of d.subagents.slice(0, 4)) {
                popNode.appendChild(el('div', 'display:flex;justify-content:space-between;gap:8px;font-size:10.5px;opacity:0.85;padding:1px 0;', [
                    el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:175px;', `${s.role} (${s.state})`),
                    el('span', 'font-variant-numeric:tabular-nums;white-space:nowrap;flex-shrink:0;', `${fmtTok(s.tokens)} · ${fmtUsd(s.costUsd)}`),
                ]));
            }
            if ((d.combinedTokens || 0) > 0) {
                popNode.appendChild(el('div', 'display:flex;justify-content:space-between;gap:8px;font-size:10.5px;font-weight:600;opacity:0.9;margin-top:3px;padding-top:3px;border-top:1px dashed var(--border,rgba(128,128,128,0.2));', [
                    el('span', '', 'Combined (Main + Sub)'),
                    el('span', 'font-variant-numeric:tabular-nums;white-space:nowrap;', `${fmtTok(d.combinedTokens)} · ${fmtUsd(d.combinedCostUsd)}`),
                ]));
            }
        }

        // Context size control: global Context Target ONLY applies to Google OAuth; other providers use per-account/per-model controls
        const ctxRow = el('div', 'margin-top:8px;padding-top:7px;border-top:1px solid var(--border,rgba(128,128,128,0.2));display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;');
        if (isCtxTargetApplicable) {
            const activeTarget = Number((d.contextTarget !== undefined ? d.contextTarget : globalThis.__SUITE_CONTEXT_TARGET) || 0);
            ctxRow.appendChild(el('span', 'font-size:10.5px;opacity:0.75;white-space:nowrap;flex-shrink:0;', 'Google Context Size'));
            const segWrap = el('div', 'display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end;flex:1;min-width:0;');
            for (const opt of [
                { v: 0, l: 'Auto' },
                { v: 128000, l: '128K' },
                { v: 160000, l: '160K' },
                { v: 192000, l: '192K' },
                { v: 256000, l: '256K' },
                { v: 500000, l: '500K' },
                { v: 1000000, l: '1M' },
            ]) {
                const active = activeTarget === opt.v;
                const b = el('button', `padding:3px 8px;min-height:24px;border-radius:9999px;border:none;background:${active ? priClr : secBg};color:${active ? '#ffffff' : fgClr};cursor:pointer;font-size:10.5px;white-space:nowrap;font-weight:${active ? 600 : 500};`, opt.l, { type: 'button' });
                b.addEventListener('click', async () => {
                    await applyContextTargetSetting(opt.v);
                    if (!lastData) lastData = {};
                    lastData.contextTarget = opt.v;
                    renderPop();
                    void refresh();
                });
                segWrap.appendChild(b);
            }
            ctxRow.appendChild(segWrap);
        } else {
            const prov = String(d.provider || '').toLowerCase();
            const targetTab = prov === 'custom_endpoint' ? 'models' : (prov === 'gemini_api_key' ? 'gemini_key' : 'codex');
            ctxRow.appendChild(el('span', `font-size:10.5px;color:${mutClr};white-space:nowrap;`, `Context Limit: ${fmtTok(d.contextLimit || 200000)}`));
            const cfgBtn = el('button', `padding:4px 10px;border-radius:8px;border:none;background:${secBg};color:${fgClr};cursor:pointer;font-size:10.5px;font-weight:500;`, 'Configure...', { type: 'button', title: 'Configure context window for this account or model' });
            cfgBtn.addEventListener('click', () => {
                window.dispatchEvent(new CustomEvent('antigravity:open-turbo-tab', { detail: { tab: targetTab } }));
            });
            ctxRow.appendChild(cfgBtn);
        }
        popNode.appendChild(ctxRow);

        const actionStatus = el('div', `margin-top:5px;font-size:10px;color:${mutClr};min-height:0;`);
        const cleanAbort = formatAbortReasonForUI(d.lastAbortReason);
        if (cleanAbort) {
            const abCss = dark
                ? 'margin-top:6px;padding:6px 8px;border-radius:8px;background:rgba(239,68,68,0.16);border:1px solid rgba(239,68,68,0.35);color:#fca5a5;font-size:10.5px;font-weight:500;word-break:break-word;line-height:1.38;'
                : 'margin-top:6px;padding:6px 8px;border-radius:8px;background:rgba(220,38,38,0.08);border:1px solid rgba(220,38,38,0.22);color:#b91c1c;font-size:10.5px;font-weight:500;word-break:break-word;line-height:1.38;';
            const suffix = d.stallLoopDetected ? ' — circuit breaker active (manual check advised)' : '';
            popNode.appendChild(el('div', abCss, `Last Stream Aborted: ${cleanAbort}${suffix}`));
        }
        const actionsRow = el('div', 'margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;');
        if (d.isStreaming) {
            const abortBtn = el('button', `padding:6px 10px;border-radius:8px;border:none;background:${dark ? 'rgba(239,68,68,0.18)' : 'rgba(220,38,38,0.10)'};color:${clrErr};cursor:pointer;font-size:11px;font-weight:600;white-space:nowrap;`, 'Abort Stream', { type: 'button', title: 'Immediately abort stalled upstream generation stream' });
            abortBtn.addEventListener('click', async () => {
                abortBtn.disabled = true;
                actionStatus.textContent = 'Aborting active stream...';
                try {
                    const r = await agyExpFetch(`${getRouterBase()}/api/usage/abort-stream`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ cascadeId: d.cascadeId || detectActiveCascadeId() || '' }),
                    });
                    const j = await r.json().catch(() => ({}));
                    actionStatus.textContent = j.aborted ? 'Stream aborted cleanly.' : 'No active stream found.';
                    setTimeout(() => { void refresh(); }, 250);
                } catch (_) {
                    actionStatus.textContent = 'Failed to reach router.';
                } finally {
                    abortBtn.disabled = false;
                }
            });
            actionsRow.appendChild(abortBtn);
        }
        const compactBtn = el('button', `padding:6px 10px;border-radius:8px;border:none;background:${secBg};color:${fgClr};cursor:pointer;font-size:11px;font-weight:500;white-space:nowrap;`, 'Compact Chat', { type: 'button', title: 'Run /compact on active conversation' });
        compactBtn.addEventListener('click', () => {
            triggerCompactChat(actionStatus, () => { setTimeout(closePop, 180); });
        });
        const auditBtn = el('button', `padding:6px 10px;border-radius:8px;border:none;background:${secBg};color:${fgClr};cursor:pointer;font-size:11px;font-weight:500;white-space:nowrap;`, 'Audit', { type: 'button', title: 'Open Session Audit for current chat' });
        auditBtn.addEventListener('click', () => { closePop(); openUsageDashboardModal(d.accountEmail || 'all', 'audit', d.cascadeId || detectActiveCascadeId()); });
        const dashBtn = el('button', `flex:1;padding:6px 12px;border-radius:8px;border:none;background:${priClr};color:#ffffff;cursor:pointer;font-size:11px;font-weight:500;white-space:nowrap;`, 'Usage Dashboard', { type: 'button' });
        dashBtn.addEventListener('click', () => { closePop(); openUsageDashboardModal(d.accountEmail || 'all', 'overview'); });
        actionsRow.appendChild(compactBtn);
        actionsRow.appendChild(auditBtn);
        actionsRow.appendChild(dashBtn);
        popNode.appendChild(actionsRow);
        popNode.appendChild(actionStatus);
    }

    pill.addEventListener('click', (e) => {
        e.stopPropagation();
        if (popOpen) { closePop(); return; }
        popOpen = true;
        const dark = isDarkSurface(document.body);
        const popBg = dark ? '#18181b' : '#ffffff';
        const popFg = dark ? '#f4f4f5' : '#0a0a0c';
        const popBorder = dark ? 'rgba(255,255,255,0.10)' : 'rgba(10,10,12,0.09)';
        const popShadow = dark ? '0 10px 28px rgba(0,0,0,0.48)' : '0 10px 26px rgba(10,10,12,0.10), 0 1px 3px rgba(10,10,12,0.05)';
        popNode = el('div', `position:fixed;z-index:2147483580;width:440px;max-width:calc(100vw - 16px);max-height:min(76dvh,calc(100dvh - 24px));overflow-y:auto;overscroll-behavior:contain;box-sizing:border-box;padding:10px 12px;border-radius:10px;background:${popBg};color:${popFg};border:1px solid ${popBorder};box-shadow:${popShadow};font-family:"Google Sans",Inter,system-ui,-apple-system,sans-serif;font-size:12px;direction:ltr;`, null, { className: 'suite-speed-popover' });
        document.body.appendChild(popNode);
        renderPop();
        const r = pill.getBoundingClientRect();
        const vw = window.visualViewport?.width || window.innerWidth || 1024;
        const vh = window.visualViewport?.height || window.innerHeight || 768;
        const popW = Math.min(popNode.offsetWidth || 416, vw - 16);
        const popH = Math.min(popNode.offsetHeight || 260, vh - 16);
        popNode.style.left = Math.round(Math.max(8, Math.min(vw - popW - 8, r.left))) + 'px';
        const topAbove = r.top - popH - 8;
        popNode.style.top = Math.round(topAbove >= 8 ? topAbove : Math.max(8, Math.min(vh - popH - 8, r.bottom + 8))) + 'px';
    });
    _suiteFeaturesScope.on(document, 'click', (e) => { if (popOpen && popNode && !popNode.contains(e.target) && !pill.contains(e.target)) closePop(); });

    const cidCache = new Map();
    let reqSeq = 0;

    function applyPillData(d) {
        lastData = d;
        try { window.dispatchEvent(new CustomEvent('suite:usage-active', { detail: d })); } catch (_) {}
        const parts = [];
        if (d.tokPerSec > 0) parts.push(`${d.tokPerSec} t/s`);
        else if (d.e2eTokPerSec > 0) parts.push(`~${d.e2eTokPerSec} t/s`);
        else if (d.isStreaming && d.liveElapsedMs >= 1000) parts.push(`${d.streamPhase === 'thinking' ? 'Think' : 'Wait'} ${fmtMs(d.liveElapsedMs)}`);
        if (d.ttftMs > 0) parts.push(d.ttftMs >= 1000 ? `${(d.ttftMs / 1000).toFixed(1)}s` : `${d.ttftMs}ms`);
        if (d.lastTurnCacheStatus === 'hit' && (d.lastTurnCacheHitPct > 0 || d.cacheHitPct > 0)) {
            parts.push(`${Math.round(d.lastTurnCacheHitPct || d.cacheHitPct)}%`);
        } else if (d.lastTurnCacheStatus === 'miss') {
            parts.push('MISS');
        } else if (d.cacheHitPct > 0) {
            parts.push(`${Math.round(d.cacheHitPct)}%`);
        }
        pill.style.color = (d.isStreaming && !d.tokPerSec && d.liveElapsedMs >= 60000) ? '#f59e0b' : 'inherit';
        if (parts.length > 0) {
            const summary = parts.join(' · ');
            txt.textContent = summary;
            pill.dataset.hasMetrics = '1';
            pill.title = `${summary} — Generation Speed, TTFT & Per-Turn Telemetry`;
        } else {
            txt.textContent = '';
            pill.dataset.hasMetrics = '0';
            pill.title = 'Generation Speed, TTFT & Per-Turn Telemetry';
        }
        if (popOpen) renderPop();
    }

    async function refresh() {
        const enabled = isEnabledFn();
        document.documentElement.dataset.suiteTelemetry = enabled ? '1' : '0';
        pill.style.display = enabled ? 'inline-flex' : 'none';
        if (!enabled) return;
        const cid = detectActiveCascadeId(pill);
        const mySeq = ++reqSeq;
        try {
            const res = await agyExpFetch(`${getRouterBase()}/api/usage/active?cascadeId=${encodeURIComponent(cid || '')}`);
            if (!res.ok) return;
            const d = await res.json();
            if (mySeq !== reqSeq) return;
            if (cid) {
                if (cidCache.size >= 16) cidCache.delete(cidCache.keys().next().value);
                cidCache.set(cid, d);
            }
            applyPillData(d);
        } catch (_) {}
    }

    let observedFooter = null;
    let footerRo = null;
    function syncCompactBar() {
        const box = pill.closest('.agy-composer-footer') || pill.parentElement?.parentElement || pill.parentElement;
        const w = box ? box.clientWidth : window.innerWidth;
        pill.dataset.compactBar = (w > 0 && w < 540) ? '1' : '0';
    }

    function resolveTelemetryAnchor() {
        const activeView =
            document.querySelector('[data-testid="conversation-view"]:not([hidden])') ||
            document.querySelector('[data-testid="conversation-view"]');
        const scope = activeView || document;

        // 1. Canonical placement: right-side toolbar group inside .agy-composer-footer (consistent across empty & active chats)
        const footer = scope.querySelector('.agy-composer-footer') || document.querySelector('.agy-composer-footer');
        if (footer && footer.lastElementChild) {
            const rightRow = footer.lastElementChild;
            const nativeCtx = rightRow.querySelector('[data-suite-context-indicator="native"]');
            const idePill = rightRow.querySelector('#suite-ide-context-cost-pill');
            const anchorBtn = nativeCtx || idePill;
            if (anchorBtn) return { parent: rightRow, beforeNode: anchorBtn.nextSibling };
            // Place directly before the Send button (last element in rightRow)
            return { parent: rightRow, beforeNode: rightRow.lastElementChild };
        }

        // 2. Fallback (IDE webview or older UI)
        const idePill = scope.querySelector('#suite-ide-context-cost-pill') || document.getElementById('suite-ide-context-cost-pill');
        if (idePill && idePill.parentElement) return { parent: idePill.parentElement, beforeNode: idePill.nextSibling };
        const ctxNative = scope.querySelector('[data-suite-context-indicator="native"]') || document.querySelector('[data-suite-context-indicator="native"]');
        if (ctxNative && ctxNative.parentElement) return { parent: ctxNative.parentElement, beforeNode: ctxNative.nextSibling };
        return null;
    }

    function attach() {
        const enabled = isEnabledFn();
        document.documentElement.dataset.suiteTelemetry = enabled ? '1' : '0';
        if (!enabled) { pill.style.display = 'none'; return; }
        pill.style.display = 'inline-flex';
        const slot = resolveTelemetryAnchor();
        if (!slot || !slot.parent) return;
        const wrongOrder = Boolean(slot.beforeNode && slot.beforeNode !== pill && pill.nextSibling !== slot.beforeNode);
        if (pill.parentElement !== slot.parent || wrongOrder) {
            slot.parent.insertBefore(pill, (slot.beforeNode && slot.beforeNode !== pill) ? slot.beforeNode : null);
            void wrappedRefresh();
        }
        const box = pill.closest('.agy-composer-footer') || slot.parent?.parentElement || slot.parent;
        if (box && box !== observedFooter && typeof ResizeObserver === 'function') {
            if (footerRo) footerRo.disconnect();
            observedFooter = box;
            footerRo = new ResizeObserver(syncCompactBar);
            footerRo.observe(box);
        }
        syncCompactBar();
    }
    function findScrollableContainer(node) {
        let cur = node && node.parentElement;
        while (cur && cur !== document.body && cur !== document.documentElement) {
            if (cur.scrollHeight > cur.clientHeight + 2) {
                const cs = typeof getComputedStyle === 'function' ? getComputedStyle(cur) : null;
                if (!cs || cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cs.overflowY === 'overlay') {
                    return cur;
                }
            }
            cur = cur.parentElement;
        }
        return null;
    }
    function updateTurnMeta(turnsList) {
        if (!isEnabledFn() || !Array.isArray(turnsList) || !turnsList.length) return;
        const nodes = Array.from(document.querySelectorAll('[data-testid="agent-response"]'));
        if (!nodes.length) return;

        const turnsByUserStep = new Map();
        for (const t of turnsList) {
            if (t && t.userStepIndex != null && Number.isFinite(Number(t.userStepIndex))) {
                turnsByUserStep.set(Number(t.userStepIndex), t);
            }
        }

        const hasStepAttrs = turnsByUserStep.size > 0 && nodes.some((n) => n.parentElement?.querySelector?.('[data-testid="user-message"][data-step-index]'));
        const completedIndexMap = new Map();
        if (!hasStepAttrs) {
            let cIdx = 0;
            for (let i = 0; i < nodes.length; i++) {
                const n = nodes[i];
                const h6 = n.querySelector(':scope > h6');
                const working = h6 && h6.textContent === 'Agent working';
                const hasSteps = Boolean(n.querySelector('[data-step-rows] > *'));
                if (!(working && !hasSteps)) {
                    completedIndexMap.set(n, cIdx++);
                }
            }
        }
        const fallbackOffset = Math.max(0, turnsList.length - completedIndexMap.size);

        let scroller = null;
        let prevScrollTop = 0;
        let prevScrollHeight = 0;
        let wasNearBottom = false;
        let scrollerMeasured = false;
        const ensureScrollerBaseline = () => {
            if (scrollerMeasured) return;
            scrollerMeasured = true;
            scroller = findScrollableContainer(nodes[0]);
            if (scroller) {
                prevScrollTop = scroller.scrollTop;
                prevScrollHeight = scroller.scrollHeight;
                wasNearBottom = (prevScrollHeight - prevScrollTop - scroller.clientHeight) <= 24;
            }
        };

        let didMutate = false;
        for (let i = 0; i < nodes.length; i++) {
            const n = nodes[i];
            let t = null;
            if (hasStepAttrs) {
                const userEl = n.parentElement?.querySelector?.('[data-testid="user-message"][data-step-index]');
                const rawIdx = userEl?.getAttribute?.('data-step-index');
                const userStepIdx = rawIdx != null ? Number(rawIdx) : NaN;
                if (Number.isFinite(userStepIdx)) {
                    t = turnsByUserStep.get(userStepIdx) || null;
                }
            } else {
                const cPos = completedIndexMap.get(n);
                if (cPos !== undefined) t = turnsList[fallbackOffset + cPos] || null;
            }

            if (!t) {
                const stale = n.querySelector(':scope > .suite-turn-telemetry-row');
                if (stale) { ensureScrollerBaseline(); stale.remove(); didMutate = true; }
                delete n.dataset.suiteTurnMeta;
                continue;
            }
            const dispModel = (t.model && String(t.model).toLowerCase() !== 'unknown') ? t.model : 'model';
            const speedBadge = t.tokPerSec > 0
                ? `${t.tokPerSec} t/s${t.e2eTokPerSec > 0 ? ` (${t.e2eTokPerSec} e2e)` : ''}`
                : (t.e2eTokPerSec > 0 ? `~${t.e2eTokPerSec} t/s${t.rateQuality === 'buffered' ? ' (buffered e2e)' : ' e2e'}` : null);
            const sig = `${dispModel}|${t.outputTokens}|${t.thoughtsTokens || 0}|${t.cacheHitPct}|${t.tokPerSec}|${t.e2eTokPerSec || 0}|${t.rateQuality || ''}|${t.genMs || 0}|${t.ttftMs || 0}|${t.promptWallMs || 0}|${t.toolsCount || 0}|${t.steps || 0}|${t.anomaly ? 1 : 0}`;
            if (n.dataset.suiteTurnMeta === sig) continue;
            ensureScrollerBaseline();
            n.dataset.suiteTurnMeta = sig;
            let badge = n.querySelector(':scope > .suite-turn-telemetry-row');
            if (!badge) {
                badge = el('div', 'opacity:0.62;', null, { className: 'suite-turn-telemetry-row' });
                n.appendChild(badge);
            }
            didMutate = true;
            const cacheBadge = (t.cacheHitPct > 0 || t.cacheStatus === 'hit')
                ? `${t.cacheHitPct}% cached`
                : (t.cacheStatus === 'miss' ? 'not cached' : (t.cacheStatus === 'below_min' ? '<1K no cache' : '0% cached'));
            const parts = [
                dispModel,
                speedBadge,
                `${fmtTok(t.inputTokens + t.cacheReadTokens)} in / ${fmtTok(t.outputTokens)} out${(t.thoughtsTokens || 0) > 0 ? ` (${fmtTok(t.thoughtsTokens)} think)` : ''}`,
                cacheBadge,
                t.anomaly ? 'cache drop' : null,
            ].filter(Boolean);
            badge.textContent = parts.join(' · ');
            const tipParts = [];
            if (t.tokPerSec > 0) tipParts.push(`Stream Decode: ${t.tokPerSec} t/s (${(Number(t.genMs || 0) / 1000).toFixed(1)}s)`);
            if (t.e2eTokPerSec > 0) tipParts.push(`Wall E2E: ${t.e2eTokPerSec} t/s (${(Number(t.durationMs || 0) / 1000).toFixed(1)}s)`);
            if (t.ttftMs > 0) tipParts.push(`TTFT: ${(t.ttftMs / 1000).toFixed(2)}s`);
            if (t.steps > 1) tipParts.push(`Steps: ${t.steps}`);
            if (t.toolsCount > 0) tipParts.push(`Tools: ${t.toolsCount}`);
            if (t.promptWallMs > 0) tipParts.push(`Prompt Total: ${(t.promptWallMs / 1000).toFixed(1)}s`);
            if (t.toolWaitMs > 0) tipParts.push(`Server pauses (>2.5s): ${(t.toolWaitMs / 1000).toFixed(1)}s`);
            if (t.rateQuality === 'buffered') {
                tipParts.push('Buffered burst: chunks flushed together after pre-TTFT thinking or upstream hold — showing safe ~E2E speed instead of inflated decode');
            } else if (t.rateQuality && t.rateQuality !== 'ok') {
                tipParts.push(`Sample: ${t.rateQuality}`);
            }
            badge.title = tipParts.join(' | ');
        }
        if (didMutate && scroller) {
            const deltaH = scroller.scrollHeight - prevScrollHeight;
            if (Math.abs(deltaH) > 0.5) {
                scroller.scrollTop = wasNearBottom
                    ? Math.max(0, scroller.scrollHeight - scroller.clientHeight)
                    : Math.max(0, prevScrollTop + deltaH);
            }
        }
    }
    const origRefresh = refresh;
    const wrappedRefresh = async () => {
        if (document.hidden) return;
        await origRefresh();
        if (lastData && Array.isArray(lastData.turnsList)) updateTurnMeta(lastData.turnsList);
    };
    let lastObservedCid = detectActiveCascadeId(pill) || '';
    let wasWorking = false;
    let lastImmediateAt = 0;
    let finishRetryTid = null;
    const triggerImmediateRefresh = (force) => {
        const now = Date.now();
        if (!force && (now - lastImmediateAt) < 450) return;
        lastImmediateAt = now;
        void wrappedRefresh();
    };
    const onDomActivity = () => {
        attach();
        if (!isEnabledFn() || document.hidden) return;
        const cid = detectActiveCascadeId(pill) || '';
        const nodes = document.querySelectorAll('[data-testid="agent-response"]');
        let workingNow = false;
        for (let i = nodes.length - 1; i >= 0 && i >= nodes.length - 2; i--) {
            const h6 = nodes[i].querySelector(':scope > h6');
            if (h6 && h6.textContent === 'Agent working') { workingNow = true; break; }
        }
        if (cid && cid !== lastObservedCid) {
            lastObservedCid = cid;
            const cached = cidCache.get(cid);
            if (cached) {
                applyPillData(cached);
                if (Array.isArray(cached.turnsList)) updateTurnMeta(cached.turnsList);
            } else {
                lastData = null;
            }
            triggerImmediateRefresh(true);
        } else if (wasWorking && !workingNow) {
            triggerImmediateRefresh(true);
            if (finishRetryTid) clearTimeout(finishRetryTid);
            finishRetryTid = setTimeout(() => {
                finishRetryTid = null;
                const lastNode = document.querySelectorAll('[data-testid="agent-response"]');
                const tail = lastNode.length ? lastNode[lastNode.length - 1] : null;
                if (tail && !tail.querySelector(':scope > .suite-turn-telemetry-row')) {
                    triggerImmediateRefresh(true);
                }
            }, 850);
        } else if (!workingNow && nodes.length > 0) {
            const tail = nodes[nodes.length - 1];
            if (tail && !tail.dataset.suiteTurnMeta) {
                triggerImmediateRefresh(false);
            }
        }
        wasWorking = workingNow;
    };
    onDomActivity();
    registerUiAttachCallback(onDomActivity);
    _suiteFeaturesScope.interval(() => { if (!document.hidden && !pill.isConnected) attach(); }, 30000);
    let liveUsageTid = null;
    const isScopeDisposed = () => Boolean(_suiteFeaturesScope.isDisposed || _suiteFeaturesScope._disposed);
    const scheduleUsagePoll = (delayMs) => {
        if (liveUsageTid) { clearTimeout(liveUsageTid); liveUsageTid = null; }
        if (isScopeDisposed() || (typeof document !== 'undefined' && document.hidden)) return;
        liveUsageTid = setTimeout(async () => {
            liveUsageTid = null;
            if (isScopeDisposed() || (typeof document !== 'undefined' && document.hidden)) return;
            await wrappedRefresh();
            if (isScopeDisposed()) return;
            scheduleUsagePoll(lastData?.isStreaming ? 3500 : 12000);
        }, delayMs);
    };
    scheduleUsagePoll(lastData ? 3500 : 400);
    if (typeof document !== 'undefined') {
        _suiteFeaturesScope.on(document, 'visibilitychange', () => {
            if (isScopeDisposed()) return;
            if (!document.hidden) {
                triggerImmediateRefresh(true);
                scheduleUsagePoll(lastData?.isStreaming ? 3500 : 12000);
            } else if (liveUsageTid) {
                clearTimeout(liveUsageTid);
                liveUsageTid = null;
            }
        });
    }
    _suiteFeaturesScope.add(() => {
        if (footerRo) { footerRo.disconnect(); footerRo = null; }
        observedFooter = null;
        if (finishRetryTid) { clearTimeout(finishRetryTid); finishRetryTid = null; }
        if (liveUsageTid) { clearTimeout(liveUsageTid); liveUsageTid = null; }
        window.__SUITE_SPEED_MOUNTED__ = false;
    });
}

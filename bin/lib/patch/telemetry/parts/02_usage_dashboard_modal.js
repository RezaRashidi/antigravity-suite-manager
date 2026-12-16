function openUsageDashboardModal(initialAccount = 'all', initialTab = 'overview', initialCascadeId = '', initialRange = '7d') {
    const existing = document.getElementById('suite-usage-dashboard-overlay');
    if (existing) {
        if (typeof existing.__agyCleanup === 'function') existing.__agyCleanup();
        else existing.remove();
    }

    let curRange = initialRange || '7d';
    const nowDay = new Date();
    const pad2 = (n) => (n < 10 ? `0${n}` : String(n));
    const fmtLocalDate = (dt) => `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
    let curFrom = fmtLocalDate(new Date(nowDay.getTime() - 2 * 86400000));
    let curTo = fmtLocalDate(nowDay);
    let curAccount = initialAccount || 'all';
    let curTab = initialTab || 'overview';
    let chartMode = 'tokens';
    let auditCascadeId = initialCascadeId || detectActiveCascadeId() || '';
    let cachedDash = null;
    let cachedAudit = null;
    let dashReqSeq = 0;
    let auditReqSeq = 0;
    let statusNode = null;

    const prevBodyOverflow = document.body?.style?.overflow || '';
    if (document.body?.style) document.body.style.overflow = 'hidden';

    if (document.head && !document.getElementById('suite-usage-dash-style')) {
        const dst = document.createElement('style');
        dst.id = 'suite-usage-dash-style';
        dst.textContent = [
            '@keyframes suite-dash-scrim{from{opacity:0;}to{opacity:1;}}',
            '@keyframes suite-dash-in{from{opacity:0;transform:scale(0.98) translateY(4px);}to{opacity:1;transform:none;}}',
            '#suite-usage-dashboard-overlay{position:fixed;inset:0;z-index:2147483500;background:rgba(0,0,0,0.45);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:max(12px,env(safe-area-inset-top,12px)) 12px max(12px,env(safe-area-inset-bottom,12px));box-sizing:border-box;direction:ltr;animation:suite-dash-scrim 160ms ease both;transition:opacity 120ms cubic-bezier(0.16,1,0.3,1);}',
            '#suite-usage-dashboard-modal{width:min(860px,100%);min-height:min(500px,78dvh);max-height:88dvh;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;border-radius:16px;padding:18px;box-sizing:border-box;scrollbar-width:none;-webkit-font-smoothing:antialiased;animation:suite-dash-in 160ms cubic-bezier(0.16,1,0.3,1) both;transition:opacity 120ms cubic-bezier(0.16,1,0.3,1),transform 120ms cubic-bezier(0.16,1,0.3,1);}',
            '#suite-usage-dashboard-modal::-webkit-scrollbar{display:none;}',
            '#suite-usage-dashboard-overlay.suite-dash-closing{opacity:0 !important;pointer-events:none !important;}',
            '#suite-usage-dashboard-overlay.suite-dash-closing #suite-usage-dashboard-modal{opacity:0 !important;transform:scale(0.98) translateY(4px) !important;}',
            '.suite-dash-btn{transition:background-color 130ms ease,filter 130ms ease;}',
            '.suite-dash-btn:hover{filter:brightness(0.95);}',
            '.suite-usage-grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px;}',
            '@media (max-width:640px){#suite-usage-dashboard-overlay{padding:0;}#suite-usage-dashboard-modal{width:100vw;max-width:100vw;height:100dvh;max-height:100dvh;min-height:0;border-radius:0;border:none !important;padding:max(12px,env(safe-area-inset-top,12px)) 12px max(16px,env(safe-area-inset-bottom,16px));}.suite-usage-grid2{grid-template-columns:1fr;}#suite-usage-dashboard-modal input,#suite-usage-dashboard-modal select{font-size:16px !important;min-height:38px;}#suite-usage-dashboard-modal button{min-height:34px;touch-action:manipulation;}}',
        ].join('');
        document.head.appendChild(dst);
    }

    const isDashDark = isDarkSurface(document.body);
    const dBg = isDashDark ? '#141416' : '#ffffff';
    const dFg = isDashDark ? '#f4f4f5' : '#0a0a0c';
    const dMut = isDashDark ? '#a1a1aa' : '#65656e';
    const dBorder = isDashDark ? 'rgba(255,255,255,0.10)' : 'rgba(10,10,12,0.09)';
    const dSecBg = isDashDark ? 'rgba(255,255,255,0.08)' : 'rgba(10,10,12,0.055)';
    const dCardFill = isDashDark ? 'rgba(255,255,255,0.04)' : 'rgba(10,10,12,0.03)';
    const dPri = isDashDark ? '#3B82F6' : '#1A73E8';
    const dShadow = isDashDark ? '0 24px 60px rgba(0,0,0,0.58)' : '0 22px 54px rgba(10,10,12,0.16), 0 0 0 1px rgba(10,10,12,0.06)';
    const overlay = el('div', '', null, { id: 'suite-usage-dashboard-overlay' });
    const modal = el('div', `background:${dBg};color:${dFg};border:1px solid ${dBorder};box-shadow:${dShadow};font-family:"Google Sans",Inter,system-ui,-apple-system,sans-serif;font-size:12px;`, null, { id: 'suite-usage-dashboard-modal', role: 'dialog', 'aria-modal': 'true' });
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    const clrOk = isDashDark ? '#4ade80' : '#15803d';
    const clrErr = isDashDark ? '#f87171' : '#b91c1c';
    const clrWarn = isDashDark ? '#f59e0b' : '#b45309';

    const onEsc = (e) => { if (e.key === 'Escape') close(); };
    let isClosing = false;
    function close() {
        if (isClosing) return;
        isClosing = true;
        if (document.body?.style) document.body.style.overflow = prevBodyOverflow;
        document.removeEventListener('keydown', onEsc, true);
        if (overlay.isConnected && overlay.classList && typeof overlay.classList.add === 'function' && typeof setTimeout === 'function') {
            overlay.classList.add('suite-dash-closing');
            setTimeout(() => { try { overlay.remove(); } catch (_) {} }, 125);
        } else {
            try { overlay.remove(); } catch (_) {}
        }
    }
    overlay.__agyCleanup = close;
    let downOnOverlay = false;
    overlay.addEventListener('mousedown', (e) => { downOnOverlay = (e.target === overlay); });
    overlay.addEventListener('click', (e) => {
        e.stopPropagation();
        if (downOnOverlay && e.target === overlay) close();
        downOnOverlay = false;
    });
    modal.addEventListener('click', (e) => { e.stopPropagation(); });
    document.addEventListener('keydown', onEsc, true);

    function setBusy(text) {
        if (statusNode) statusNode.textContent = text || '';
    }

    function chip(label, active, onClick) {
        const b = el('button', `padding:5px 11px;border-radius:9999px;border:none;background:${active ? dPri : dSecBg};color:${active ? '#ffffff' : dFg};cursor:pointer;font-size:11px;font-weight:${active ? 500 : 400};`, label, { type: 'button', className: 'suite-dash-btn' });
        b.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            onClick(e);
        });
        return b;
    }

    function renderHeader(d) {
        const closeBtn = el('button', `width:32px;height:32px;border-radius:8px;border:none;background:${dSecBg};color:${dMut};cursor:pointer;font-size:16px;display:inline-flex;align-items:center;justify-content:center;`, '×', { type: 'button', 'aria-label': 'Close', className: 'suite-dash-btn' });
        closeBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); close(); });
        statusNode = el('span', `font-size:10.5px;color:${dMut};min-width:40px;text-align:right;`, '');
        const tabRow = el('div', 'display:flex;gap:5px;flex-wrap:wrap;');
        for (const [tid, tlbl] of [['overview', 'Overview'], ['insights', 'Insights'], ['audit', 'Session Audit']]) {
            tabRow.appendChild(chip(tlbl, curTab === tid, () => {
                curTab = tid;
                if (tid === 'audit') void loadAuditAndRender();
                else if (cachedDash) renderDashboard(cachedDash);
                else void loadAndRender();
            }));
        }
        modal.appendChild(el('div', 'display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;', [
            el('div', 'font-size:14px;font-weight:700;', 'Antigravity Usage, Speed & Audit'),
            el('div', 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;', [statusNode, tabRow, closeBtn]),
        ]));

        if (curTab !== 'audit' && d) {
            const rangeRow = el('div', 'display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:8px;');
            for (const [rid, rlabel] of [
                ['today', 'Today'],
                ['yesterday', 'Yesterday'],
                ['48h', 'Last 48h'],
                ['7d', '7 Days'],
                ['30d', '30 Days'],
                ['all', 'All Time'],
                ['custom', 'Custom'],
            ]) {
                rangeRow.appendChild(chip(rlabel, curRange === rid, () => {
                    curRange = rid;
                    if (rid === 'custom' && cachedDash) renderDashboard(cachedDash);
                    else void loadAndRender();
                }));
            }
            modal.appendChild(rangeRow);

            if (curRange === 'custom') {
                const customBar = el('div', `display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:8px;padding:8px 10px;border-radius:12px;border:1px solid ${dBorder};background:${dCardFill};`);
                const mkDateInput = (val, onChg) => {
                    const inp = document.createElement('input');
                    inp.type = 'date';
                    inp.value = val;
                    inp.style.cssText = `padding:4px 8px;border-radius:8px;border:1px solid ${dBorder};background:${dBg};color:${dFg};font-size:11px;color-scheme:${isDashDark ? 'dark' : 'light'};`;
                    inp.addEventListener('change', (ev) => { onChg(ev.target.value); });
                    return inp;
                };
                customBar.appendChild(el('span', 'font-size:10.5px;opacity:0.75;', 'From:'));
                customBar.appendChild(mkDateInput(curFrom, (v) => { curFrom = v; }));
                customBar.appendChild(el('span', 'font-size:10.5px;opacity:0.75;', 'To:'));
                customBar.appendChild(mkDateInput(curTo, (v) => { curTo = v; }));
                customBar.appendChild(chip('Apply Range', true, () => { void loadAndRender(); }));
                modal.appendChild(customBar);
            }

            const accRow = el('div', 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;');
            accRow.appendChild(chip('All Accounts', curAccount === 'all', () => { curAccount = 'all'; void loadAndRender(); }));
            for (const em of d.availableAccounts || []) {
                const dispChip = formatUsageAccountLabel(em, d.byAccount);
                accRow.appendChild(chip(dispChip || em, curAccount === em, () => { curAccount = em; void loadAndRender(); }));
            }
            modal.appendChild(accRow);
        }
    }

    function renderOverviewTab(d) {
        const fmtOutWithThink = (outVal, thinkVal, compact = false) => {
            const o = Number(outVal || 0);
            const th = Number(thinkVal || 0);
            if (th <= 0) return compact ? `${fmtTok(o)} out` : `Out ${fmtTok(o)}`;
            return compact ? `${fmtTok(o)} out (${fmtTok(th)} think)` : `Out ${fmtTok(o)} (Think ${fmtTok(th)})`;
        };
        const kpis = el('div', 'display:grid;grid-template-columns:repeat(auto-fit,minmax(125px,1fr));gap:8px;margin-bottom:14px;');
        const tot = d.totals || {};
        const split = d.orchestratorVsSwarm || {};
        const cards = [
            ['Est. Spend', fmtUsd(tot.costUsd), `Saved ${fmtUsd(tot.cacheSavingsUsd)}`],
            ['Cache Hit Rate', `${tot.cacheHitPct || 0}%`, `${tot.anomalies || 0} cache drops`],
            ['Total Tokens', fmtTok((tot.inputTokens || 0) + (tot.cacheReadTokens || 0) + (tot.outputTokens || 0)), `${tot.turns || 0} turns${tot.thoughtsTokens > 0 ? ` · Think ${fmtTok(tot.thoughtsTokens)}` : ''}`],
            ['Speed (Dec / E2E)', tot.decodeTokPerSec ? `${tot.decodeTokPerSec} t/s` : '-', tot.e2eTokPerSec ? `E2E ${tot.e2eTokPerSec} t/s · TTFT ${fmtMs(tot.ttftMedianMs)}` : 'No timed turns'],
            ['Sessions', String(tot.sessions || 0), `${split.main?.sessions || 0} main · ${split.swarm?.sessions || 0} swarm`],
        ];
        for (const [lbl, val, sub] of cards) {
            kpis.appendChild(el('div', `padding:10px 12px;border-radius:12px;border:1px solid ${dBorder};background:${dCardFill};`, [
                el('div', `font-size:10.5px;color:${dMut};`, lbl),
                el('div', 'font-size:15px;font-weight:700;margin:2px 0;font-variant-numeric:tabular-nums;', val),
                el('div', `font-size:10px;color:${dMut};`, sub),
            ]));
        }
        modal.appendChild(kpis);

        // Adaptive Timeline Stacked Chart
        const timelineRows = Array.isArray(d.timelineSeries) ? d.timelineSeries : d.dailySeries;
        const chartHead = el('div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;', [
            el('span', 'font-size:11px;font-weight:600;opacity:0.8;', d.timelineLabel || 'Usage Timeline'),
            el('div', 'display:flex;gap:4px;', [
                chip('Tokens', chartMode === 'tokens', () => { chartMode = 'tokens'; renderDashboard(d); }),
                chip('By Model ($)', chartMode === 'models', () => { chartMode = 'models'; renderDashboard(d); }),
            ]),
        ]);
        modal.appendChild(chartHead);
        modal.appendChild(el('div', `margin-bottom:14px;padding:12px;border-radius:12px;border:1px solid ${dBorder};background:transparent;`, [
            renderStackedDailySvg(timelineRows, chartMode),
        ]));

        // Combined All Accounts + Combined By Model section for selected range
        const rangeNames = {
            today: 'Today',
            yesterday: 'Yesterday',
            '48h': 'Last 48h',
            '7d': '7 Days',
            '30d': '30 Days',
            all: 'All Time',
            custom: (curFrom || curTo) ? `${curFrom || '...'} → ${curTo || '...'}` : 'Custom Range',
        };
        const rLabel = rangeNames[curRange] || curRange;
        const allTot = d.allAccountsTotals || tot;
        const allTotTok = allTot.totalTokens || ((allTot.inputTokens || 0) + (allTot.cacheReadTokens || 0) + (allTot.outputTokens || 0));
        const allModList = Array.isArray(d.allModels) && d.allModels.length ? d.allModels : (d.models || []);

        modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.85;', `Combined Totals Across All Accounts (${rLabel})`));
        const combinedCard = el('div', `border:1px solid ${dBorder};border-radius:12px;padding:12px;margin-bottom:14px;background:transparent;display:flex;flex-direction:column;gap:8px;`);
        combinedCard.appendChild(el('div', 'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;font-size:12px;', [
            el('span', 'font-weight:700;', `All Accounts Total: ${fmtTok(allTotTok)} tokens (${allTot.turns || 0} turns · ${allTot.sessions || 0} chats)`),
            el('span', 'font-variant-numeric:tabular-nums;opacity:0.85;', `In: ${fmtTok(allTot.inputTokens || 0)} · Cache: ${fmtTok(allTot.cacheReadTokens || 0)} · Out: ${fmtTok(allTot.outputTokens || 0)}${(allTot.thoughtsTokens || 0) > 0 ? ` (Think ${fmtTok(allTot.thoughtsTokens)})` : ''} · ${fmtUsd(allTot.costUsd || 0)}`),
        ]));
        if (allModList.length > 0) {
            const maxCombinedMod = Math.max(1, ...allModList.map((m) => Number(m.totalTokens || 0)));
            const combDetail = el('div', 'font-size:10.5px;opacity:0.8;padding:4px 8px;border-radius:5px;background:rgba(128,128,128,0.08);', 'Hover or click any model bar below for exact combined tokens');
            for (const m of allModList) {
                const pct = Math.max(3, Math.round((Number(m.totalTokens || 0) / maxCombinedMod) * 100));
                const barRow = el('div', 'display:flex;flex-direction:column;gap:2px;font-size:11px;cursor:pointer;padding:3px 4px;border-radius:4px;', [
                    el('div', 'display:flex;justify-content:space-between;flex-wrap:wrap;gap:4px 8px;', [
                        el('span', 'font-weight:500;overflow-wrap:anywhere;', m.model),
                        el('span', 'opacity:0.85;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;', `${fmtTok(m.totalTokens)} tok (In ${fmtTok(m.inputTokens)} · ${fmtOutWithThink(m.outputTokens, m.thoughtsTokens)} · Cache ${fmtTok(m.cacheReadTokens)}) · ${fmtUsd(m.costUsd)}`),
                    ]),
                    el('div', 'height:5px;border-radius:999px;background:rgba(128,128,128,0.16);overflow:hidden;', [
                        el('div', `height:100%;width:${pct}%;background:#3b82f6;`),
                    ]),
                ]);
                const showModInfo = () => {
                    combDetail.textContent = `${m.model} (All Accounts, ${rLabel}): ${fmtTok(m.totalTokens)} total · Input ${fmtTok(m.inputTokens)} · ${fmtOutWithThink(m.outputTokens, m.thoughtsTokens)} · Cache Read ${fmtTok(m.cacheReadTokens)} · ${m.turns} turns · ${fmtUsd(m.costUsd)}`;
                };
                barRow.addEventListener('mouseenter', showModInfo);
                barRow.addEventListener('click', (ev) => { ev.stopPropagation(); showModInfo(); });
                combinedCard.appendChild(barRow);
            }
            combinedCard.appendChild(combDetail);
        }
        modal.appendChild(combinedCard);

        // Per-account breakdown WITH per-model sub-breakdown inside each active account (zero-usage filtered out)
        const activeAccounts = (d.accounts || []).filter((a) => {
            const tok = Number(a.totalTokens || ((a.inputTokens || 0) + (a.cacheReadTokens || 0) + (a.outputTokens || 0)));
            return tok > 0 || Number(a.turns || 0) > 0;
        });
        if (activeAccounts.length > 0) {
            modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.85;', `By Account & Account Models (${rLabel})`));
            const accBox = el('div', `border:1px solid ${dBorder};border-radius:12px;overflow:hidden;margin-bottom:14px;background:transparent;`);
            const maxAccTok = Math.max(1, ...activeAccounts.map((x) => Number(x.totalTokens || 0)));
            for (const a of activeAccounts) {
                const accPct = Math.max(3, Math.round((Number(a.totalTokens || 0) / maxAccTok) * 100));
                const isSelAcc = curAccount !== 'all' && curAccount === a.email;
                const provTagMap = { codex_oauth: 'Codex', openai_api_key: 'OpenAI Key', gemini_api_key: 'Gemini Key', custom_endpoint: 'Custom' };
                const provTag = provTagMap[String(a.provider || '')] || '';
                const rowWrap = el('div', `padding:9px 12px;border-bottom:1px solid ${dBorder};background:${isSelAcc ? (isDashDark ? 'rgba(59,130,246,0.10)' : 'rgba(26,115,232,0.06)') : 'transparent'};`);
                const leftLbl = el('span', 'display:inline-flex;align-items:center;gap:6px;font-weight:600;flex-wrap:wrap;min-width:0;', [
                    el('span', 'overflow-wrap:anywhere;', a.displayEmail || a.email),
                    provTag ? el('span', 'padding:1px 6px;border-radius:999px;font-size:9.5px;font-weight:600;background:rgba(128,128,128,0.14);opacity:0.85;', provTag) : null,
                ].filter(Boolean));
                const hdr = el('div', 'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:4px 8px;font-size:11.5px;cursor:pointer;', [
                    leftLbl,
                    el('span', 'opacity:0.85;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;', `${fmtTok(a.totalTokens)} tok (In ${fmtTok(a.inputTokens)} · ${fmtOutWithThink(a.outputTokens, a.thoughtsTokens)} · Cache ${fmtTok(a.cacheReadTokens)}) · ${a.sessions} chats · ${fmtUsd(a.costUsd)}`),
                ]);
                hdr.addEventListener('click', (ev) => { ev.stopPropagation(); curAccount = isSelAcc ? 'all' : a.email; void loadAndRender(); });
                rowWrap.appendChild(hdr);
                rowWrap.appendChild(el('div', 'height:4px;border-radius:999px;background:rgba(128,128,128,0.15);overflow:hidden;margin:4px 0 6px;', [
                    el('div', `height:100%;width:${accPct}%;background:#22c55e;`),
                ]));

                if (Array.isArray(a.models) && a.models.length > 0) {
                    const subList = el('div', 'padding-left:10px;border-left:2px solid rgba(128,128,128,0.22);display:flex;flex-direction:column;gap:3px;margin-top:4px;');
                    for (const am of a.models) {
                        subList.appendChild(el('div', 'display:flex;justify-content:space-between;flex-wrap:wrap;gap:4px 8px;font-size:10.5px;opacity:0.88;', [
                            el('span', 'font-weight:500;overflow-wrap:anywhere;', am.model),
                            el('span', 'font-variant-numeric:tabular-nums;opacity:0.82;overflow-wrap:anywhere;', `${fmtTok(am.totalTokens)} tok (In ${fmtTok(am.inputTokens)} · ${fmtOutWithThink(am.outputTokens, am.thoughtsTokens)} · Cache ${fmtTok(am.cacheReadTokens)}) · ${am.turns}t · ${fmtUsd(am.costUsd)}`),
                        ]));
                    }
                    rowWrap.appendChild(subList);
                }
                accBox.appendChild(rowWrap);
            }
            modal.appendChild(accBox);
        }

        // Selected Filter Models breakdown (if filtering by a single account)
        if (curAccount !== 'all' && (d.models || []).length > 0) {
            const selAccDisp = formatUsageAccountLabel(curAccount, d.byAccount);
            modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.8;', `Selected Account Models (${selAccDisp})`));
            const modBox = el('div', `border:1px solid ${dBorder};border-radius:12px;overflow:hidden;margin-bottom:14px;`);
            for (const m of d.models.slice(0, 12)) {
                modBox.appendChild(el('div', `display:flex;justify-content:space-between;flex-wrap:wrap;gap:4px 8px;padding:7px 12px;border-bottom:1px solid ${dBorder};font-size:11.5px;`, [
                    el('span', 'font-weight:500;overflow-wrap:anywhere;', m.model),
                    el('span', `color:${dMut};font-variant-numeric:tabular-nums;overflow-wrap:anywhere;`, `${m.turns} turns · ${fmtTok(m.totalTokens)} tok (In ${fmtTok(m.inputTokens)} · ${fmtOutWithThink(m.outputTokens, m.thoughtsTokens)} · Cache ${fmtTok(m.cacheReadTokens)}) · ${fmtUsd(m.costUsd)}`),
                ]));
            }
            modal.appendChild(modBox);
        }

        // Recent sessions
        if ((d.recentSessions || []).length > 0) {
            modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.8;', 'Recent Sessions (click to open or Audit)'));
            const sesBox = el('div', `border:1px solid ${dBorder};border-radius:12px;overflow:hidden;`);
            for (const s of d.recentSessions.slice(0, 12)) {
                const auditBtn = el('button', `padding:4px 10px;border-radius:8px;border:none;background:${dSecBg};color:${dFg};cursor:pointer;font-size:10.5px;font-weight:500;flex-shrink:0;`, 'Audit', { type: 'button', className: 'suite-dash-btn' });
                auditBtn.addEventListener('click', (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    auditCascadeId = s.cascadeId;
                    curTab = 'audit';
                    void loadAuditAndRender();
                });
                const labelTxt = `${s.isSubagent ? '[Subagent] ' : ''}${s.title}${s.anomalies ? ` [⚠ ${s.anomalies} drop]` : ''}`;
                const row = el('div', 'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:4px 8px;padding:6px 10px;border-bottom:1px solid var(--border,rgba(128,128,128,0.1));font-size:11.5px;cursor:pointer;', [
                    el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 160px;min-width:0;', labelTxt),
                    el('span', 'flex-shrink:0;opacity:0.75;font-variant-numeric:tabular-nums;', `${s.model || ''} · ${fmtTok(s.totalTokens)}${s.thoughtsTokens > 0 ? ` (${fmtTok(s.thoughtsTokens)} think)` : ''} · ${fmtUsd(s.costUsd)}`),
                    auditBtn,
                ]);
                row.addEventListener('click', (ev) => { ev.stopPropagation(); close(); navigateToConversation(s.cascadeId); });
                sesBox.appendChild(row);
            }
            modal.appendChild(sesBox);
        }
    }

    function renderRankedList(title, items, accentColor) {
        const box = el('div', `padding:12px;border-radius:12px;border:1px solid ${dBorder};background:transparent;`);
        box.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:8px;opacity:0.85;', title));
        if (!items || !items.length) {
            box.appendChild(el('div', 'font-size:11px;opacity:0.55;', 'No data recorded yet.'));
            return box;
        }
        const maxC = Math.max(1, ...items.map((x) => x.count));
        for (const it of items.slice(0, 10)) {
            const pct = Math.max(4, Math.round((it.count / maxC) * 100));
            box.appendChild(el('div', 'margin-bottom:6px;font-size:11px;', [
                el('div', 'display:flex;justify-content:space-between;gap:8px;margin-bottom:2px;', [
                    el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', it.name),
                    el('span', 'font-variant-numeric:tabular-nums;opacity:0.75;', String(it.count)),
                ]),
                el('div', 'height:4px;border-radius:999px;background:rgba(128,128,128,0.16);overflow:hidden;', [
                    el('div', `height:100%;width:${pct}%;background:${accentColor};`),
                ]),
            ]));
        }
        return box;
    }

    function renderInsightsTab(d) {
        const split = d.orchestratorVsSwarm || { main: {}, swarm: {} };
        modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.8;', 'Orchestrator vs Subagent / Swarm Split'));
        const splitGrid = el('div', '', [], { className: 'suite-usage-grid2' });
        for (const [label, sp, clr] of [
            ['Main / Orchestrator Chats', split.main || {}, '#3b82f6'],
            ['Subagents / Swarm', split.swarm || {}, '#a855f7'],
        ]) {
            splitGrid.appendChild(el('div', `padding:12px;border-radius:12px;border:1px solid ${dBorder};border-left:3px solid ${clr};`, [
                el('div', 'font-size:11.5px;font-weight:600;margin-bottom:4px;', label),
                el('div', 'font-size:11px;opacity:0.8;font-variant-numeric:tabular-nums;', `${sp.sessions || 0} sessions · ${sp.turns || 0} turns`),
                el('div', 'font-size:11px;opacity:0.8;font-variant-numeric:tabular-nums;', `${fmtTok(sp.totalTokens || 0)} tokens · ${sp.cacheHitPct || 0}% cache · ${fmtUsd(sp.costUsd || 0)}`),
            ]));
        }
        modal.appendChild(splitGrid);

        const cols = el('div', 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:10px;margin-bottom:14px;');
        cols.appendChild(renderRankedList('Top Tools Used', d.topTools, '#3b82f6'));
        cols.appendChild(renderRankedList('Top Projects', d.topProjects, '#22c55e'));
        cols.appendChild(renderRankedList('Activated Skills', d.topSkills, '#f59e0b'));
        modal.appendChild(cols);

        if (Array.isArray(d.anomalies) && d.anomalies.length > 0) {
            modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.8;', 'Recent Cache Drop Anomalies'));
            const anomBox = el('div', `border:1px solid ${dBorder};border-radius:12px;overflow:hidden;`);
            for (const a of d.anomalies.slice(0, 10)) {
                const auditBtn = el('button', `padding:4px 10px;border-radius:8px;border:none;background:${dSecBg};color:${dFg};cursor:pointer;font-size:10.5px;font-weight:500;`, 'Audit', { type: 'button', className: 'suite-dash-btn' });
                auditBtn.addEventListener('click', () => { auditCascadeId = a.cascadeId; curTab = 'audit'; void loadAuditAndRender(); });
                anomBox.appendChild(el('div', `display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px 8px;padding:7px 12px;border-bottom:1px solid ${dBorder};font-size:11px;`, [
                    el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 150px;min-width:0;', `${a.title || a.cascadeId?.slice(0, 8)} (step ${a.stepIndex})`),
                    el('span', 'color:#f59e0b;font-variant-numeric:tabular-nums;', `${a.prevHitPct}% -> ${a.hitPct}%`),
                    auditBtn,
                ]));
            }
            modal.appendChild(anomBox);
        }
    }

    function renderAuditView(audit) {
        modal.replaceChildren();
        renderHeader(cachedDash);

        const controls = el('div', 'display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:12px;');
        const sel = el('select', `flex:1 1 200px;min-width:0;max-width:100%;padding:6px 10px;border-radius:8px;border:1px solid ${dBorder};background:${dBg};color:${dFg};font-size:11.5px;color-scheme:${isDashDark ? 'dark' : 'light'};`);
        const sesList = (cachedDash && cachedDash.recentSessions) || [];
        if (auditCascadeId && !sesList.some((x) => x.cascadeId === auditCascadeId)) {
            sel.appendChild(el('option', '', `${audit?.title || auditCascadeId.slice(0, 8)} (selected)`, { value: auditCascadeId }));
        }
        for (const s of sesList) {
            sel.appendChild(el('option', '', `${s.isSubagent ? '[Sub] ' : ''}${s.title} (${fmtTok(s.totalTokens)})`, { value: s.cascadeId }));
        }
        if (auditCascadeId) sel.value = auditCascadeId;
        sel.addEventListener('click', (e) => { e.stopPropagation(); });
        sel.addEventListener('change', (e) => { e.stopPropagation(); auditCascadeId = sel.value; void loadAuditAndRender(); });
        controls.appendChild(sel);

        const activeCid = detectActiveCascadeId();
        if (activeCid) {
            controls.appendChild(chip('Current Chat', auditCascadeId === activeCid, () => { auditCascadeId = activeCid; void loadAuditAndRender(); }));
        }
        if (audit && audit.cascadeId && !audit.error) {
            const openBtn = el('button', `padding:5px 12px;border-radius:8px;border:none;background:${dPri};color:#ffffff;cursor:pointer;font-size:11px;font-weight:500;`, 'Open Chat', { type: 'button', className: 'suite-dash-btn' });
            openBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); close(); navigateToConversation(audit.cascadeId); });
            controls.appendChild(openBtn);
        }
        modal.appendChild(controls);
        if (audit && !audit.error && audit.title) {
            modal.appendChild(el('div', 'font-size:11.5px;font-weight:600;margin-bottom:8px;opacity:0.9;', `${audit.title} · ${audit.displayModel || audit.model || ''}`));
        }

        if (!audit || audit.error) {
            modal.appendChild(el('div', 'padding:20px;text-align:center;opacity:0.7;', audit?.error || 'Select a session to inspect its audit trace.'));
            return;
        }

        const sm = audit.summary || {};
        const accList = Array.isArray(audit.accounts) ? audit.accounts : [];
        const modList = Array.isArray(audit.models) ? audit.models : [];
        const subList = Array.isArray(audit.subagents) ? audit.subagents : [];
        const subSum = audit.subagentSummary || {};
        const totTok = Number(sm.totalTokens || 0) || ((sm.inputTokens || 0) + (sm.cacheReadTokens || 0) + (sm.outputTokens || 0));
        const accLabelTop = accList.length > 1
            ? `${accList.slice(0, 2).map((a) => a.displayEmail || formatUsageAccountLabel(a.email)).join(', ')}${accList.length > 2 ? ` +${accList.length - 2}` : ''}`
            : (audit.accountDisplayEmail || formatUsageAccountLabel(audit.accountEmail) || 'Unbound');

        const kpis = el('div', 'display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:8px;margin-bottom:14px;');
        for (const [lbl, val, sub] of [
            ['Total Tokens', fmtTok(totTok), `${fmtTok(sm.inputTokens)} in · ${fmtTok(sm.cacheReadTokens)} cache · ${fmtTok(sm.outputTokens)} out${(sm.thoughtsTokens || 0) > 0 ? ` · ${fmtTok(sm.thoughtsTokens)} think` : ''}`],
            ['Context Peak', `${sm.peakContextPct || 0}%`, `${fmtTok(sm.peakContextTokens)} / ${fmtTok(sm.contextLimit)}`],
            ['Cache & Spend', `${sm.cacheHitPct || 0}% · ${fmtUsd(sm.sessionCostUsd)}`, `Saved ${fmtUsd(sm.cacheSavingsUsd)} · ${sm.turns || 0} turns`],
            ['Accounts Used', `${accList.length || (audit.accountEmail ? 1 : 0)}`, accLabelTop],
            ['Speed (Dec / E2E)', sm.decodeTokPerSec ? `${sm.decodeTokPerSec} t/s` : '-', sm.e2eTokPerSec ? `E2E ${sm.e2eTokPerSec} t/s · P50 ${fmtMs(sm.ttftMedianMs)}` : `P50 ${fmtMs(sm.ttftMedianMs)}`],
            ['File Reads', `${sm.uniqueFilesRead || 0} unique`, `${sm.repeatedReadsCount || 0} redundant reads`],
            ['Edits & Cmds', `${sm.filesEditedCount || 0} edited`, `${sm.commandsCount || 0} cmds (${sm.failedCommandsCount || 0} failed)`],
            ['Subagents & Errors', `${subList.length} sub · ${sm.errorsCount || 0} err`, `Combined ${fmtTok(sm.combinedTokens || totTok)} · ${fmtUsd(sm.combinedCostUsd ?? sm.sessionCostUsd)}`],
        ]) {
            kpis.appendChild(el('div', `padding:9px 11px;border-radius:12px;border:1px solid ${dBorder};background:${dCardFill};`, [
                el('div', `font-size:10px;color:${dMut};`, lbl),
                el('div', 'font-size:14px;font-weight:700;margin:2px 0;font-variant-numeric:tabular-nums;', val),
                el('div', `font-size:10px;color:${dMut};overflow-wrap:anywhere;`, sub),
            ]));
        }
        modal.appendChild(kpis);

        if (accList.length > 0) {
            modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:5px;opacity:0.85;', `By Account Breakdown (${accList.length})`));
            const accBox = el('div', `border:1px solid ${dBorder};border-radius:12px;overflow:hidden;margin-bottom:12px;`);
            for (const a of accList) {
                const modTxt = Array.isArray(a.models) && a.models.length ? a.models.join(', ') : '';
                accBox.appendChild(el('div', `display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:6px 10px;padding:7px 12px;border-bottom:1px solid ${dBorder};font-size:11px;font-variant-numeric:tabular-nums;`, [
                    el('div', 'min-width:0;flex:1 1 180px;', [
                        el('div', 'font-weight:600;overflow-wrap:anywhere;', `${a.displayEmail || formatUsageAccountLabel(a.email)}${a.provider ? ` (${a.provider})` : ''}`),
                        modTxt ? el('div', `font-size:10px;color:${dMut};margin-top:1px;overflow-wrap:anywhere;`, `Models: ${modTxt}`) : null,
                    ]),
                    el('div', 'text-align:right;max-width:100%;overflow-wrap:anywhere;', [
                        el('div', 'font-weight:600;', `${fmtTok(a.totalTokens)} tok · ${fmtUsd(a.costUsd)}`),
                        el('div', `font-size:10px;color:${dMut};`, `${a.turns || 0}t/${a.steps || a.turns || 0}s · ${a.cacheHitPct || 0}% cache · ${fmtTok(a.inputTokens)} in/${fmtTok(a.cacheReadTokens)} cr/${fmtTok(a.outputTokens)} out`),
                    ]),
                ]));
            }
            modal.appendChild(accBox);
        }

        if (modList.length > 0) {
            modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:5px;opacity:0.85;', `By Model Breakdown (${modList.length})`));
            const modBox = el('div', `border:1px solid ${dBorder};border-radius:12px;overflow:hidden;margin-bottom:12px;`);
            for (const m of modList) {
                modBox.appendChild(el('div', `display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:6px 10px;padding:7px 12px;border-bottom:1px solid ${dBorder};font-size:11px;font-variant-numeric:tabular-nums;`, [
                    el('div', 'min-width:0;flex:1 1 160px;', [
                        el('div', 'font-weight:600;overflow-wrap:anywhere;', m.model || 'unknown'),
                        el('div', `font-size:10px;color:${dMut};margin-top:1px;`, `${m.turns || 0} turns · ${m.steps || m.turns || 0} steps${m.decodeTokPerSec ? ` · ${m.decodeTokPerSec} t/s` : ''}`),
                    ]),
                    el('div', 'text-align:right;max-width:100%;overflow-wrap:anywhere;', [
                        el('div', 'font-weight:600;', `${fmtTok(m.totalTokens)} tok · ${fmtUsd(m.costUsd)}`),
                        el('div', `font-size:10px;color:${dMut};`, `${m.cacheHitPct || 0}% cache · ${fmtTok(m.inputTokens)} in/${fmtTok(m.cacheReadTokens)} cr/${fmtTok(m.outputTokens)} out${(m.thoughtsTokens || 0) > 0 ? `/${fmtTok(m.thoughtsTokens)} thk` : ''}`),
                    ]),
                ]));
            }
            modal.appendChild(modBox);
        }

        if (subList.length > 0) {
            modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:5px;opacity:0.85;', `Subagents / Swarm Activity (${subList.length} · ${fmtTok(subSum.totalTokens)} tok · ${fmtUsd(subSum.costUsd)})`));
            const subBox = el('div', `border:1px solid ${dBorder};border-radius:12px;overflow:hidden;margin-bottom:12px;`);
            for (const sa of subList) {
                subBox.appendChild(el('div', `display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:4px 8px;padding:6px 12px;border-bottom:1px solid ${dBorder};font-size:11px;font-variant-numeric:tabular-nums;`, [
                    el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 160px;min-width:0;', `${sa.role || sa.subagentId?.slice(0, 8)} (${sa.state || 'done'})${sa.accountEmail ? ` · ${formatUsageAccountLabel(sa.accountEmail)}` : ''}`),
                    el('span', 'opacity:0.85;', `${sa.turns || 0}t · ${fmtTok(sa.tokens)} · ${sa.cacheHitPct || 0}% · ${fmtUsd(sa.costUsd)}`),
                ]));
            }
            modal.appendChild(subBox);
        }

        if (Array.isArray(audit.cacheAnomalies) && audit.cacheAnomalies.length > 0) {
            modal.appendChild(el('div', `font-size:11px;font-weight:600;margin-bottom:5px;color:${clrWarn};`, `Cache Drop Anomalies (${audit.cacheAnomalies.length})`));
            const anomListBox = el('div', 'border:1px solid rgba(245,158,11,0.35);border-radius:12px;overflow:hidden;margin-bottom:12px;');
            for (const a of audit.cacheAnomalies) {
                anomListBox.appendChild(el('div', `display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 12px;border-bottom:1px solid ${dBorder};font-size:11px;font-variant-numeric:tabular-nums;`, [
                    el('span', '', `Step #${a.stepIndex} · ${a.cause || 'miss'}`),
                    el('span', `color:${clrWarn};`, `${a.prevHitPct}% -> ${a.hitPct}% (-${a.dropPct}%)`),
                ]));
            }
            modal.appendChild(anomListBox);
        }

        if (Array.isArray(audit.errors) && audit.errors.length > 0) {
            modal.appendChild(el('div', `font-size:11px;font-weight:600;margin-bottom:5px;color:${clrErr};`, `Errors (${audit.errors.length})`));
            const errBox = el('div', 'border:1px solid rgba(248,113,113,0.35);border-radius:12px;overflow:hidden;margin-bottom:12px;');
            for (const er of audit.errors.slice(-10)) {
                errBox.appendChild(el('div', `padding:6px 12px;border-bottom:1px solid ${dBorder};font-size:11px;overflow-wrap:anywhere;`, `Step #${er.stepIndex}: ${er.message || 'error'}`));
            }
            modal.appendChild(errBox);
        }

        if (Array.isArray(audit.repeatedFileReads) && audit.repeatedFileReads.length > 0) {
            modal.appendChild(el('div', `font-size:11px;font-weight:600;margin-bottom:5px;color:${clrWarn};`, `Repeated File Reads (${audit.repeatedFileReads.length} files)`));
            const repBox = el('div', 'border:1px solid rgba(245,158,11,0.35);background:rgba(245,158,11,0.06);border-radius:12px;overflow:hidden;margin-bottom:12px;');
            for (const f of audit.repeatedFileReads.slice(0, 12)) {
                repBox.appendChild(el('div', 'display:flex;justify-content:space-between;flex-wrap:wrap;gap:4px 8px;padding:6px 12px;border-bottom:1px solid rgba(245,158,11,0.14);font-size:11px;', [
                    el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 180px;', f.filePath),
                    el('span', 'font-weight:600;font-variant-numeric:tabular-nums;', `${f.count}x ${f.ranges?.length ? '(' + f.ranges.slice(0, 3).join(', ') + ')' : ''}`),
                ]));
            }
            modal.appendChild(repBox);
        }

        const splitLists = el('div', '', [], { className: 'suite-usage-grid2' });
        splitLists.appendChild(renderRankedList('Tools Invoked', audit.tools, '#3b82f6'));
        splitLists.appendChild(renderRankedList('Modified Files', (audit.fileEdits || []).map((e) => ({ name: e.filePath.split('/').slice(-2).join('/'), count: e.count })), '#22c55e'));
        modal.appendChild(splitLists);

        if (Array.isArray(audit.commands) && audit.commands.length > 0) {
            modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:5px;opacity:0.8;', `Commands (${audit.commands.length})`));
            const cmdBox = el('div', `border:1px solid ${dBorder};border-radius:12px;overflow:hidden;margin-bottom:12px;`);
            for (const c of audit.commands.slice(0, 15)) {
                const fail = typeof c.exitCode === 'number' && c.exitCode !== 0;
                const badgeTxt = c.exitCode === null ? '?' : `exit ${c.exitCode}`;
                const badgeCss = `padding:2px 7px;border-radius:9999px;font-size:10px;font-variant-numeric:tabular-nums;background:${fail ? 'rgba(239,68,68,0.18)' : 'rgba(34,197,94,0.16)'};color:${fail ? clrErr : clrOk};`;
                cmdBox.appendChild(el('div', `display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:4px 8px;padding:6px 12px;border-bottom:1px solid ${dBorder};font-size:11px;`, [
                    el('span', 'font-family:monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 160px;min-width:0;', c.command || '(command)'),
                    c.durationMs > 0 ? el('span', `color:${dMut};font-size:10px;`, fmtMs(c.durationMs)) : null,
                    el('span', badgeCss, badgeTxt),
                ]));
            }
            modal.appendChild(cmdBox);
        }

        if (Array.isArray(audit.turns) && audit.turns.length > 0) {
            modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:5px;opacity:0.8;', `Turn Ledger (${audit.turns.length})`));
            const turnBox = el('div', `border:1px solid ${dBorder};border-radius:12px;overflow:hidden;`);
            for (const t of audit.turns.slice(-20).reverse()) {
                const subTag = Array.isArray(t.modelBreakdown) && t.modelBreakdown.length > 1 ? ` [${t.modelBreakdown.length} models]` : '';
                const accTag = t.accountEmail ? ` · ${formatUsageAccountLabel(t.accountEmail)}` : '';
                turnBox.appendChild(el('div', 'display:flex;justify-content:space-between;flex-wrap:wrap;gap:4px 8px;padding:5px 9px;border-bottom:1px solid var(--border,rgba(128,128,128,0.1));font-size:11px;font-variant-numeric:tabular-nums;', [
                    el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;', `#${t.userStepIndex ?? t.stepIndex} · ${t.model}${subTag}${accTag}${t.anomaly ? ' [⚠ Drop]' : ''}`),
                    el('span', 'opacity:0.85;overflow-wrap:anywhere;', `${fmtTok((t.inputTokens || 0) + (t.cacheReadTokens || 0))} in / ${fmtTok(t.outputTokens)} out${(t.thoughtsTokens || 0) > 0 ? ` (${fmtTok(t.thoughtsTokens)} think)` : ''} · ${t.cacheHitPct}% · ${fmtUsd(t.costUsd)} · ${t.tokPerSec ? `${t.tokPerSec} t/s` : '-'}${t.e2eTokPerSec ? ` (${t.e2eTokPerSec} e2e)` : ''}`),
                ]));
            }
            modal.appendChild(turnBox);
        }
    }

    function renderDashboard(d) {
        const prevScroll = modal.scrollTop;
        cachedDash = d;
        modal.replaceChildren();
        renderHeader(d);
        if (curTab === 'insights') renderInsightsTab(d);
        else renderOverviewTab(d);
        modal.scrollTop = prevScroll;
    }

    function buildDashboardUrl() {
        let u = `${getRouterBase()}/api/usage/dashboard?range=${encodeURIComponent(curRange)}&account=${encodeURIComponent(curAccount)}`;
        if (curRange === 'custom') {
            if (curFrom) u += `&from=${encodeURIComponent(curFrom)}`;
            if (curTo) u += `&to=${encodeURIComponent(curTo)}`;
        }
        return u;
    }

    async function loadAuditAndRender() {
        const seq = ++auditReqSeq;
        if (!cachedDash) {
            setBusy('Loading...');
            try {
                const resD = await agyExpFetch(buildDashboardUrl());
                if (resD.ok) cachedDash = await resD.json();
            } catch (_) {}
        }
        if (seq !== auditReqSeq) return;
        if (!auditCascadeId) {
            auditCascadeId = detectActiveCascadeId() || cachedDash?.recentSessions?.[0]?.cascadeId || '';
        }
        if (!auditCascadeId) {
            renderAuditView({ error: 'No session available to audit yet.' });
            return;
        }
        if (cachedAudit) {
            setBusy('Loading audit...');
        } else {
            modal.replaceChildren();
            renderHeader(cachedDash);
            setBusy('Loading audit...');
            modal.appendChild(el('div', 'padding:24px;text-align:center;opacity:0.7;', 'Running Session Audit...'));
        }
        try {
            const res = await agyExpFetch(`${getRouterBase()}/api/usage/audit?cascadeId=${encodeURIComponent(auditCascadeId)}`);
            if (seq !== auditReqSeq) return;
            if (!res.ok) throw new Error('Audit fetch failed');
            const audit = await res.json();
            if (seq !== auditReqSeq) return;
            const prevScroll = modal.scrollTop;
            cachedAudit = audit;
            renderAuditView(audit);
            modal.scrollTop = prevScroll;
        } catch (_) {
            if (seq === auditReqSeq) renderAuditView({ error: 'Failed to load session audit from router.' });
        } finally {
            if (seq === auditReqSeq) setBusy('');
        }
    }

    async function loadAndRender() {
        const seq = ++dashReqSeq;
        if (!cachedDash) {
            modal.replaceChildren(el('div', 'padding:24px;text-align:center;opacity:0.7;', 'Loading Multi-Account Usage Analytics...'));
        } else {
            setBusy('Updating...');
        }
        try {
            const res = await agyExpFetch(buildDashboardUrl());
            if (seq !== dashReqSeq) return;
            if (!res.ok) throw new Error('Router unavailable');
            const data = await res.json();
            if (seq !== dashReqSeq) return;
            if (curTab === 'audit') await loadAuditAndRender();
            else renderDashboard(data);
        } catch (err) {
            if (seq === dashReqSeq && !cachedDash) {
                modal.replaceChildren(el('div', `padding:20px;color:${clrErr};`, 'Failed to fetch dashboard from router (127.0.0.1:41999). Make sure multi-account router is running.'));
            } else if (seq === dashReqSeq) {
                setBusy('Update failed');
            }
        }
    }
    void loadAndRender();
}

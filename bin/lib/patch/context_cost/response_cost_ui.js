/**
 * Context Window Indicator, Real USD Cost Accumulator UI, Per-Prompt Cost Details Button,
 * Orchestrator Model Breakdown & Cost Dollar->BarChart Icon Guard.
 * Pure DOM builders (Trusted Types safe, DOM-only).
 */
(function (root) {
    'use strict';

    const _C = root.__AntigravitySuiteUICommon || {};
    const {
        getRouterBase,
        agyExpFetch,
        formatUsageAccountLabel,
        scope: _suiteFeaturesScope,
        registerUiAttachCallback,
        el,
        fmtTok,
        fmtUsd,
        fmtMs,
        isDarkSurface,
        detectActiveCascadeId,
        setExpSnapshot,
        isExpFlagEnabled,
    } = _C;

    function createCostBarChartSvg() {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('width', '15');
        svg.setAttribute('height', '15');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.9');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('data-suite-cost-icon', 'bar-chart');
        svg.style.cssText = 'display:block;pointer-events:none;';
        for (const d of ['M4 20h16', 'M7 16v-5', 'M12 16V6', 'M17 16v-8']) {
            const p = document.createElementNS(ns, 'path');
            p.setAttribute('d', d);
            svg.appendChild(p);
        }
        return svg;
    }

    function resolveTurnForToolbar(toolbarEl, turnsList, doc) {
        if (!toolbarEl || !Array.isArray(turnsList) || !turnsList.length) return null;
        const d = doc || (typeof document !== 'undefined' ? document : null);
        const turnsByUserStep = new Map();
        for (const t of turnsList) {
            if (t && t.userStepIndex != null && Number.isFinite(Number(t.userStepIndex))) {
                turnsByUserStep.set(Number(t.userStepIndex), t);
            }
        }

        const agentEl =
            toolbarEl.closest?.('[data-testid="agent-response"]') ||
            toolbarEl.closest?.('[data-turn-content]')?.querySelector?.('[data-testid="agent-response"]') ||
            toolbarEl.parentElement?.parentElement?.querySelector?.('[data-testid="agent-response"]') ||
            null;

        if (turnsByUserStep.size > 0) {
            let scope = agentEl?.parentElement || toolbarEl.closest?.('[data-turn-content]')?.parentElement || toolbarEl.parentElement;
            for (let hop = 0; scope && hop < 4; hop++, scope = scope.parentElement) {
                const userMsgs = scope.querySelectorAll ? scope.querySelectorAll('[data-testid="user-message"][data-step-index]') : [];
                if (userMsgs.length === 1) {
                    const rawIdx = userMsgs[0].getAttribute?.('data-step-index');
                    const stepNum = rawIdx != null ? Number(rawIdx) : NaN;
                    if (Number.isFinite(stepNum) && turnsByUserStep.has(stepNum)) {
                        return turnsByUserStep.get(stepNum);
                    }
                    break;
                }
                if (userMsgs.length > 1) break;
            }
        }

        if (d && typeof d.querySelectorAll === 'function') {
            const allToolbars = Array.from(d.querySelectorAll('[data-testid="cascade-system-message-toolbar"]'));
            const tbIdx = allToolbars.indexOf(toolbarEl);
            if (tbIdx >= 0) {
                const offset = Math.max(0, turnsList.length - allToolbars.length);
                return turnsList[offset + tbIdx] || turnsList[turnsList.length - 1] || null;
            }
        }
        return turnsList[turnsList.length - 1] || null;
    }

    function buildTurnCostPopoverContent(container, turn, sessionData, opts) {
        if (!container) return;
        container.replaceChildren();
        const dark = isDarkSurface(container);
        const clrAccent = dark ? '#34d399' : '#047857';
        const clrMuted = dark ? '#a1a1aa' : '#65656e';
        const clrBorder = dark ? 'rgba(255,255,255,0.10)' : 'rgba(10,10,12,0.09)';
        const clrSecBg = dark ? 'rgba(255,255,255,0.08)' : 'rgba(10,10,12,0.055)';
        const clrCardBg = dark ? 'rgba(255,255,255,0.035)' : 'rgba(10,10,12,0.025)';
        const clrPri = dark ? '#3B82F6' : '#1A73E8';

        if (!turn) {
            container.appendChild(el('div', 'font-weight:600;margin-bottom:4px;', 'Prompt Cost Details'));
            container.appendChild(el('div', `font-size:11px;color:${clrMuted};line-height:1.4;`, 'Waiting for turn usage telemetry from router...'));
            return;
        }

        const totalIn = Number(turn.inputTokens || 0) + Number(turn.cacheReadTokens || 0);
        const uncachedIn = Number(turn.inputTokens || 0);
        const cacheRead = Number(turn.cacheReadTokens || 0);
        const outTok = Number(turn.outputTokens || 0);
        const thinkTok = Number(turn.thoughtsTokens || 0);
        const steps = Number(turn.steps || 0) || (Array.isArray(turn.subSteps) ? turn.subSteps.length : 0) || (Array.isArray(turn.modelBreakdown) ? turn.modelBreakdown.reduce((acc, m) => acc + Number(m.steps || 0), 0) : 0) || 1;
        const toolsCount = Number(turn.toolsCount || 0);
        const hitPct = Number(turn.cacheHitPct || 0);
        const costUsd = Number(turn.costUsd || 0);
        const savingsUsd = Number(turn.savingsUsd || 0);
        const cumUsd = Number(turn.cumulativeCostUsd || sessionData?.sessionCostUsd || 0);
        const dispModel = (turn.model && String(turn.model).toLowerCase() !== 'unknown') ? String(turn.model) : (sessionData?.model || 'Unknown');
        const acctLabel = formatUsageAccountLabel(turn.accountEmail || sessionData?.accountEmail);
        const provLabel = String(turn.provider || sessionData?.provider || '');
        const clrWarn = dark ? '#fbbf24' : '#b45309';

        const hdrMeta = [fmtUsd(costUsd), `${steps} ${steps === 1 ? 'req' : 'reqs'}`];
        if (toolsCount > 0) hdrMeta.push(`${toolsCount} ${toolsCount === 1 ? 'tool' : 'tools'}`);
        if (turn.promptWallMs > 0) hdrMeta.push(fmtMs(turn.promptWallMs));
        container.appendChild(el('div', `display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:4px 8px;padding-bottom:6px;margin-bottom:6px;border-bottom:1px solid ${clrBorder};`, [
            el('span', 'font-weight:600;font-size:12px;', 'Prompt Cost Details'),
            el('span', `font-variant-numeric:tabular-nums;font-weight:700;font-size:11.5px;color:${clrAccent};overflow-wrap:anywhere;`, hdrMeta.join(' · ')),
        ]));

        const addRow = (label, value, bold, valColor) => {
            container.appendChild(el('div', 'display:flex;justify-content:space-between;align-items:baseline;gap:10px;padding:2px 0;font-size:11.5px;', [
                el('span', `color:${clrMuted};white-space:nowrap;flex-shrink:0;`, label),
                el('span', `font-variant-numeric:tabular-nums;font-weight:${bold ? 600 : 500};white-space:nowrap;text-align:right;overflow:hidden;text-overflow:ellipsis;min-width:0;${valColor ? `color:${valColor};` : ''}`, value, { title: String(value) }),
            ]));
        };

        addRow('Model', dispModel, false, '');
        if (acctLabel || provLabel) {
            addRow('Account / Provider', provLabel ? `${acctLabel || 'Default'} (${provLabel})` : acctLabel, false, '');
        }
        const wallMs = Number(turn.promptWallMs || turn.durationMs || 0);
        const aiMs = Number(turn.aiSumMs || turn.durationMs || 0);
        const toolMs = Number(turn.toolExecMs || Math.max(0, wallMs - aiMs));
        if (wallMs > 0) {
            const timeParts = [fmtMs(wallMs)];
            if (aiMs > 0 && toolMs >= 100) timeParts.push(`(AI ${fmtMs(aiMs)} · Tools ${fmtMs(toolMs)})`);
            addRow('Prompt Wall Time', timeParts.join(' '), false, '');
        }
        const streamBits = [];
        if (turn.ttftMs > 0) streamBits.push(`TTFT ${fmtMs(turn.ttftMs)}`);
        if (turn.genMs > 0) streamBits.push(`Stream ${fmtMs(turn.genMs)}`);
        if (turn.toolWaitMs > 0) streamBits.push(`Pauses ${fmtMs(turn.toolWaitMs)}`);
        if (streamBits.length > 0) addRow('Timing Breakdown', streamBits.join(' · '), false, '');
        const spdBits = [];
        if (turn.tokPerSec > 0) spdBits.push(`${turn.tokPerSec} t/s decode`);
        if (turn.e2eTokPerSec > 0) spdBits.push(`${turn.tokPerSec > 0 ? '' : '~'}${turn.e2eTokPerSec} e2e`);
        if (spdBits.length > 0) {
            const qSuffix = turn.rateQuality && turn.rateQuality !== 'ok' ? ` (${turn.rateQuality})` : '';
            addRow('Speed (Dec / E2E)', spdBits.join(' · ') + qSuffix, false, '');
            if (turn.rateQuality === 'buffered') {
                addRow('Buffered Burst', 'Held pre-TTFT/upstream — safe ~E2E shown', false, clrWarn);
            }
        }

        addRow('Input (uncached)', `${fmtTok(uncachedIn)} tok`, false, '');
        const cStatus = String(turn.cacheStatus || (cacheRead > 0 ? 'hit' : 'miss'));
        addRow(
            'Cache Read',
            cacheRead > 0
                ? `${fmtTok(cacheRead)} (${hitPct}%${savingsUsd > 0 ? ` · saved ${fmtUsd(savingsUsd)}` : ''} · ${cStatus})`
                : `0 (${hitPct}% · ${cStatus})`,
            false,
            cacheRead > 0 ? clrAccent : (turn.anomaly ? clrWarn : '')
        );
        if (turn.anomaly) addRow('Cache Status', 'Drop detected vs previous turn', true, clrWarn);
        addRow('Total Input', `${fmtTok(totalIn)} tok`, false, '');
        addRow('Output', `${fmtTok(outTok)}${thinkTok > 0 ? ` (+${fmtTok(thinkTok)} think)` : ''} tok`, false, '');
        addRow('Turn Cost', fmtUsd(costUsd), true, clrAccent);
        if (cumUsd > 0) {
            addRow('Session Total', fmtUsd(cumUsd), false, '');
        }

        const toolList = Array.isArray(turn.toolBreakdown) ? turn.toolBreakdown : [];
        if (toolList.length > 0) {
            const tSec = el('div', `margin-top:7px;padding-top:6px;border-top:1px solid ${clrBorder};`);
            tSec.appendChild(el('div', `font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:${clrMuted};margin-bottom:4px;`, `Tools Executed (${toolsCount})`));
            const chips = el('div', 'display:flex;flex-wrap:wrap;gap:4px;');
            for (const tb of toolList) {
                chips.appendChild(el('span', `padding:2px 8px;border-radius:9999px;border:none;background:${clrSecBg};font-size:10.5px;font-family:monospace;white-space:nowrap;`, `${tb.name} ×${tb.count}`));
            }
            tSec.appendChild(chips);
            container.appendChild(tSec);
        }

        const rawBreakdown = Array.isArray(turn.modelBreakdown) && turn.modelBreakdown.length > 0
            ? turn.modelBreakdown
            : [{
                model: dispModel,
                steps,
                inputTokens: uncachedIn,
                cacheReadTokens: cacheRead,
                outputTokens: outTok,
                thoughtsTokens: thinkTok,
                costUsd,
                savingsUsd,
            }];
        const isOrchestratorTurn = /orchestrator/i.test(dispModel) || rawBreakdown.some((m) => /orchestrator/i.test(String(m?.model || '')));
        if (rawBreakdown.length > 1 || isOrchestratorTurn) {
            const sec = el('div', `margin-top:7px;padding-top:6px;border-top:1px solid ${clrBorder};`, null, { 'data-suite-model-breakdown': '1' });
            sec.appendChild(el('div', `font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:${clrMuted};margin-bottom:4px;`, isOrchestratorTurn ? 'Orchestrator · By Model Breakdown' : 'By Model Breakdown'));
            for (const mb of rawBreakdown) {
                const mName = String(mb.model || 'Unknown');
                const mSteps = Number(mb.steps || 1);
                const mIn = Number(mb.inputTokens || 0) + Number(mb.cacheReadTokens || 0);
                const mOut = Number(mb.outputTokens || 0);
                const mCost = Number(mb.costUsd || 0);
                sec.appendChild(el('div', 'display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:2px 0;font-size:11px;', [
                    el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;font-weight:500;', `${mName} (${mSteps}×)`, { title: `${mName} — ${mSteps} request(s)` }),
                    el('span', 'font-variant-numeric:tabular-nums;white-space:nowrap;flex-shrink:0;', `${fmtTok(mIn)}/${fmtTok(mOut)} · ${fmtUsd(mCost)}`),
                ]));
            }
            if (isOrchestratorTurn && rawBreakdown.length === 1) {
                sec.appendChild(el('div', `margin-top:3px;font-size:10px;color:${clrMuted};line-height:1.35;`, 'Worker routing handled server-side under this Orchestrator endpoint; distinct sub-model calls appear here automatically when emitted.'));
            }
            container.appendChild(sec);
        }

        const subSteps = Array.isArray(turn.subSteps) ? turn.subSteps : [];
        if (subSteps.length > 0) {
            const stSec = el('div', `margin-top:7px;padding-top:6px;border-top:1px solid ${clrBorder};`);
            const isOpen = typeof opts?.subStepsOpen === 'boolean' ? opts.subStepsOpen : (subSteps.length <= 6);
            const hdrBtn = el('button', `display:flex;width:100%;justify-content:space-between;align-items:center;background:none;border:none;padding:0;margin-bottom:${isOpen ? '5px' : '0'};color:${clrMuted};cursor:pointer;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;`, [
                el('span', '', `Internal Steps (${subSteps.length})`),
                el('span', '', isOpen ? 'Hide ▲' : 'Show ▼'),
            ], { type: 'button' });
            const bodyList = el('div', `display:${isOpen ? 'flex' : 'none'};flex-direction:column;gap:5px;`);
            for (let i = 0; i < subSteps.length; i++) {
                const ss = subSteps[i];
                const sIn = Number(ss.inputTokens || 0) + Number(ss.cacheReadTokens || 0);
                const sOut = Number(ss.outputTokens || 0);
                const sThk = Number(ss.thoughtsTokens || 0);
                const sSpd = ss.tokPerSec > 0 ? `${ss.tokPerSec}t/s` : (ss.e2eTokPerSec > 0 ? `~${ss.e2eTokPerSec}e2e${ss.rateQuality === 'buffered' ? ' (buffered)' : ''}` : '');
                const sDur = ss.durationMs > 0 ? fmtMs(ss.durationMs) : (ss.streamMs > 0 ? fmtMs(ss.streamMs) : '');
                const sTime = ss.tsMs > 0 ? new Date(ss.tsMs).toLocaleTimeString([], { hour12: false }) : '';
                const sTools = Array.isArray(ss.tools) && ss.tools.length > 0 ? ss.tools.join(', ') : '';
                const card = el('div', `padding:6px 8px;border-radius:10px;border:1px solid ${clrBorder};background:${clrCardBg};font-size:10.5px;line-height:1.38;`);
                const topBits = [`#${i + 1}`, sTime, ss.model || dispModel, sDur, sSpd].filter(Boolean);
                card.appendChild(el('div', 'display:flex;justify-content:space-between;gap:6px;font-weight:600;', [
                    el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', topBits.join(' · ')),
                    el('span', `color:${clrAccent};font-variant-numeric:tabular-nums;white-space:nowrap;`, fmtUsd(ss.costUsd || 0)),
                ]));
                const tokStr = `${fmtTok(sIn)} in (${ss.cacheHitPct || 0}% cache) · ${fmtTok(sOut)} out${sThk > 0 ? ` (+${fmtTok(sThk)} think)` : ''}${ss.ttftMs > 0 ? ` · TTFT ${fmtMs(ss.ttftMs)}` : ''}`;
                card.appendChild(el('div', `color:${clrMuted};font-variant-numeric:tabular-nums;`, tokStr));
                if (sTools) {
                    card.appendChild(el('div', `color:${clrMuted};font-family:monospace;font-size:10px;overflow-wrap:anywhere;`, `Tools: ${sTools}`));
                }
                bodyList.appendChild(card);
            }
            hdrBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (typeof opts?.onToggleSubSteps === 'function') {
                    opts.onToggleSubSteps(!isOpen);
                } else {
                    const next = bodyList.style.display === 'none';
                    bodyList.style.display = next ? 'flex' : 'none';
                    hdrBtn.lastChild.textContent = next ? 'Hide ▲' : 'Show ▼';
                }
            });
            stSec.appendChild(hdrBtn);
            stSec.appendChild(bodyList);
            container.appendChild(stSec);
        }

        if (typeof opts?.onOpenAudit === 'function') {
            const btnRow = el('div', 'margin-top:8px;display:flex;justify-content:flex-end;');
            const auditBtn = el('button', `padding:5px 12px;border-radius:8px;border:none;background:${clrPri};color:#ffffff;cursor:pointer;font-size:11px;font-weight:500;white-space:nowrap;`, 'Session Audit', { type: 'button' });
            auditBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                opts.onOpenAudit();
            });
            btnRow.appendChild(auditBtn);
            container.appendChild(btnRow);
        }
    }

    function mountResponseCostSummary(isEnabledFn) {
        if (window.__SUITE_RESPONSE_COST_MOUNTED__) return;
        window.__SUITE_RESPONSE_COST_MOUNTED__ = true;

        const enabledCheck = typeof isEnabledFn === 'function'
            ? isEnabledFn
            : () => (typeof isExpFlagEnabled === 'function' ? isExpFlagEnabled('enable-cost-accumulator', true) : true);

        let latestUsage = null;
        let activePop = null;
        let activeBtn = null;
        let activeToolbar = null;

        if (typeof document !== 'undefined' && document.head && typeof document.createElement === 'function' && !document.getElementById('suite-cost-pop-style')) {
            const cst = document.createElement('style');
            cst.id = 'suite-cost-pop-style';
            cst.textContent = [
                '@keyframes suite-cost-in{from{opacity:0;transform:translateY(4px) scale(0.985);}to{opacity:1;transform:none;}}',
                '.suite-turn-cost-popover{animation:suite-cost-in 140ms cubic-bezier(0.16,1,0.3,1) both;transform-origin:bottom right;scrollbar-width:none;-webkit-font-smoothing:antialiased;}',
                '.suite-turn-cost-popover::-webkit-scrollbar{display:none;}',
                '.suite-turn-cost-popover.suite-pop-closing{opacity:0 !important;transform:translateY(3px) scale(0.985) !important;pointer-events:none !important;transition:opacity 110ms cubic-bezier(0.16,1,0.3,1),transform 110ms cubic-bezier(0.16,1,0.3,1) !important;}',
                '.suite-turn-cost-popover button{transition:background-color 130ms ease,filter 130ms ease;}',
                '.suite-turn-cost-popover button:hover{filter:brightness(0.96);}',
            ].join('');
            document.head.appendChild(cst);
        }

        function closePop() {
            if (activePop) {
                const closing = activePop;
                activePop = null;
                if (closing.isConnected && closing.classList && typeof closing.classList.add === 'function' && typeof setTimeout === 'function') {
                    closing.classList.add('suite-pop-closing');
                    setTimeout(() => { try { closing.remove(); } catch (_) {} }, 115);
                } else {
                    try { closing.remove(); } catch (_) {}
                }
            }
            activeBtn = null;
            activeToolbar = null;
        }
        _suiteFeaturesScope.add(closePop);

        function positionPop(pop, btn) {
            if (!pop || !btn) return;
            const r = btn.getBoundingClientRect();
            const vw = window.visualViewport?.width || window.innerWidth || 1024;
            const vh = window.visualViewport?.height || window.innerHeight || 768;
            const w = Math.min(pop.offsetWidth || 336, vw - 16);
            const h = Math.min(pop.offsetHeight || 220, vh - 16);
            const left = Math.max(8, Math.min(vw - w - 8, r.left - w + r.width));
            const topAbove = r.top - h - 8;
            const top = topAbove >= 8 ? topAbove : Math.min(vh - h - 8, r.bottom + 8);
            pop.style.left = Math.round(left) + 'px';
            pop.style.top = Math.round(Math.max(8, top)) + 'px';
        }

        function updateButtonTitle(btn, toolbar) {
            const turn = resolveTurnForToolbar(toolbar, latestUsage?.turnsList || [], document);
            if (!turn) {
                btn.setAttribute('title', 'Prompt Cost Details');
                return;
            }
            const totIn = Number(turn.inputTokens || 0) + Number(turn.cacheReadTokens || 0);
            const steps = Number(turn.steps || 1);
            const modCnt = Array.isArray(turn.modelBreakdown) ? turn.modelBreakdown.length : 1;
            const modSuffix = modCnt > 1 ? ` · ${modCnt} models` : '';
            const wallSuffix = turn.promptWallMs > 0 ? ` · ${fmtMs(turn.promptWallMs)}` : '';
            const toolSuffix = turn.toolsCount > 0 ? ` · ${turn.toolsCount} tools` : '';
            btn.setAttribute('title', `Prompt Cost: ${fmtUsd(turn.costUsd)} (${fmtTok(totIn)} in / ${fmtTok(turn.outputTokens)} out · ${steps} ${steps === 1 ? 'step' : 'steps'}${toolSuffix}${wallSuffix}${modSuffix})`);
        }

        function syncNativeDuplicate(toolbar, enabled) {
            const nativeBtns = toolbar.querySelectorAll('button[aria-label*="Cost summary"], button[title*="Cost summary"]');
            for (const nb of nativeBtns) {
                if (nb.classList.contains('suite-response-cost-btn')) continue;
                if (enabled) {
                    if (nb.dataset.suiteReplacedNativeCost !== '1') {
                        nb.dataset.suiteOrigDisplay = nb.style.display || '';
                        nb.dataset.suiteReplacedNativeCost = '1';
                    }
                    nb.style.display = 'none';
                } else if (nb.dataset.suiteReplacedNativeCost === '1') {
                    nb.style.display = nb.dataset.suiteOrigDisplay || '';
                    delete nb.dataset.suiteReplacedNativeCost;
                }
            }
        }

        async function ensureUsageForPop(btn) {
            if (latestUsage && Array.isArray(latestUsage.turnsList) && latestUsage.turnsList.length > 0) return latestUsage;
            try {
                const cid = detectActiveCascadeId(btn);
                const res = await agyExpFetch(`${getRouterBase()}/api/usage/active?cascadeId=${encodeURIComponent(cid || '')}`);
                if (res.ok) {
                    const d = await res.json();
                    latestUsage = d;
                    return d;
                }
            } catch (_) {}
            return latestUsage;
        }

        function renderActivePop() {
            if (!activePop || !activeToolbar || !activeBtn) return;
            const turn = resolveTurnForToolbar(activeToolbar, latestUsage?.turnsList || [], document);
            const openDashFn = root.__antigravitySuiteFeatures?.openUsageDashboardModal;
            buildTurnCostPopoverContent(activePop, turn, latestUsage, {
                subStepsOpen: activePop._subStepsOpen,
                onToggleSubSteps: (nextOpen) => {
                    if (!activePop) return;
                    activePop._subStepsOpen = nextOpen;
                    renderActivePop();
                },
                onOpenAudit: typeof openDashFn === 'function'
                    ? () => {
                        const acct = latestUsage?.accountEmail || 'all';
                        const cid = latestUsage?.cascadeId || detectActiveCascadeId(activeBtn);
                        closePop();
                        openDashFn(acct, 'audit', cid);
                    }
                    : null,
            });
            positionPop(activePop, activeBtn);
        }

        function attachCostButtons() {
            const enabled = enabledCheck();
            const toolbars = document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]');
            for (const toolbar of toolbars) {
                syncNativeDuplicate(toolbar, enabled);
                let costBtn = toolbar.querySelector('.suite-response-cost-btn');
                if (!enabled) {
                    if (costBtn) costBtn.style.display = 'none';
                    continue;
                }
                if (!costBtn) {
                    const saveBtn = toolbar.querySelector('.suite-response-save-btn');
                    const copyBtn = toolbar.querySelector('button[aria-label="Copy"], button[aria-label="Copied"]');
                    const anchor = saveBtn || copyBtn;
                    if (!anchor || !anchor.parentElement) continue;

                    costBtn = document.createElement('button');
                    costBtn.type = 'button';
                    costBtn.className = 'suite-response-cost-btn text-secondary-foreground hover:text-foreground transition-colors cursor-pointer inline-flex items-center justify-center rounded-md h-7 w-7 hover:bg-muted/60';
                    costBtn.setAttribute('aria-label', 'Prompt cost details');
                    costBtn.setAttribute('title', 'Prompt Cost Details');
                    costBtn.style.cssText = 'background:transparent;border:none;padding:0;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:6px;';
                    costBtn.appendChild(createCostBarChartSvg());

                    costBtn.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        if (activePop && activeBtn === costBtn) {
                            closePop();
                            return;
                        }
                        closePop();
                        activeBtn = costBtn;
                        activeToolbar = toolbar;
                        const dark = isDarkSurface(document.body);
                        const popBg = dark ? '#18181b' : '#ffffff';
                        const popFg = dark ? '#f4f4f5' : '#0a0a0c';
                        const popBorder = dark ? 'rgba(255,255,255,0.10)' : 'rgba(10,10,12,0.09)';
                        const popShadow = dark ? '0 10px 28px rgba(0,0,0,0.48)' : '0 10px 26px rgba(10,10,12,0.10), 0 1px 3px rgba(10,10,12,0.05)';
                        activePop = el('div', `position:fixed;z-index:2147483580;width:392px;max-width:calc(100vw - 16px);max-height:min(500px,calc(100dvh - 28px));overflow-y:auto;overscroll-behavior:contain;box-sizing:border-box;padding:10px 12px;border-radius:10px;background:${popBg};color:${popFg};border:1px solid ${popBorder};box-shadow:${popShadow};font-family:"Google Sans",Inter,system-ui,-apple-system,sans-serif;font-size:12px;direction:ltr;`, null, { className: 'suite-turn-cost-popover' });
                        document.body.appendChild(activePop);
                        renderActivePop();
                        await ensureUsageForPop(costBtn);
                        if (activePop && activeBtn === costBtn) renderActivePop();
                    });

                    anchor.insertAdjacentElement('afterend', costBtn);
                } else {
                    costBtn.style.display = 'inline-flex';
                }
                updateButtonTitle(costBtn, toolbar);
            }
        }

        _suiteFeaturesScope.on(window, 'suite:usage-active', (ev) => {
            if (ev && ev.detail) {
                latestUsage = ev.detail;
                attachCostButtons();
                if (activePop) renderActivePop();
            }
        });
        _suiteFeaturesScope.on(window, 'suite:flags-updated', attachCostButtons);
        _suiteFeaturesScope.on(document, 'click', (e) => {
            if (activePop && !activePop.contains(e.target) && (!activeBtn || !activeBtn.contains(e.target))) {
                closePop();
            }
        });
        _suiteFeaturesScope.on(document, 'keydown', (e) => {
            if (activePop && e.key === 'Escape') closePop();
        });

        attachCostButtons();
        registerUiAttachCallback(attachCostButtons);
        _suiteFeaturesScope.interval(() => {
            if (!document.hidden) attachCostButtons();
        }, 30000);
        _suiteFeaturesScope.add(() => {
            window.__SUITE_RESPONSE_COST_MOUNTED__ = false;
        });
    }

    const COST_BAR_PATHS = ['M4 20h16', 'M7 16v-5', 'M12 16V6', 'M17 16v-8'];
    let _costIconGuardMounted = false;

    function isNativeCostDollarSvg(svg) {
        if (!svg || typeof svg.querySelectorAll !== 'function') return false;
        if (svg.getAttribute?.('data-suite-cost-icon') === 'bar-chart') return false;
        if (svg.querySelector?.('path[d="M4 20h16"]')) {
            try { svg.setAttribute('data-suite-cost-icon', 'bar-chart'); } catch (_) {}
            return false;
        }
        const cls = String(svg.getAttribute?.('class') || '');
        if (/\blucide-(?:circle-dollar-sign|dollar-sign)\b/.test(cls)) return true;
        const paths = svg.querySelectorAll('path');
        for (let i = 0; i < paths.length; i++) {
            const d = String(paths[i]?.getAttribute?.('d') || '');
            if (d.startsWith('M16 8h-6') || d.startsWith('M12 18V6') || d === 'M12 2v20' || d.includes('17 5H9.5')) {
                return true;
            }
        }
        return Boolean(svg.querySelector?.('circle') && paths.length > 0);
    }

    function swapCostDollarIconsInDom(doc) {
        const d = doc || (typeof document !== 'undefined' ? document : null);
        if (!d || typeof d.querySelectorAll !== 'function') return 0;
        const svgs = d.querySelectorAll('button[aria-label*="Cost summary"] svg, button[title*="Cost summary"] svg');
        let replaced = 0;
        for (let i = 0; i < svgs.length; i++) {
            const svg = svgs[i];
            if (!isNativeCostDollarSvg(svg)) continue;
            try {
                while (svg.firstChild) svg.removeChild(svg.firstChild);
                const ns = 'http://www.w3.org/2000/svg';
                for (const pathD of COST_BAR_PATHS) {
                    const p = d.createElementNS(ns, 'path');
                    p.setAttribute('d', pathD);
                    svg.appendChild(p);
                }
                if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', '0 0 24 24');
                if (!svg.getAttribute('fill')) svg.setAttribute('fill', 'none');
                if (!svg.getAttribute('stroke')) svg.setAttribute('stroke', 'currentColor');
                if (!svg.getAttribute('stroke-width')) svg.setAttribute('stroke-width', '1.8');
                svg.setAttribute('data-suite-cost-icon', 'bar-chart');
                replaced += 1;
            } catch (_) {}
        }
        return replaced;
    }

    function mountCostIconGuard() {
        if (_costIconGuardMounted || typeof document === 'undefined') return;
        _costIconGuardMounted = true;
        _suiteFeaturesScope.add(() => { _costIconGuardMounted = false; });
        swapCostDollarIconsInDom(document);
        registerUiAttachCallback(() => { void swapCostDollarIconsInDom(document); });
    }

    function mountIdeContextCostPill() {
        if (window.__SUITE_IDE_CONTEXT_COST_PILL_MOUNTED__ || typeof document === 'undefined') return;
        window.__SUITE_IDE_CONTEXT_COST_PILL_MOUNTED__ = true;
        _suiteFeaturesScope.add(() => { window.__SUITE_IDE_CONTEXT_COST_PILL_MOUNTED__ = false; });

        let latestData = null;
        let popOpen = false;
        let popEl = null;

        const ringFg = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        const ringBg = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', '14');
        svg.setAttribute('height', '14');
        svg.setAttribute('viewBox', '0 0 16 16');
        svg.style.cssText = 'transform:rotate(-90deg);flex-shrink:0;';
        const r = 6;
        const c = 2 * Math.PI * r;
        ringBg.setAttribute('cx', '8'); ringBg.setAttribute('cy', '8'); ringBg.setAttribute('r', String(r));
        ringBg.setAttribute('fill', 'none'); ringBg.setAttribute('stroke', 'currentColor'); ringBg.setAttribute('stroke-opacity', '0.25'); ringBg.setAttribute('stroke-width', '2');
        ringFg.setAttribute('cx', '8'); ringFg.setAttribute('cy', '8'); ringFg.setAttribute('r', String(r));
        ringFg.setAttribute('fill', 'none'); ringFg.setAttribute('stroke', '#3b82f6'); ringFg.setAttribute('stroke-width', '2');
        ringFg.setAttribute('stroke-dasharray', String(c)); ringFg.setAttribute('stroke-dashoffset', String(c)); ringFg.setAttribute('stroke-linecap', 'round');
        svg.appendChild(ringBg);
        svg.appendChild(ringFg);

        const txtSpan = el('span', 'font-variant-numeric:tabular-nums;font-size:11px;font-weight:500;', '0%');
        const pill = el('button', 'display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 7px;border-radius:999px;border:1px solid rgba(128,128,128,0.22);background:transparent;color:inherit;cursor:pointer;font-size:11px;opacity:0.88;margin-left:4px;', [svg, txtSpan], { id: 'suite-ide-context-cost-pill', type: 'button', title: 'Context Window & Session Cost' });

        function closePop() {
            popOpen = false;
            if (popEl) { popEl.remove(); popEl = null; }
        }
        _suiteFeaturesScope.add(closePop);

        function renderPop() {
            if (!popEl) return;
            popEl.replaceChildren();
            const d = latestData || { currentContextTokens: 0, contextLimit: 200000, contextPct: 0, totalInputTokens: 0, totalCacheReadTokens: 0, totalOutputTokens: 0, cacheHitPct: 0, sessionCostUsd: 0, cacheSavingsUsd: 0, model: 'Unknown' };
            popEl.appendChild(el('div', 'display:flex;justify-content:space-between;font-weight:600;margin-bottom:6px;', [
                el('span', '', 'Context & Cost'),
                el('span', 'opacity:0.8;', `${d.contextPct || 0}%`),
            ]));
            const bar = el('div', 'height:6px;width:100%;border-radius:999px;background:rgba(128,128,128,0.25);overflow:hidden;margin-bottom:8px;');
            const pct = Math.min(100, Number(d.contextPct || 0));
            const col = pct >= 85 ? '#ef4444' : pct >= 65 ? '#f59e0b' : '#3b82f6';
            bar.appendChild(el('div', `height:100%;width:${pct}%;background:${col};`));
            popEl.appendChild(bar);
            const isPopDark = isDarkSurface(popEl);
            const cs = String(d.lastTurnCacheStatus || 'unknown');
            const lastCacheRow = cs === 'hit'
                ? ['Last Turn Cache', `CACHED · ${d.lastTurnCacheHitPct || 0}% (${fmtTok(d.lastTurnCacheReadTokens)} / ${fmtTok(d.lastTurnPromptTokens)})`, isPopDark ? '#34d399' : '#047857']
                : cs === 'miss'
                    ? ['Last Turn Cache', `NOT CACHED · 0% (0 / ${fmtTok(d.lastTurnPromptTokens)})`, isPopDark ? '#f59e0b' : '#b45309']
                    : cs === 'below_min'
                        ? ['Last Turn Cache', `<1024 tok (${fmtTok(d.lastTurnPromptTokens)})`, '']
                        : null;
            const rows = [
                ['Model', String(d.model || 'Unknown')],
                ['Context', `${fmtTok(d.currentContextTokens)} / ${fmtTok(d.contextLimit)}`],
                ['Input / Cache', `${fmtTok(d.totalInputTokens)} / ${fmtTok(d.totalCacheReadTokens)} (${d.cacheHitPct || 0}%)`],
                lastCacheRow,
                ['Output', fmtTok(d.totalOutputTokens)],
                ['Session Cost', fmtUsd(d.sessionCostUsd)],
                ['Cache Saved', fmtUsd(d.cacheSavingsUsd)],
            ].filter(Boolean);
            for (const [k, v, valCol] of rows) {
                popEl.appendChild(el('div', 'display:flex;justify-content:space-between;gap:12px;padding:2px 0;font-size:11.5px;', [
                    el('span', 'opacity:0.7;', k),
                    el('span', `font-variant-numeric:tabular-nums;font-weight:500;${valCol ? `color:${valCol};` : ''}`, v),
                ]));
            }
        }

        pill.addEventListener('click', (e) => {
            e.stopPropagation();
            if (popOpen) { closePop(); return; }
            popOpen = true;
            popEl = el('div', 'position:fixed;z-index:2147483580;width:270px;max-width:calc(100vw - 16px);max-height:calc(100dvh - 28px);overflow-y:auto;overscroll-behavior:contain;box-sizing:border-box;padding:10px 12px;border-radius:10px;background:var(--vscode-editorWidget-background,#1e1e1e);color:var(--vscode-editorWidget-foreground,#e4e4e7);border:1px solid var(--vscode-editorWidget-border,rgba(255,255,255,0.16));box-shadow:0 10px 28px rgba(0,0,0,0.45);font-size:12px;direction:ltr;');
            document.body.appendChild(popEl);
            renderPop();
            const rect = pill.getBoundingClientRect();
            const vw = window.visualViewport?.width || window.innerWidth || 1024;
            const popW = Math.min(popEl.offsetWidth || 270, vw - 16);
            popEl.style.left = Math.max(8, Math.min(vw - popW - 8, rect.left)) + 'px';
            popEl.style.top = Math.max(8, rect.top - popEl.offsetHeight - 8) + 'px';
        });
        _suiteFeaturesScope.on(document, 'click', (e) => { if (popOpen && popEl && !popEl.contains(e.target) && !pill.contains(e.target)) closePop(); });

        async function refreshPill() {
            if (document.hidden) return;
            const cid = detectActiveCascadeId(pill);
            try {
                const res = await agyExpFetch(`${getRouterBase()}/api/usage/active?cascadeId=${encodeURIComponent(cid || '')}`);
                if (!res.ok) return;
                const data = await res.json();
                latestData = data;
                const ratio = Math.min(1, Number(data.contextPct || 0) / 100);
                ringFg.setAttribute('stroke-dashoffset', String(c * (1 - ratio)));
                ringFg.setAttribute('stroke', ratio >= 0.85 ? '#ef4444' : ratio >= 0.65 ? '#f59e0b' : '#3b82f6');
                const parts = [];
                if (isExpFlagEnabled('enable-context-usage-indicator', true)) parts.push(`${Math.round(Number(data.contextPct || 0))}%`);
                if (isExpFlagEnabled('enable-cost-accumulator', true) && Number(data.sessionCostUsd || 0) > 0) parts.push(fmtUsd(data.sessionCostUsd));
                txtSpan.textContent = parts.join(' · ') || '0%';
                if (popOpen) renderPop();
            } catch (_) {}
        }

        function attachPill() {
            if (document.getElementById('suite-ide-context-cost-pill')) return;
            if (document.querySelector('[data-suite-context-indicator="native"]')) return;
            const anchor = document.getElementById('antigravity-account-pill') || document.querySelector('[data-testid="model-selector-trigger"]');
            if (anchor && anchor.parentElement) {
                anchor.parentElement.insertBefore(pill, anchor.nextSibling);
                void refreshPill();
            }
        }
        attachPill();
        registerUiAttachCallback(attachPill);
        _suiteFeaturesScope.interval(() => { if (!document.hidden && !document.getElementById('suite-ide-context-cost-pill')) attachPill(); }, 15000);
        _suiteFeaturesScope.interval(() => { if (!document.hidden && document.getElementById('suite-ide-context-cost-pill')) void refreshPill(); }, 12000);
    }

    const exportsObj = {
        mountResponseCostSummary,
        resolveTurnForToolbar,
        buildTurnCostPopoverContent,
        mountCostIconGuard,
        swapCostDollarIconsInDom,
        mountIdeContextCostPill,
    };
    root.__antigravitySuiteFeatures = Object.assign(root.__antigravitySuiteFeatures || {}, exportsObj);
    root.__antigravityContextCost = exportsObj;
    root.__antigravityMountContextCost = function mountContextCostModule(payload, opts) {
        if (payload && typeof setExpSnapshot === 'function') setExpSnapshot(payload);
        if (root.__AGY_CONTEXT_COST_LOADED__) return;
        root.__AGY_CONTEXT_COST_LOADED__ = true;
        mountCostIconGuard();
        mountResponseCostSummary(() => (typeof isExpFlagEnabled === 'function' ? isExpFlagEnabled('enable-cost-accumulator', true) : true));
        if (opts && opts.isIde) {
            if (isExpFlagEnabled('enable-context-usage-indicator', true) || isExpFlagEnabled('enable-cost-accumulator', true)) {
                mountIdeContextCostPill();
            }
        }
    };
})(typeof window !== 'undefined' ? window : globalThis);

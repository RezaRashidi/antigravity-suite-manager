// -------------------------------------------------------------------------
// 8. Auto-Recover Stuck Thinking (0-token) & Zombie Agent Working
// -------------------------------------------------------------------------
function evaluateStallRecoveryState(ctx) {
    const now = Number(ctx.now || Date.now());
    if (!ctx.enabled || !(ctx.timeoutMs > 0) || !ctx.isWorking || ctx.suppressed || ctx.hidden) {
        return { action: 'idle', reason: 'inactive', idleMs: 0 };
    }
    if (ctx.stallLoopDetected) {
        return { action: 'circuit_open', reason: 'stall_loop_circuit_breaker', idleMs: 0 };
    }
    if (ctx.hasPendingApproval) {
        return { action: 'blocked_approval', reason: 'pending_approval', idleMs: 0 };
    }
    if (ctx.hasAliveSubagent) {
        return { action: 'blocked_subagent', reason: 'alive_subagent', idleMs: 0 };
    }
    if (ctx.isStreaming && Number(ctx.liveOutputTokens || 0) > 0 && ctx.lastChunkAtMs > 0 && (now - ctx.lastChunkAtMs) < 25000) {
        return { action: 'wait', reason: 'streaming_output', idleMs: 0 };
    }
    const effectiveProgressAt = Math.max(
        Number(ctx.lastProgressAtMs || 0),
        Number(ctx.lastChunkAtMs || 0),
        Number(ctx.lastTranscriptMtimeMs || 0)
    );
    const idleMs = Math.max(0, now - effectiveProgressAt);
    // Never collide with active router thinking watchdog or its adaptive 1.5x escalation window
    let effectiveTimeoutMs = ctx.timeoutMs;
    if (ctx.isStreaming) {
        const thinkMs = Number(ctx.thinkingTimeoutMs || 0);
        const extMs = Number(ctx.watchdogExtendedMs || 0);
        if (thinkMs > 0) effectiveTimeoutMs = Math.max(effectiveTimeoutMs, thinkMs + 25000);
        if (extMs > 0) effectiveTimeoutMs = Math.max(effectiveTimeoutMs, extMs + 15000);
    }
    const routerAbortReason = String(ctx.routerAbortReason || '');
    const routerAbortAtMs = Number(ctx.routerAbortAtMs || 0);
    const postRouterStuck = Boolean(
        !ctx.isStreaming &&
        /^(thinking_stall_watchdog|stream_idle_timeout|repetitive_thought_loop)$/.test(routerAbortReason) &&
        routerAbortAtMs > 0 &&
        (now - routerAbortAtMs) >= 10000 &&
        effectiveProgressAt <= (routerAbortAtMs + 1000)
    );
    if (idleMs < effectiveTimeoutMs && !postRouterStuck) {
        return { action: 'wait', reason: 'progress_within_window', idleMs };
    }
    const maxAttempts = Number(ctx.maxAttempts || 2);
    if (Number(ctx.recoveryAttempts || 0) >= maxAttempts) {
        return { action: 'max_attempts', reason: 'max_attempts_reached', idleMs };
    }
    if (ctx.hasDraft) {
        return { action: 'blocked_draft', reason: 'user_draft_present', idleMs };
    }
    return { action: 'trigger', reason: postRouterStuck ? routerAbortReason : 'working_stall', idleMs };
}

function mountStallAutoRecover(isEnabledFn, getTimeoutSecFn) {
    if (window.__SUITE_STALL_RECOVER_MOUNTED__) return;
    window.__SUITE_STALL_RECOVER_MOUNTED__ = true;

    const enabledCheck = typeof isEnabledFn === 'function' ? isEnabledFn : () => globalThis.__SUITE_AUTO_RECOVER_STALL !== false;
    const timeoutSecCheck = typeof getTimeoutSecFn === 'function'
        ? getTimeoutSecFn
        : () => Number(globalThis.__SUITE_WORKING_STALL_TIMEOUT_SEC !== undefined ? globalThis.__SUITE_WORKING_STALL_TIMEOUT_SEC : 90);

    let latestUsage = null;
    let lastCid = '';
    let lastDomSig = '';
    let lastProgressAtMs = Date.now();
    let routerAbortAtMs = 0;
    let lastSeenAbortReason = '';
    let recoveryAttempts = 0;
    let suppressedForTurn = false;
    let busyRecovering = false;
    let bannerEl = null;
    let countdownTid = null;
    let countdownSec = 0;
    let lastCooldownAt = 0;

    let monitorTid = null;
    function stopIdleMonitor() {
        if (monitorTid) {
            clearInterval(monitorTid);
            monitorTid = null;
        }
    }
    function ensureActiveMonitor() {
        if (monitorTid || document.hidden) return;
        const snap = readDomWorkingSnapshot();
        if (!snap.isWorking && !latestUsage?.isStreaming) return;
        monitorTid = setInterval(() => {
            if (!document.hidden) void tickCheck();
        }, 2500);
    }

    window.addEventListener('suite:usage-active', (ev) => {
        if (ev && ev.detail) {
            latestUsage = ev.detail;
            if (ev.detail.isStreaming) ensureActiveMonitor();
            if (ev.detail.lastAbortReason && ev.detail.lastAbortReason !== lastSeenAbortReason && !ev.detail.isStreaming) {
                lastSeenAbortReason = ev.detail.lastAbortReason;
                routerAbortAtMs = Date.now();
                ensureActiveMonitor();
            } else if (ev.detail.isStreaming && Number(ev.detail.liveOutputTokens || 0) > 0) {
                routerAbortAtMs = 0;
                lastSeenAbortReason = '';
                recoveryAttempts = 0;
            }
        }
    });

    function removeBanner() {
        if (countdownTid) { clearInterval(countdownTid); countdownTid = null; }
        if (bannerEl) { bannerEl.remove(); bannerEl = null; }
    }

    function findActiveView() {
        return (
            document.querySelector('[data-testid="conversation-view"]:not([hidden])') ||
            document.querySelector('[data-testid="conversation-view"]') ||
            document
        );
    }

    function readDomWorkingSnapshot() {
        const view = findActiveView();
        const sendBtn =
            view.querySelector('[data-testid="chat-composer-send-wrapper"] button') ||
            document.querySelector('[data-testid="chat-composer-send-wrapper"] button');
        const btnLabel = (sendBtn?.getAttribute?.('aria-label') || sendBtn?.title || sendBtn?.textContent || '').toLowerCase();
        const hasStopBtn = Boolean(sendBtn && /(stop|cancel|abort)/.test(btnLabel) && !sendBtn.disabled);

        const responses = view.querySelectorAll ? view.querySelectorAll('[data-testid="agent-response"]') : [];
        const tail = responses.length ? responses[responses.length - 1] : null;
        const h6 = tail ? tail.querySelector(':scope > h6') : null;
        const hasWorkingH6 = Boolean(h6 && /agent working/i.test(h6.textContent || ''));

        let hasPendingApproval = Boolean(view.querySelector && view.querySelector('textarea[data-testid="ask-question-writein"]'));
        if (!hasPendingApproval && tail && tail.querySelectorAll) {
            const btns = tail.querySelectorAll('button');
            for (const b of btns) {
                if (b.disabled) continue;
                const txt = (b.getAttribute?.('aria-label') || b.textContent || '').trim();
                if (/^(allow|accept|proceed|approve|run command|always allow|reject|deny|submit)$/i.test(txt)) {
                    hasPendingApproval = true;
                    break;
                }
            }
        }
        if (!hasPendingApproval && view.querySelectorAll) {
            const cards = view.querySelectorAll('[data-testid="turn-cards-container"]');
            const lastCard = cards.length ? cards[cards.length - 1] : null;
            if (lastCard && lastCard.querySelectorAll) {
                for (const b of lastCard.querySelectorAll('button')) {
                    if (b.disabled) continue;
                    const txt = (b.getAttribute?.('aria-label') || b.textContent || '').trim();
                    if (/^(allow|accept|proceed|approve|run command|always allow|reject|deny|submit)$/i.test(txt)) {
                        hasPendingApproval = true;
                        break;
                    }
                }
            }
        }

        const stepsCount = tail ? (tail.querySelectorAll('[data-step-rows] > *').length || 0) : 0;
        const tailTextLen = tail ? ((tail.textContent || '').length) : 0;
        const sig = `${responses.length}|${stepsCount}|${tailTextLen}|${hasWorkingH6 ? 1 : 0}`;
        return {
            isWorking: hasStopBtn || hasWorkingH6,
            stopBtn: hasStopBtn ? sendBtn : null,
            hasPendingApproval,
            sig,
            tailTextLen,
        };
    }

    async function executeStopAndContinue(triggerBtn) {
        if (busyRecovering) return;
        busyRecovering = true;
        removeBanner();
        recoveryAttempts += 1;
        lastCooldownAt = Date.now();
        const cid = detectActiveCascadeId(triggerBtn);
        try {
            if (cid) {
                await fetch(`${getRouterBase()}/api/usage/abort-stream`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ cascadeId: cid }),
                }).catch(() => {});
            }
            const snap1 = readDomWorkingSnapshot();
            if (snap1.stopBtn && typeof snap1.stopBtn.click === 'function') {
                snap1.stopBtn.click();
            }
            const waitDeadline = Date.now() + 4500;
            while (Date.now() < waitDeadline) {
                await new Promise((r) => setTimeout(r, 180));
                if (!readDomWorkingSnapshot().stopBtn) break;
            }
            if (getComposerDraft().length > 0) {
                showActionToast('Recovery stopped stuck turn; draft preserved (not sent).');
                return;
            }
            const sent = insertAndSendPrompt('Continue.', null, () => {
                showActionToast(`Auto-resumed stuck chat (${recoveryAttempts}/2)`);
            }, { statusMessage: 'Resuming...' });
            if (!sent) {
                showActionToast('Stopped stuck turn (click Send manually if needed).');
            }
            lastProgressAtMs = Date.now();
            routerAbortAtMs = 0;
        } finally {
            busyRecovering = false;
        }
    }

    function showCountdownToast(reasonLabel, idleMs) {
        if (bannerEl) return;
        const secStalled = Math.round((idleMs || 0) / 1000);
        countdownSec = 5;
        const dark = isDarkSurface(document.body);
        bannerEl = el(
            'div',
            `position:fixed;bottom:24px;right:24px;z-index:9999999;display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:10px;background:${dark ? 'rgba(24,24,27,0.96)' : '#ffffff'};color:${dark ? '#f4f4f5' : '#18181b'};border:1px solid rgba(245,158,11,0.55);box-shadow:0 12px 30px rgba(0,0,0,0.42);font-size:12px;direction:ltr;`
        );
        const msgEl = el('span', 'font-weight:500;', `Stalled (${secStalled > 0 ? secStalled + 's' : reasonLabel}) — Auto-resuming in ${countdownSec}s`);
        const nowBtn = el('button', 'padding:3px 8px;border-radius:6px;border:none;background:#f59e0b;color:#18181b;font-weight:600;font-size:11px;cursor:pointer;', 'Now', { type: 'button' });
        const cancelBtn = el('button', 'padding:3px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:transparent;color:inherit;font-size:11px;cursor:pointer;', 'Cancel', { type: 'button' });
        nowBtn.addEventListener('click', () => { void executeStopAndContinue(nowBtn); });
        cancelBtn.addEventListener('click', () => {
            suppressedForTurn = true;
            removeBanner();
        });
        bannerEl.appendChild(msgEl);
        bannerEl.appendChild(nowBtn);
        bannerEl.appendChild(cancelBtn);
        (document.body || document.documentElement).appendChild(bannerEl);

        countdownTid = setInterval(() => {
            if (document.hidden || busyRecovering) return;
            const snap = readDomWorkingSnapshot();
            if (!snap.isWorking || snap.hasPendingApproval || getComposerDraft().length > 0) {
                removeBanner();
                return;
            }
            countdownSec -= 1;
            if (countdownSec <= 0) {
                void executeStopAndContinue(nowBtn);
            } else {
                msgEl.textContent = `Stalled (${secStalled > 0 ? secStalled + 's' : reasonLabel}) — Auto-resuming in ${countdownSec}s`;
            }
        }, 1000);
    }

    const buildEvalCtx = (domSnap, u, nowMs) => ({
        enabled: Boolean(enabledCheck()),
        timeoutMs: Math.max(0, Number(timeoutSecCheck() || 0)) * 1000,
        thinkingTimeoutMs: Math.max(0, Number(globalThis.__SUITE_THINKING_STALL_TIMEOUT_SEC !== undefined ? globalThis.__SUITE_THINKING_STALL_TIMEOUT_SEC : 100)) * 1000,
        watchdogExtendedMs: Number(u?.watchdogExtendedMs || 0),
        stallLoopDetected: Boolean(u?.stallLoopDetected),
        isWorking: domSnap.isWorking,
        hasPendingApproval: domSnap.hasPendingApproval,
        hasAliveSubagent: Boolean(u?.hasAliveSubagent),
        hasDraft: getComposerDraft().length > 0,
        hidden: Boolean(document.hidden),
        isStreaming: Boolean(u?.isStreaming),
        liveOutputTokens: Number(u?.liveOutputTokens || 0),
        lastChunkAtMs: Number(u?.lastChunkAtMs || 0),
        lastTranscriptMtimeMs: Number(u?.lastTranscriptMtimeMs || 0),
        lastProgressAtMs,
        routerAbortAtMs,
        routerAbortReason: u?.lastAbortReason || '',
        recoveryAttempts,
        maxAttempts: 2,
        suppressed: suppressedForTurn,
        now: nowMs,
    });

    async function tickCheck() {
        if (busyRecovering || document.hidden) return;
        const cid = detectActiveCascadeId() || '';
        if (cid && cid !== lastCid) {
            lastCid = cid;
            lastDomSig = '';
            lastProgressAtMs = Date.now();
            routerAbortAtMs = 0;
            lastSeenAbortReason = '';
            recoveryAttempts = 0;
            suppressedForTurn = false;
            removeBanner();
        }

        const snap = readDomWorkingSnapshot();
        if (!snap.isWorking) {
            if (snap.sig !== lastDomSig && snap.tailTextLen > 0) {
                recoveryAttempts = 0;
            }
            lastDomSig = snap.sig;
            lastProgressAtMs = Date.now();
            suppressedForTurn = false;
            removeBanner();
            if (!latestUsage?.isStreaming) stopIdleMonitor();
            return;
        }

        if (snap.sig !== lastDomSig) {
            lastDomSig = snap.sig;
            lastProgressAtMs = Date.now();
        }

        const now = Date.now();
        if ((now - lastCooldownAt) < 30000) return;

        let u = latestUsage && (!latestUsage.cascadeId || !cid || latestUsage.cascadeId === cid) ? latestUsage : null;
        if (evaluateStallRecoveryState(buildEvalCtx(snap, u, now)).action !== 'trigger') return;

        if (cid) {
            try {
                const r = await fetch(`${getRouterBase()}/api/usage/active?cascadeId=${encodeURIComponent(cid)}`);
                if (r.ok) {
                    u = await r.json();
                    latestUsage = u;
                }
            } catch (_) {}
        }
        const verified = buildEvalCtx(readDomWorkingSnapshot(), u, Date.now());
        const verdict = evaluateStallRecoveryState(verified);
        if (verdict.action === 'trigger') {
            showCountdownToast(verdict.reason, verdict.idleMs);
        }
    }

    registerUiAttachCallback(ensureActiveMonitor);
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) stopIdleMonitor();
            else ensureActiveMonitor();
        });
    }
    ensureActiveMonitor();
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
    swapCostDollarIconsInDom(document);
    registerUiAttachCallback(() => { void swapCostDollarIconsInDom(document); });
}

if (typeof document !== 'undefined') {
    mountCostIconGuard();
}

if (root) {
    root.__antigravitySuiteFeatures = {
        applyCompactLayout,
        mountFileContextMenu,
        mountFullTextSearch,
        mountSpeedTelemetry,
        mountResponseCopyAndSave,
        mountStallAutoRecover,
        mountCostIconGuard,
        swapCostDollarIconsInDom,
        evaluateStallRecoveryState,
        stripToolExecutionText,
        extractCleanMarkdownFromSteps,
        openUsageDashboardModal,
        openShareChatModal,
    };
}

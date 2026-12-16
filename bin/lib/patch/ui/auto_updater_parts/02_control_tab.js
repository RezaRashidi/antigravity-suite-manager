async function openGithubRepo() {
    if (isRemoteServerBrowser) {
        try { window.open(GITHUB_REPO_URL, '_blank', 'noopener,noreferrer'); } catch (_) {}
        return;
    }
    const r = await postTurbo('open-url', { url: GITHUB_REPO_URL });
    if (r?.ok) {
        showToast('Opened GitHub repository — thank you for starring!', 'ok');
        return;
    }
    try { window.open(GITHUB_REPO_URL, '_blank', 'noopener,noreferrer'); } catch (_) {}
    showToast(r?.error || 'Could not open GitHub repository', 'err');
}

function makeGithubLinkEl(label = '★ Star on GitHub') {
    const link = domEl('a', {
        className: 'tb-btn sec',
        text: label,
        style: 'text-decoration:none;display:inline-flex;align-items:center;',
        attrs: { href: GITHUB_REPO_URL, target: '_blank', rel: 'noopener noreferrer', title: GITHUB_REPO_URL },
    });
    link.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void openGithubRepo();
    });
    return link;
}

async function triggerApply(mode, extra) {
    const target = extra?.target || getViewTarget();
    try {
        const endpoint = '/api/turbo/apply';
        const res = await agyFetch(getRouterBase() + endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ target, mode, ...(extra || {}) }),
        });
        const out = await res.json();
        if (out && out.alreadyUpToDate) {
            showToast(out.message || `${target.toUpperCase()} patches are already up to date`, 'ok');
            void fetchStatusOnly();
            renderModalBody();
            return out;
        }
        if (out && out.status) {
            lastTargetStatuses[target] = out.status;
            if (lastTurboState?.updaters?.[target]) lastTurboState.updaters[target].status = out.status;
            if (target === getViewTarget()) {
                if (!lastInfo) lastInfo = { target };
                lastInfo.status = out.status;
            }
            updateButtonVisual();
            syncFastPoll();
            showToast(out.status.message || `Started ${mode} for ${target.toUpperCase()}`, 'info');
            renderModalBody();
        } else if (out && out.ok) {
            lastTargetStatuses[target] = { updating: true, stage: 'starting', progress: 5, message: `Starting ${mode} for ${target.toUpperCase()}...` };
            showToast(`Started ${mode} update for ${target.toUpperCase()}`, 'ok');
            void fetchStatusOnly();
            syncFastPoll();
        } else if (out && out.error) {
            showToast(out.error, 'err');
        }
        return out;
    } catch (err) {
        showToast(err?.message || 'Update request failed', 'err');
        return { ok: false, error: err && err.message ? err.message : 'Request failed' };
    }
}

function confirmTwiceBtn(key, label, confirmLabel, className, onConfirmed) {
    const armed = Boolean(confirmActionMap[key] && Date.now() < confirmActionMap[key]);
    const btn = domEl('button', {
        className: armed ? 'tb-btn warn' : className,
        type: 'button',
        text: armed ? confirmLabel : label,
    });
    btn.addEventListener('click', async () => {
        if (!confirmActionMap[key] || Date.now() >= confirmActionMap[key]) {
            confirmActionMap[key] = Date.now() + 4500;
            showToast(`Click "${confirmLabel}" within 4s to confirm.`, 'info', 4000);
            renderModalBody();
            setTimeout(() => {
                if (confirmActionMap[key] && Date.now() >= confirmActionMap[key]) {
                    delete confirmActionMap[key];
                    renderModalBody();
                }
            }, 4600);
            return;
        }
        delete confirmActionMap[key];
        await onConfirmed();
    });
    return btn;
}

function fmtTokCompact(n) {
    const v = Number(n || 0);
    if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    return String(Math.round(v));
}

function closeTurboAndOpenUsage(range = 'today') {
    stopCodexOAuthPoll();
    if (errAutoTimer) { clearInterval(errAutoTimer); errAutoTimer = null; errAutoEnabled = false; }
    if (modalEscapeHandler) { window.removeEventListener('keydown', modalEscapeHandler); modalEscapeHandler = null; }
    document.getElementById('suite-turbo-modal-backdrop')?.remove();
    const feat = window.__antigravitySuiteFeatures;
    if (typeof feat?.openUsageDashboardModal === 'function') {
        feat.openUsageDashboardModal('all', 'overview', '', range || 'today');
    } else {
        showToast('Telemetry & Usage Dashboard patch is not active yet — apply Telemetry patch', 'warn');
    }
}

function renderControlCenterTab(info, turboState, nodes) {
    const appU = turboState?.updaters?.app || {};
    const ideU = turboState?.updaters?.ide || {};
    const appPatches = (turboState?.patches?.app || []).filter((p) => p.supportedOnCurrentOS !== false);
    const idePatches = (turboState?.patches?.ide || []).filter((p) => p.supportedOnCurrentOS !== false);
    const appTotalCnt = appPatches.length;
    const ideTotalCnt = idePatches.length;
    const appPatchedCnt = appPatches.filter((p) => p.installed).length;
    const idePatchedCnt = idePatches.filter((p) => p.installed).length;
    const appInstalled = turboState?.app?.installed !== false;
    const ideInstalled = Boolean(turboState?.ide?.installed);
    const appOutdatedCnt = appInstalled ? appPatches.filter((p) => p.installed && p.outdated).length : 0;
    const ideOutdatedCnt = ideInstalled ? idePatches.filter((p) => p.installed && p.outdated).length : 0;
    const appMissingCnt = appInstalled ? appPatches.filter((p) => !p.installed).length : 0;
    const ideMissingCnt = ideInstalled ? idePatches.filter((p) => !p.installed).length : 0;
    const totalOutdatedCnt = appOutdatedCnt + ideOutdatedCnt;
    const totalMissingCnt = appMissingCnt + ideMissingCnt;
    const anyUnpatchedCC = (appInstalled && appPatchedCnt === 0) || (ideInstalled && idePatchedCnt === 0);
    const isWin = String(turboState?.turbo?.os || '').toLowerCase() === 'windows';

    const updAllLabel = anyUnpatchedCC
        ? 'Apply All Patches'
        : (totalOutdatedCnt > 0 ? `Update Patches (${totalOutdatedCnt})` : (totalMissingCnt > 0 ? `Apply Missing (${totalMissingCnt})` : 'Check Patch Updates'));
    const updAllAccent = anyUnpatchedCC || totalOutdatedCnt > 0 || totalMissingCnt > 0;
    const updAllPatchesBtn = domEl('button', {
        className: updAllAccent ? 'tb-btn' : 'tb-btn sec',
        type: 'button',
        text: updAllLabel,
    });
    updAllPatchesBtn.addEventListener('click', async () => {
        updAllPatchesBtn.disabled = true;
        if (turboState?.app?.installed) await triggerApply('patches', { target: 'app', force: false });
        if (turboState?.ide?.installed) await triggerApply('patches', { target: 'ide', force: false });
        updAllPatchesBtn.disabled = false;
    });
    const checkAllBtn = domEl('button', { className: updAllAccent ? 'tb-btn sec' : 'tb-btn', type: 'button', text: '↻ Check All Updates' });
    checkAllBtn.addEventListener('click', async () => {
        checkAllBtn.disabled = true;
        await fetchCheck(true);
        checkAllBtn.disabled = false;
        showToast('Checked App, IDE, Patches & Quotas', 'ok');
    });
    const guiBtn = isRemoteServerBrowser ? null : domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Open Turbo Manager' });
    if (guiBtn) {
        guiBtn.addEventListener('click', async () => {
            const r = await postTurbo('open-gui', {});
            showToast(r.ok ? 'Launched Turbo Desktop Control Center' : (r.error || 'Could not launch GUI'), r.ok ? 'ok' : 'err');
        });
    }
    const scBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Create Shortcuts' });
    scBtn.addEventListener('click', async () => {
        const r = await postTurbo('shortcut', {});
        showToast(r.ok ? 'Updated Desktop & Menu shortcuts with Turbo lightning icon' : (r.error || 'Shortcut failed'), r.ok ? 'ok' : 'err');
    });
    const shareTrigger = resolveShareOpener();
    const shareBtn = shareTrigger ? domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Share & Server Mode' }) : null;
    if (shareBtn) shareBtn.addEventListener('click', () => { shareTrigger(); });
    const starLink = makeGithubLinkEl('★ Star on GitHub');

    nodes.push(domEl('div', { className: 'tb-card' }, [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
            domEl('div', {}, [
                domEl('div', { text: 'System & Updates Overview', style: 'font-weight:700;font-size:13.5px;' }),
                domEl('div', { text: `Active Account: ${getTurboAccountNameByEmail(lastAccState?.active_default) || '-'} • Proxy: ${String(turboState?.proxyConfig?.mode || 'auto').toUpperCase()}`, style: 'font-size:11.5px;color:var(--tb-muted);margin-top:2px;' }),
            ]),
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [updAllPatchesBtn, checkAllBtn, scBtn, guiBtn, shareBtn, starLink]),
        ]),
        domEl('div', { className: 'tb-kpi-grid' }, [
            domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;gap:3px;' }, [
                domEl('div', { text: 'Antigravity App', style: 'font-size:11.5px;color:var(--tb-muted);font-weight:500;' }),
                domEl('div', { text: turboState?.app?.installed === false ? 'Not Installed' : `v${appU.currentVersion || turboState?.app?.version || '?'}`, style: 'font-weight:700;font-size:14px;' }),
                domEl('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' }, [
                    domEl('span', {
                        className: 'tb-badge',
                        text: appU.updateAvailable
                            ? `Update -> v${appU.latestVersion}`
                            : (appU.patchUpdateAvailable
                                ? `Patches ${appPatchedCnt}/${appPatches.length || 8} • Outdated`
                                : (appPatchedCnt === 0
                                    ? `Patches 0/${appPatches.length || 8} • Unpatched`
                                    : (appPatchedCnt < appPatches.length
                                        ? `Patches ${appPatchedCnt}/${appPatches.length} • Incomplete`
                                        : `Patches ${appPatchedCnt}/${appPatches.length || 8} • OK`))),
                        style: (appU.updateAvailable || appU.patchUpdateAvailable)
                            ? 'color:var(--tb-accent);'
                            : (appPatchedCnt < (appPatches.length || 8) ? 'color:var(--tb-amber);' : 'color:var(--tb-green);'),
                    }),
                    appU.updateAvailable ? (() => {
                        const appUpdBusy = Boolean(getTargetStatus('app')?.updating);
                        const btn = domEl('button', {
                            className: 'tb-btn',
                            type: 'button',
                            disabled: appUpdBusy,
                            style: 'padding:3px 10px;font-size:12px;',
                            text: appUpdBusy ? `Updating (${Math.max(5, Number(getTargetStatus('app')?.progress || 10))}%)` : 'Update',
                        });
                        btn.addEventListener('click', (e) => { e.stopPropagation(); void triggerApply('full', { target: 'app', force: false }); });
                        return btn;
                    })() : null,
                ]),
            ]),
            domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;gap:3px;' }, [
                domEl('div', { text: 'Antigravity IDE', style: 'font-size:11.5px;color:var(--tb-muted);font-weight:500;' }),
                domEl('div', { text: turboState?.ide?.installed === false ? 'Not Installed' : `v${ideU.currentVersion || turboState?.ide?.version || '?'}`, style: 'font-weight:700;font-size:14px;' }),
                domEl('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' }, [
                    domEl('span', {
                        className: 'tb-badge',
                        text: ideU.updateAvailable
                            ? `Update -> v${ideU.latestVersion}`
                            : (ideU.patchUpdateAvailable
                                ? `Patches ${idePatchedCnt}/${idePatches.length || 7} • Outdated`
                                : (idePatchedCnt === 0
                                    ? `Patches 0/${idePatches.length || 7} • Unpatched`
                                    : (idePatchedCnt < idePatches.length
                                        ? `Patches ${idePatchedCnt}/${idePatches.length} • Incomplete`
                                        : `Patches ${idePatchedCnt}/${idePatches.length || 7} • OK`))),
                        style: (ideU.updateAvailable || ideU.patchUpdateAvailable)
                            ? 'color:var(--tb-accent);'
                            : (idePatchedCnt < (idePatches.length || 7) ? 'color:var(--tb-amber);' : 'color:var(--tb-green);'),
                    }),
                    ideU.updateAvailable ? (() => {
                        const ideUpdBusy = Boolean(getTargetStatus('ide')?.updating);
                        const btn = domEl('button', {
                            className: 'tb-btn',
                            type: 'button',
                            disabled: ideUpdBusy,
                            style: 'padding:3px 10px;font-size:12px;',
                            text: ideUpdBusy ? `Updating (${Math.max(5, Number(getTargetStatus('ide')?.progress || 10))}%)` : 'Update',
                        });
                        btn.addEventListener('click', (e) => { e.stopPropagation(); void triggerApply('full', { target: 'ide', force: false }); });
                        return btn;
                    })() : null,
                ]),
            ]),
            domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;gap:3px;' }, [
                domEl('div', { text: 'Turbo Engine', style: 'font-size:11.5px;color:var(--tb-muted);font-weight:500;' }),
                domEl('div', { text: `v${turboState?.turbo?.version || '?'}`, style: 'font-weight:700;font-size:14px;' }),
                domEl('span', {
                    className: 'tb-badge',
                    text: turboState?.turbo?.updateAvailable
                        ? `Update -> v${turboState.turbo.latestVersion}`
                        : `Router ${lastAccState?.router_online ? 'Online' : 'Standby'}`,
                    style: turboState?.turbo?.updateAvailable ? 'color:var(--tb-accent);' : 'color:var(--tb-green);',
                }),
            ]),
        ]),
    ]));

    // Turbo & Server Engine card (exclusively in Turbo Control Center)
    const turboMeta = turboState?.turbo || {};
    const suSt = getSelfUpdateStatus();
    const suBusy = Boolean(suSt?.updating || serverReconnectState?.active);
    const svcInfo = turboMeta.service || {};
    const svcModeLabel = (svcInfo.supported && svcInfo.active)
        ? 'systemd Service (Active)'
        : (svcInfo.supported && svcInfo.installed ? 'systemd Installed (Direct Run)' : (isServerSession ? 'Direct Server Daemon' : 'Local Sidecar Daemon'));
    const curTurboVer = turboMeta.version || turboState?.version || '?';
    const latTurboVer = turboMeta.latestVersion || curTurboVer;
    const turboHasUpd = Boolean(turboMeta.updateAvailable);

    const suCheckBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Check', disabled: suBusy });
    suCheckBtn.addEventListener('click', async () => {
        suCheckBtn.disabled = true;
        await checkTurboSelfUpdateNow(true);
        suCheckBtn.disabled = false;
    });
    const suUpdateBtn = turboHasUpd
        ? domEl('button', {
            className: 'tb-btn',
            type: 'button',
            disabled: suBusy,
            text: suSt?.updating ? `Updating (${Math.max(4, Number(suSt.progress || 5))}%)` : `Update & Restart -> v${latTurboVer}`,
        })
        : confirmTwiceBtn(
            'turbo_self_update_force',
            suSt?.updating ? `Updating (${Math.max(4, Number(suSt.progress || 5))}%)` : 'Rebuild / Re-Sync Engine',
            'Confirm Update & Restart',
            'tb-btn sec',
            () => triggerTurboSelfUpdate({ force: true, restart: true, patchInstalled: true }),
        );
    if (turboHasUpd) {
        suUpdateBtn.addEventListener('click', () => void triggerTurboSelfUpdate({ force: false, restart: true, patchInstalled: true }));
    } else if (suBusy) {
        suUpdateBtn.disabled = true;
    }
    const restartSrvBtn = confirmTwiceBtn(
        'turbo_daemon_restart',
        'Restart Server',
        'Confirm Server Restart',
        'tb-btn sec',
        () => triggerDaemonRestart(),
    );
    if (suBusy) restartSrvBtn.disabled = true;

    nodes.push(domEl('div', { className: 'tb-card', attrs: { 'data-tb-section': 'turbo-server-engine' } }, [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;' }, [
            domEl('div', { style: 'min-width:0;flex:1 1 220px;max-width:100%;' }, [
                domEl('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                    domEl('span', { text: 'Turbo & Server Engine', style: 'font-weight:700;font-size:13.5px;' }),
                    domEl('span', { className: 'tb-badge', text: `v${curTurboVer}` }),
                    domEl('span', {
                        className: turboHasUpd ? 'tb-badge sel' : 'tb-badge',
                        text: turboHasUpd ? `Update -> v${latTurboVer}` : 'Up to date',
                        style: turboHasUpd ? '' : 'color:var(--tb-green);',
                    }),
                    domEl('span', { className: 'tb-badge', text: svcModeLabel }),
                ]),
                domEl('div', {
                    text: `OS: ${turboMeta.os || '-'}${turboMeta.arch ? '/' + turboMeta.arch : ''} • Latest: v${latTurboVer}${turboMeta.repoVersion ? ' • Repo: v' + turboMeta.repoVersion : ''} — Updates server binaries, syncs patches & reconnects automatically.`,
                    style: 'font-size:11.5px;color:var(--tb-muted);margin-top:2px;overflow-wrap:anywhere;',
                }),
            ]),
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [suCheckBtn, suUpdateBtn, restartSrvBtn]),
        ]),
    ]));
    if (serverReconnectState) {
        nodes.push(renderServerReconnectCard(serverReconnectState));
    } else if (suSt?.updating) {
        nodes.push(renderProgressBannerCard('turbo', suSt));
    }
    for (const tk of ['app', 'ide']) {
        const tst = getTargetStatus(tk);
        if (tst?.updating) nodes.push(renderProgressBannerCard(tk, tst));
        else if (isTargetRestartRequired(tk)) nodes.push(renderRestartBannerCard(tk, tst));
    }

    // 2nd Card: Today's Usage & Tokens (clean M3 3-KPI strip + Open Full Usage flow)
    const tdU = turboState?.todayUsage || null;
    const tdTot = tdU?.allAccountsTotals || tdU?.totals || {};
    const tdTok = Number(tdTot.totalTokens || ((tdTot.inputTokens || 0) + (tdTot.cacheReadTokens || 0) + (tdTot.outputTokens || 0)));
    const tdAccs = (Array.isArray(tdU?.accounts) ? tdU.accounts : []).filter((a) => Number(a.totalTokens || 0) > 0 || Number(a.turns || 0) > 0);
    const tdMods = Array.isArray(tdU?.allModels) && tdU.allModels.length ? tdU.allModels : (Array.isArray(tdU?.models) ? tdU.models : []);
    const openTodayBtn = domEl('button', { className: 'tb-btn', type: 'button', text: 'Open Full Usage' });
    openTodayBtn.addEventListener('click', () => closeTurboAndOpenUsage('today'));
    const refTodayBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Refresh' });
    refTodayBtn.addEventListener('click', async () => {
        refTodayBtn.disabled = true;
        await fetchCheck(true);
        refTodayBtn.disabled = false;
    });
    const tdPromptTot = Number(tdTot.inputTokens || 0) + Number(tdTot.cacheReadTokens || 0);
    const tdHitPct = tdPromptTot > 0 ? Math.round((Number(tdTot.cacheReadTokens || 0) / tdPromptTot) * 1000) / 10 : 0;
    const tdTopModel = tdMods[0]?.model || '-';
    const tdTopModelTok = tdMods[0] ? `${fmtTokCompact(tdMods[0].totalTokens)} tok` : 'No turns yet';
    const tdBadges = [
        ...tdAccs.slice(0, 4).map((a) => domEl('span', { className: 'tb-badge', text: `${getTurboAccountShortName(a.email)}: ${fmtTokCompact(a.totalTokens)}` })),
        ...tdMods.slice(0, 3).map((m) => domEl('span', { className: 'tb-badge', text: `${m.model}: ${fmtTokCompact(m.totalTokens)}` })),
    ];
    nodes.push(domEl('div', { className: 'tb-card' }, [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;' }, [
            domEl('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' }, [
                domEl('span', { text: "Today's Usage & Tokens", style: 'font-weight:700;font-size:13.5px;' }),
                domEl('span', { className: 'tb-badge sel', text: `${tdTot.turns || 0} turns • ${tdTot.sessions || 0} chats` }),
            ]),
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [refTodayBtn, openTodayBtn]),
        ]),
        domEl('div', { className: 'tb-kpi-grid', style: 'margin-top:6px;' }, [
            domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;justify-content:space-between;gap:3px;text-align:left;' }, [
                domEl('div', { text: 'Total Tokens', style: 'font-size:11.5px;color:var(--tb-muted);font-weight:500;' }),
                domEl('div', { text: tdTok > 0 ? fmtTokCompact(tdTok) : '0', style: 'font-weight:700;font-size:14px;color:var(--tb-accent);line-height:1.2;' }),
                domEl('div', { text: `In ${fmtTokCompact(tdTot.inputTokens || 0)} • Out ${fmtTokCompact(tdTot.outputTokens || 0)}`, style: 'font-size:11.5px;font-weight:600;color:var(--tb-muted);line-height:1.3;' }),
            ]),
            domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;justify-content:space-between;gap:3px;text-align:left;' }, [
                domEl('div', { text: 'Cache & Est. Cost', style: 'font-size:11.5px;color:var(--tb-muted);font-weight:500;' }),
                domEl('div', { text: `$${Number(tdTot.costUsd || 0).toFixed(4)}`, style: 'font-weight:700;font-size:14px;color:var(--tb-green);line-height:1.2;' }),
                domEl('div', { text: `Cache ${fmtTokCompact(tdTot.cacheReadTokens || 0)} (${tdHitPct}% hit)`, style: 'font-size:11.5px;font-weight:600;color:var(--tb-green);line-height:1.3;' }),
            ]),
            domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;justify-content:space-between;gap:3px;text-align:left;' }, [
                domEl('div', { text: `Top Model (${tdAccs.length} acct${tdAccs.length === 1 ? '' : 's'})`, style: 'font-size:11.5px;color:var(--tb-muted);font-weight:500;' }),
                domEl('div', { text: tdTopModel, style: 'font-weight:700;font-size:13.5px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.2;' }),
                domEl('div', { text: tdTopModelTok, style: 'font-size:11.5px;font-weight:600;color:var(--tb-accent);line-height:1.3;' }),
            ]),
        ]),
        tdBadges.length ? domEl('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;' }, tdBadges) : null,
    ]));

    const shareTotal = Number(lastShareSummary?.total || 0);
    const srvOn = Boolean(lastShareSummary?.serverEnabled);
    const shareMeta = shareTrigger
        ? (srvOn || shareTotal > 0
            ? `Active Shares: ${shareTotal} (${lastShareSummary?.limited || 0} Limited, ${lastShareSummary?.full || 0} Full) • Server Mode: ${srvOn ? 'ON' : 'OFF'}`
            : 'Share active chat over LAN browser link or host behind Nginx Server Mode.')
        : 'Standalone LAN Chat Share patch is inactive or disabled.';
    let shareCardBtn = null;
    if (shareTrigger) {
        shareCardBtn = domEl('button', { className: (srvOn || shareTotal > 0) ? 'tb-btn' : 'tb-btn sec', type: 'button', text: 'Share Active Chat' });
        shareCardBtn.addEventListener('click', () => { shareTrigger(); });
    } else {
        shareCardBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Install Share Patch' });
        shareCardBtn.addEventListener('click', async () => {
            shareCardBtn.disabled = true;
            const r = await postTurbo('patch-single', { target: getViewTarget(), patchId: 'share', action: 'patch' });
            shareCardBtn.disabled = false;
            if (r?.ok && r.patches && lastTurboState) lastTurboState.patches = r.patches;
            showToast(r?.ok ? 'Applied LAN Chat Share patch (restart to mount button)' : (r?.error || 'Install Share Patch failed'), r?.ok ? 'ok' : 'err');
            await fetchCheck(true);
        });
    }
    nodes.push(domEl('div', { className: 'tb-card' }, [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;' }, [
            domEl('div', { style: 'min-width:0;flex:1 1 220px;max-width:100%;' }, [
                domEl('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' }, [
                    domEl('span', { text: 'LAN Chat Share & Server Mode', style: 'font-weight:700;font-size:13.5px;' }),
                    srvOn ? domEl('span', { className: 'tb-badge sel', text: 'Server Mode ON' }) : null,
                    shareTotal > 0 ? domEl('span', { className: 'tb-badge sel', text: `${shareTotal} Active` }) : null,
                ]),
                domEl('div', { text: shareMeta, style: 'font-size:11.5px;color:var(--tb-muted);margin-top:2px;' }),
            ]),
            shareCardBtn,
        ]),
    ]));

    // Clear App & IDE Instance Cards matching Desktop GUI (update App/IDE directly + update/configure patches!)
    const curTgt = getViewTarget();
    const renderInstCard = (title, kind, dirPath, verStr, installedFlag) => {
        const isInst = installedFlag !== false && Boolean(verStr || dirPath);
        const selected = curTgt === kind;
        const tgtUpd = kind === 'ide' ? ideU : appU;
        const tgtSt = getTargetStatus(kind);
        const isUpdating = Boolean(tgtSt?.updating);
        const outCnt = kind === 'ide' ? ideOutdatedCnt : appOutdatedCnt;
        const patCnt = kind === 'ide' ? idePatchedCnt : appPatchedCnt;
        const totCnt = kind === 'ide' ? ideTotalCnt : appTotalCnt;
        const missCnt = kind === 'ide' ? ideMissingCnt : appMissingCnt;
        const needAction = patCnt === 0 || outCnt > 0 || missCnt > 0;
        const btnTxt = patCnt === 0
            ? 'Apply Patches'
            : (outCnt > 0 ? `Update Patches (${outCnt})` : (missCnt > 0 ? `Apply Missing (${missCnt})` : 'Re-Check Patches'));
        const updEngineTxt = isUpdating
            ? `Updating ${kind.toUpperCase()} (${Math.max(5, Math.min(100, Number(tgtSt.progress || 10)))}%)`
            : (isInst
                ? (tgtUpd.updateAvailable ? `Update ${kind.toUpperCase()} -> v${tgtUpd.latestVersion}` : `Update ${kind.toUpperCase()}`)
                : `Install ${kind.toUpperCase()}`);
        const updEngineBtn = domEl('button', {
            className: (!isInst || tgtUpd.updateAvailable) ? 'tb-btn' : 'tb-btn sec',
            type: 'button',
            text: updEngineTxt,
            disabled: isUpdating,
        });
        updEngineBtn.addEventListener('click', (e) => { e.stopPropagation(); void triggerApply('full', { target: kind, force: false }); });
        const actionBtn = isInst
            ? domEl('button', { className: needAction ? 'tb-btn' : 'tb-btn sec', type: 'button', text: btnTxt, disabled: isUpdating })
            : null;
        if (actionBtn) actionBtn.addEventListener('click', (e) => { e.stopPropagation(); void triggerApply('patches', { target: kind, force: false }); });
        const pBtn = isInst
            ? domEl('button', { className: selected && !needAction ? 'tb-btn' : 'tb-btn sec', type: 'button', text: 'Configure Patches' })
            : null;
        if (pBtn) pBtn.addEventListener('click', (e) => { e.stopPropagation(); viewTarget = kind; activeTab = 'patches'; renderModalBody(); });
        const instStatusPill = !isInst
            ? domEl('span', { className: 'tb-badge', text: 'Not Installed', style: 'color:var(--tb-red);' })
            : (patCnt === 0
                ? domEl('span', { className: 'tb-badge', text: 'Unpatched', style: 'color:var(--tb-red);' })
                : (outCnt > 0
                    ? domEl('span', { className: 'tb-badge', text: `${outCnt} Outdated`, style: 'color:var(--tb-amber);' })
                    : (missCnt > 0
                        ? domEl('span', { className: 'tb-badge', text: `Partial ${patCnt}/${totCnt}`, style: 'color:var(--tb-amber);' })
                        : domEl('span', { className: selected ? 'tb-badge sel' : 'tb-badge', text: selected ? `✓ Patched ${patCnt}/${totCnt}` : `Patched ${patCnt}/${totCnt}`, style: selected ? '' : 'color:var(--tb-green);' }))));
        const latestLabel = tgtUpd.latestVersion ? ` • Latest v${tgtUpd.latestVersion}` : '';
        const cardEl = domEl('div', { className: `tb-radio-card${selected ? ' selected' : ''}` }, [
            domEl('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;flex-wrap:wrap;' }, [
                domEl('div', { style: 'min-width:0;flex:1 1 220px;max-width:100%;' }, [
                    domEl('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                        domEl('span', { className: 'tb-badge', text: kind.toUpperCase() }),
                        domEl('span', { text: `${title}  •  ${isInst ? `v${verStr || '?'}` : 'Not Installed'}${latestLabel}`, style: 'font-weight:600;font-size:13px;' }),
                        instStatusPill,
                    ]),
                    domEl('div', { text: isInst ? dirPath : `Not installed on this machine — click Install ${kind.toUpperCase()} to set up`, style: 'font-size:11.5px;color:var(--tb-muted);overflow-wrap:anywhere;margin-top:3px;' }),
                ]),
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;flex-shrink:0;' }, [pBtn, actionBtn, updEngineBtn]),
            ]),
        ]);
        cardEl.addEventListener('click', () => { viewTarget = kind; renderModalBody(); void fetchCheck(false); });
        return cardEl;
    };
    nodes.push(domEl('div', { className: 'tb-card' }, [
        domEl('div', { text: 'Installed Apps & Profiles', style: 'font-weight:700;font-size:13.5px;' }),
        domEl('div', { text: 'Click a card to select its scope for Patches, Updates & Troubleshooting.', style: 'font-size:11.5px;color:var(--tb-muted);' }),
        renderInstCard('Antigravity App (Primary)', 'app', turboState?.app?.dir, appU.currentVersion || turboState?.app?.version, turboState?.app?.installed),
        renderInstCard('Antigravity IDE (Primary)', 'ide', turboState?.ide?.dir, ideU.currentVersion || turboState?.ide?.version, turboState?.ide?.installed),
    ]));

    if (!isWin) {
        const nameIn = domEl('input', { className: 'tb-input', style: 'flex:1;min-width:130px;max-width:100%;', placeholder: 'Clone name (e.g. work)' });
        const typeSel = domEl('select', { className: 'tb-input', style: 'max-width:100%;' }, [
            domEl('option', { value: 'app', text: 'App Clone' }),
            domEl('option', { value: 'ide', text: 'IDE Clone' }),
        ]);
        const histSel = domEl('select', { className: 'tb-input', style: 'max-width:100%;flex:1;min-width:160px;' }, [
            domEl('option', { value: 'shared', text: 'Shared Chat History' }),
            domEl('option', { value: 'isolated', text: 'Isolated History & Session' }),
        ]);
        const addBtn = domEl('button', { className: 'tb-btn', type: 'button', text: 'Create Clone' });
        addBtn.addEventListener('click', async () => {
            const nm = nameIn.value.trim();
            if (!nm) { showToast('Enter a clone name first.', 'err'); return; }
            const r = await postTurbo('cli-action', { action: 'create-instance', args: { name: nm, type: typeSel.value, history: histSel.value } });
            cliOutputText = r.ok ? (r.output || 'Created instance') : (r.error || 'Failed');
            showToast(r.ok ? `Created clone "${nm}"` : cliOutputText, r.ok ? 'ok' : 'err');
            renderModalBody();
        });
        const listBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'List Clones & Isolation' });
        listBtn.addEventListener('click', async () => {
            const r = await postTurbo('cli-action', { action: 'list-instances' });
            cliOutputText = r.ok ? (r.output || 'None') : (r.error || 'Failed');
            renderModalBody();
        });
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { text: 'Linux Clones & Keyring Isolation (Linux only)', style: 'font-weight:700;' }),
            domEl('div', { text: 'Create separate launcher + profile folder (optionally sharing or isolating chat history).', style: 'font-size:13px;color:var(--tb-muted);' }),
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;' }, [nameIn, typeSel, histSel, addBtn, listBtn]),
            cliOutputText ? domEl('pre', { className: 'tb-pre', text: cliOutputText }) : null,
        ]));
    }
}

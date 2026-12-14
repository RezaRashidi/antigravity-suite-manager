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
    fmtResetCountdown,
    isDarkSurface,
    detectActiveCascadeId,
    navigateToConversation,
    triggerCompactChat,
    applyContextTargetSetting,
    setExpSnapshot,
    isExpFlagEnabled,
} = _C;

// Multi-Account Usage Dashboard Daily SVG Chart
function renderStackedDailySvg(dailySeries, mode) {
    const wrap = el('div', 'display:flex;flex-direction:column;gap:6px;');
    const rows = Array.isArray(dailySeries) ? dailySeries : [];
    if (!rows.length) {
        wrap.appendChild(el('div', 'font-size:11px;opacity:0.6;padding:12px;text-align:center;', 'No timeline usage data in selected range.'));
        return wrap;
    }
    const ns = 'http://www.w3.org/2000/svg';
    const W = 560, H = 114, padB = 18, padT = 8;
    const chartH = H - padB - padT;
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('width', '100%');
    svg.style.cssText = 'display:block;max-width:100%;height:auto;';

    const modelPalette = ['#3b82f6', '#22c55e', '#f59e0b', '#a855f7', '#ec4899', '#64748b'];
    let seriesKeys = [];
    let colorMap = {};
    if (mode === 'models') {
        const totalsByModel = {};
        for (const r of rows) {
            for (const [m, c] of Object.entries(r.models || {})) {
                totalsByModel[m] = (totalsByModel[m] || 0) + Number(c || 0);
            }
        }
        const topModels = Object.entries(totalsByModel).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([m]) => m);
        seriesKeys = [...topModels, 'Other'];
        seriesKeys.forEach((k, idx) => { colorMap[k] = modelPalette[idx % modelPalette.length]; });
    } else {
        seriesKeys = ['Cache Read', 'Uncached Input', 'Output'];
        colorMap = { 'Cache Read': '#22c55e', 'Uncached Input': '#3b82f6', Output: '#f59e0b' };
    }

    const dayTotals = rows.map((r) => {
        if (mode === 'models') return Math.max(0, Number(r.costUsd || 0));
        return Math.max(0, Number(r.cache || 0) + Number(r.inp || 0) + Number(r.out || 0));
    });
    const maxVal = Math.max(1e-9, ...dayTotals);
    const slotW = W / rows.length;
    const barW = Math.max(4, Math.min(26, slotW - 4));
    const detailBox = el('div', 'padding:8px 10px;border-radius:6px;background:rgba(128,128,128,0.08);border:1px solid var(--border,rgba(128,128,128,0.18));font-size:11px;line-height:1.45;', null, { id: 'suite-chart-detail-box' });
    let pinnedIdx = rows.length - 1;
    for (let i = dayTotals.length - 1; i >= 0; i--) {
        if (dayTotals[i] > 0) { pinnedIdx = i; break; }
    }
    const hiFrames = [];

    function renderBarDetail(idx, isPinned) {
        const r = rows[idx];
        if (!r) return;
        const totTok = Number(r.inp || 0) + Number(r.cache || 0) + Number(r.out || 0);
        if (totTok <= 0 && Number(r.turns || 0) <= 0) return;
        hiFrames.forEach((f, i) => {
            f.setAttribute('stroke', i === idx ? '#3b82f6' : 'transparent');
            f.setAttribute('fill', i === idx ? 'rgba(59,130,246,0.08)' : 'transparent');
        });
        const matrix = Array.isArray(r.modelAccountMatrix) ? r.modelAccountMatrix : [];
        const modEntries = Object.entries(r.modelsTokens || r.models || {}).sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0));
        const accEntries = Object.values(r.accounts || {}).sort((a, b) => Number(b.totalTokens || 0) - Number(a.totalTokens || 0));

        const head = el('div', 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-weight:600;margin-bottom:4px;', [
            el('span', '', `${r.day}${isPinned ? ' (Pinned — hover/click any bar)' : ' (Hovering)'}`),
            el('span', 'font-variant-numeric:tabular-nums;color:#3b82f6;', `${fmtTok(totTok)} tok · ${r.turns || 0} turns · ${fmtUsd(r.costUsd || 0)}`),
        ]);
        const splitLine = el('div', 'font-size:10.5px;opacity:0.85;font-variant-numeric:tabular-nums;margin-bottom:4px;',
            `Input: ${fmtTok(r.inp || 0)} · Cache Read: ${fmtTok(r.cache || 0)} · Output: ${fmtTok(r.out || 0)}`
        );
        const parts = [head, splitLine];
        if (matrix.length) {
            const mList = el('div', 'display:flex;flex-direction:column;gap:2px;margin-top:3px;');
            mList.appendChild(el('div', 'font-size:10px;font-weight:600;opacity:0.7;', 'Model × Account Usage:'));
            for (const pair of matrix) {
                mList.appendChild(el('div', 'display:flex;justify-content:space-between;gap:8px;font-size:10.5px;font-variant-numeric:tabular-nums;', [
                    el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', `${pair.model} · ${pair.account}`),
                    el('span', 'flex-shrink:0;opacity:0.9;', `${fmtTok(pair.totalTokens)} tok (In ${fmtTok(pair.inp)} · Out ${fmtTok(pair.out)} · Cache ${fmtTok(pair.cache)}) · ${fmtUsd(pair.costUsd)}`),
                ]));
            }
            parts.push(mList);
        } else {
            if (accEntries.length) {
                const accLine = el('div', 'font-size:10.5px;opacity:0.9;display:flex;flex-wrap:wrap;gap:8px;margin-bottom:2px;');
                accLine.appendChild(el('span', 'font-weight:600;opacity:0.75;', 'Accounts:'));
                for (const a of accEntries) {
                    accLine.appendChild(el('span', 'font-variant-numeric:tabular-nums;', `${a.email}: ${fmtTok(a.totalTokens)} (${fmtUsd(a.costUsd)})`));
                }
                parts.push(accLine);
            }
            if (modEntries.length) {
                const modLine = el('div', 'font-size:10.5px;opacity:0.9;display:flex;flex-wrap:wrap;gap:8px;');
                modLine.appendChild(el('span', 'font-weight:600;opacity:0.75;', 'Models:'));
                for (const [m, v] of modEntries) {
                    const txt = r.modelsTokens ? `${m}: ${fmtTok(v)}` : `${m}: ${fmtUsd(v)}`;
                    modLine.appendChild(el('span', 'font-variant-numeric:tabular-nums;', txt));
                }
                parts.push(modLine);
            }
        }
        detailBox.replaceChildren(...parts);
    }

    rows.forEach((r, idx) => {
        const total = dayTotals[idx];
        const x = idx * slotW + (slotW - barW) / 2;
        let yCursor = padT + chartH;

        const slotHighlight = document.createElementNS(ns, 'rect');
        slotHighlight.setAttribute('x', (idx * slotW + 1).toFixed(1));
        slotHighlight.setAttribute('y', String(padT - 2));
        slotHighlight.setAttribute('width', Math.max(4, slotW - 2).toFixed(1));
        slotHighlight.setAttribute('height', String(chartH + 4));
        slotHighlight.setAttribute('rx', '3');
        slotHighlight.setAttribute('fill', 'transparent');
        slotHighlight.setAttribute('stroke', 'transparent');
        slotHighlight.setAttribute('stroke-width', '1');
        svg.appendChild(slotHighlight);
        hiFrames.push(slotHighlight);

        let segments;
        if (mode === 'models') {
            const segMap = {};
            let other = 0;
            for (const [m, c] of Object.entries(r.models || {})) {
                if (seriesKeys.includes(m) && m !== 'Other') segMap[m] = Number(c || 0);
                else other += Number(c || 0);
            }
            if (other > 0) segMap.Other = other;
            segments = seriesKeys.map((k) => [k, segMap[k] || 0]);
        } else {
            segments = [
                ['Cache Read', Number(r.cache || 0)],
                ['Uncached Input', Number(r.inp || 0)],
                ['Output', Number(r.out || 0)],
            ];
        }

        for (const [label, val] of segments) {
            if (val <= 0) continue;
            const h = Math.max(1, (val / maxVal) * chartH);
            yCursor -= h;
            const rect = document.createElementNS(ns, 'rect');
            rect.setAttribute('x', x.toFixed(1));
            rect.setAttribute('y', yCursor.toFixed(1));
            rect.setAttribute('width', barW.toFixed(1));
            rect.setAttribute('height', h.toFixed(1));
            rect.setAttribute('rx', '1.5');
            rect.setAttribute('fill', colorMap[label]);
            const tip = document.createElementNS(ns, 'title');
            tip.textContent = mode === 'models'
                ? `${r.day} · ${label}: ${fmtUsd(val)} (total ${fmtUsd(total)})`
                : `${r.day} · ${label}: ${fmtTok(val)} (total ${fmtTok(total)})`;
            rect.appendChild(tip);
            svg.appendChild(rect);
        }

        const hasUsageInBar = total > 0 || Number(r.turns || 0) > 0;
        if (hasUsageInBar) {
            const hitRect = document.createElementNS(ns, 'rect');
            hitRect.setAttribute('x', (idx * slotW).toFixed(1));
            hitRect.setAttribute('y', String(padT - 2));
            hitRect.setAttribute('width', Math.max(4, slotW).toFixed(1));
            hitRect.setAttribute('height', String(chartH + padB));
            hitRect.setAttribute('fill', 'transparent');
            hitRect.style.cursor = 'pointer';
            hitRect.addEventListener('mouseenter', () => { renderBarDetail(idx, false); });
            hitRect.addEventListener('click', (ev) => {
                ev.stopPropagation();
                pinnedIdx = idx;
                renderBarDetail(idx, true);
            });
            svg.appendChild(hitRect);
        }

        if (rows.length <= 12 || idx === 0 || idx === rows.length - 1 || idx % Math.ceil(rows.length / 7) === 0) {
            const tx = document.createElementNS(ns, 'text');
            tx.setAttribute('x', (x + barW / 2).toFixed(1));
            tx.setAttribute('y', String(H - 3));
            tx.setAttribute('text-anchor', 'middle');
            tx.setAttribute('fill', 'currentColor');
            tx.setAttribute('opacity', '0.55');
            tx.setAttribute('font-size', '8.5');
            tx.textContent = r.label || (r.day ? r.day.slice(5) : '');
            svg.appendChild(tx);
        }
    });
    svg.addEventListener('mouseleave', () => { renderBarDetail(pinnedIdx, true); });

    wrap.appendChild(svg);
    const legend = el('div', 'display:flex;flex-wrap:wrap;gap:10px;font-size:10px;opacity:0.8;');
    for (const k of seriesKeys) {
        if (k === 'Other' && !rows.some((r) => Object.keys(r.models || {}).some((m) => !seriesKeys.slice(0, -1).includes(m)))) continue;
        legend.appendChild(el('span', 'display:inline-flex;align-items:center;gap:4px;', [
            el('span', `width:8px;height:8px;border-radius:2px;background:${colorMap[k]};display:inline-block;`),
            k,
        ]));
    }
    wrap.appendChild(legend);
    if (rows.length > 0 && dayTotals.some((v) => v > 0)) {
        renderBarDetail(pinnedIdx, true);
        wrap.appendChild(detailBox);
    } else if (rows.length > 0) {
        detailBox.textContent = 'No token activity in this time range.';
        wrap.appendChild(detailBox);
    }
    return wrap;
}

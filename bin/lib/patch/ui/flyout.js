// Antigravity Multi-Account UI: Flyout Template and Pure-DOM Renderer (Zero innerHTML / Trusted Types Safe)
(function initFlyoutModule() {
    if (window.__antigravityFlyoutInit) return;
    window.__antigravityFlyoutInit = true;

    function formatReset(b) {
        if (!b) return '';
        const desc = b.description || '';
        const m = desc.match(/refresh in ([^.]+)/i);
        if (m) {
            let s = m[1].trim();
            s = s.replace(/(\d+)\s*days?/gi, '$1d').replace(/(\d+)\s*hours?/gi, '$1h').replace(/(\d+)\s*minutes?/gi, '$1m').replace(/,\s*/g, ' ');
            return `Resets in ${s}`;
        }
        if (b.reset_time) {
            const ms = new Date(b.reset_time).getTime() - Date.now();
            if (ms > 0) {
                const h = Math.floor(ms / 3600000), min = Math.floor((ms % 3600000) / 60000);
                return h > 24 ? `Resets in ${Math.floor(h / 24)}d ${h % 24}h` : `Resets in ${h}h ${min}m`;
            }
        }
        return '';
    }

    function escHtml(s) {
        return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function sanitizeHttpsUrl(raw) {
        const fallback = 'https://accounts.google.com/ServiceLogin';
        if (!raw || typeof raw !== 'string') return fallback;
        try {
            const u = new URL(raw.trim());
            if (u.protocol === 'https:') return u.toString();
        } catch (_) {}
        return fallback;
    }

    function formatRateLimitNotice(acc) {
        const rl = acc && acc.rate_limit_error;
        if (!rl || typeof rl !== 'object') return null;
        const parts = [];
        if (rl.model) parts.push(`Model: ${rl.model}`);
        if (rl.resetTime) {
            const rst = formatReset({ reset_time: rl.resetTime });
            parts.push(rst || `Reset: ${rl.resetTime}`);
        }
        if (rl.at) {
            const msAgo = Date.now() - Date.parse(rl.at);
            if (Number.isFinite(msAgo) && msAgo >= 0) {
                const mins = Math.floor(msAgo / 60000);
                parts.push(mins < 1 ? 'just now' : `${mins}m ago`);
            }
        }
        const meta = parts.length ? ` (${parts.join(' • ')})` : '';
        const msg = String(rl.message || 'Upstream rate limit / quota exhausted (HTTP 429).');
        return {
            title: `HTTP 429 Rate Limited${meta}`,
            detail: `${msg} Switch VPN/TUN node if needed and click Refresh.`,
        };
    }

    function computeFlyoutModel(acc) {
        const rawEmail = String(acc.email || 'Account');
        const rawPlanName = String(acc.plan || (acc.userTier?.name) || (acc.tier === 'FREE' || acc.tier_type === 'Free' ? 'Free' : (acc.tier === 'PRO' ? 'Google AI Pro' : (acc.tier || 'Free'))));
        let badgeText = 'PRO';
        if (acc.tier === 'Verify Required' || acc.license_status === 'verify_required') badgeText = 'VERIFY';
        else if (acc.tier === 'TOS Disabled' || acc.license_status === 'tos_violation') badgeText = 'TOS DISABLED';
        else if (acc.tier === 'Auth Required' || acc.license_status === 'auth_failed') badgeText = 'LOGGED OUT';
        else if (acc.tier === 'No License' || acc.license_status === 'no_license') badgeText = 'NO LICENSE';
        else if (acc.license_status === 'google_blocked') badgeText = acc.error_badge || acc.tier || 'BLOCKED';
        else if (acc.tier === 'Resource Exhausted' || acc.license_status === 'exhausted') badgeText = 'EXHAUSTED';
        else if (acc.license_status === 'refresh_failed' || acc.license_status === 'network_error') badgeText = 'REFRESH ERR';
        else if (acc.tier_type === 'Paid Pro' || acc.tier === 'Paid Pro') badgeText = 'PAID PRO';
        else if (acc.tier_type === 'Free Pro' || acc.tier === 'Free Pro') badgeText = 'FREE PRO';
        else if (acc.tier_type === 'Free' || (acc.tier && (acc.tier.toLowerCase().includes('free') || acc.tier === 'UNKNOWN_TIER'))) badgeText = 'FREE';
        else if (rawPlanName.toLowerCase().includes('pro') || acc.tier === 'PRO' || acc.tier === 'TEAMS_TIER_PRO') badgeText = 'PRO';
        const modelCount = Number((acc.available_models && acc.available_models.length) || acc.model_count || 0) || 0;
        const errDetail = String(acc.license_message || acc.refresh_error || '');
        const safeUrl = sanitizeHttpsUrl(acc.action_url || acc.appeal_url || acc.verify_url || (acc.license_status === 'tos_violation' ? 'https://antigravity.google.com/appeal' : ''));
        const actionLabel = String(acc.action_label || (acc.license_status === 'tos_violation' ? 'Submit Appeal' : (acc.license_status === 'verify_required' ? 'Verify Account' : 'Open Link')));
        return { rawEmail, rawPlanName, badgeText, modelCount, errDetail, safeUrl, actionLabel };
    }

    function dedupeQuotas(quotas) {
        const seen = new Set();
        return (quotas || []).filter(q => {
            if (!q) return false;
            const k = `${q.family}:${q.window}`;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
        });
    }

    function clampPct(b) {
        const raw = typeof b?.percent === 'number' ? b.percent : Math.round((b?.fraction ?? 1) * 100);
        return Math.max(0, Math.min(100, Number.isFinite(raw) ? raw : 0));
    }

    function renderBucketHtml(b) {
        if (!b) return '';
        const pct = clampPct(b);
        const color = pct >= 50 ? '#10b981' : (pct >= 20 ? '#f59e0b' : '#ef4444');
        const rst = formatReset(b);
        return `
            <div class="agy-bucket-box">
                <div class="agy-bucket-meta"><span>${escHtml(b.label || 'Limit')}</span><span style="font-weight:600;color:${color}">${pct}%</span></div>
                <div class="agy-bucket-bar-track"><div class="agy-bucket-bar-fill" style="width:${pct}%;background:${color}"></div></div>
                ${rst ? `<div class="agy-bucket-reset">${escHtml(rst)}</div>` : ''}
            </div>
        `;
    }

    window.__antigravityBuildFlyout = function(acc) {
        if (!acc) return '<div style="padding:10px;font-size:12px;">No account selected</div>';
        const { rawEmail, rawPlanName, badgeText, modelCount, errDetail, safeUrl, actionLabel } = computeFlyoutModel(acc);
        const email = escHtml(rawEmail);
        const planName = escHtml(rawPlanName);
        const errEsc = escHtml(errDetail);
        const urlEsc = escHtml(safeUrl);
        const rlNotice = formatRateLimitNotice(acc);
        const rlAlertHtml = rlNotice
            ? `<div class="agy-usage-alert alert-warning" style="margin-bottom:6px;"><div style="font-weight:600;margin-bottom:2px;">${escHtml(rlNotice.title)}</div><div>${escHtml(rlNotice.detail)}</div></div>`
            : '';
        let body = '';

        if (acc.license_status === 'tos_violation' || acc.tier === 'TOS Disabled') {
            body = `<div class="agy-usage-alert alert-error"><div style="font-weight:600;margin-bottom:3px;">Service Disabled (TOS Violation)</div><div>${errEsc || 'This service has been disabled in this account for violation of Terms of Service. Submit an appeal to continue.'}</div><div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;"><a class="agy-flyout-verify-link" href="${urlEsc}" target="_blank" rel="noopener noreferrer" data-url="${urlEsc}" style="display:inline-block;background:#ef4444;color:#fff;text-decoration:none;padding:3px 8px;border-radius:4px;font-size:10px;font-weight:600;cursor:pointer;">Submit Appeal ↗</a><button type="button" class="agy-flyout-copy-url" data-url="${urlEsc}" style="background:rgba(255,255,255,0.08);color:var(--agy-dropdown-text);border:1px solid var(--agy-dropdown-border);padding:3px 8px;border-radius:4px;font-size:10px;cursor:pointer;">Copy Appeal Link</button></div></div>`;
        } else if (acc.license_status === 'verify_required' || acc.tier === 'Verify Required') {
            body = `<div class="agy-usage-alert alert-error"><div style="font-weight:600;margin-bottom:3px;">Verification Required</div><div>${errEsc || 'Google requires account verification (HTTP 403). Excluded from automatic routing until verified.'}</div><div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;"><a class="agy-flyout-verify-link" href="${urlEsc}" target="_blank" rel="noopener noreferrer" data-url="${urlEsc}" style="display:inline-block;background:#ef4444;color:#fff;text-decoration:none;padding:3px 8px;border-radius:4px;font-size:10px;font-weight:600;cursor:pointer;">Verify Account ↗</a><button type="button" class="agy-flyout-copy-url" data-url="${urlEsc}" style="background:rgba(255,255,255,0.08);color:var(--agy-dropdown-text);border:1px solid var(--agy-dropdown-border);padding:3px 8px;border-radius:4px;font-size:10px;cursor:pointer;">Copy Link</button></div></div>`;
        } else if (acc.license_status === 'google_blocked' || acc.tier === 'Google Blocked') {
            const titleTxt = escHtml(acc.reason_code ? `Google Error (${acc.reason_code})` : (acc.error_badge || 'Account Restricted'));
            const actBtns = urlEsc
                ? `<div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;"><a class="agy-flyout-verify-link" href="${urlEsc}" target="_blank" rel="noopener noreferrer" data-url="${urlEsc}" style="display:inline-block;background:#ef4444;color:#fff;text-decoration:none;padding:3px 8px;border-radius:4px;font-size:10px;font-weight:600;cursor:pointer;">${escHtml(actionLabel)} ↗</a><button type="button" class="agy-flyout-copy-url" data-url="${urlEsc}" style="background:rgba(255,255,255,0.08);color:var(--agy-dropdown-text);border:1px solid var(--agy-dropdown-border);padding:3px 8px;border-radius:4px;font-size:10px;cursor:pointer;">Copy Link</button></div>`
                : '';
            body = `<div class="agy-usage-alert alert-error"><div style="font-weight:600;margin-bottom:3px;">${titleTxt}</div><div>${errEsc || 'Upstream Google service error prevented access.'}</div>${actBtns}</div>`;
        } else if (acc.license_status === 'auth_failed' || acc.tier === 'Auth Required') {
            body = `<div class="agy-usage-alert alert-error"><div style="font-weight:600;margin-bottom:2px;">Logged Out / Session Expired</div><div>${errEsc || 'Token refresh failed or account was signed out. Click "+ Add Account" to sign in again.'}</div></div>`;
        } else if (acc.license_status === 'no_license' || acc.tier === 'No License') {
            body = `<div class="agy-usage-alert alert-warning"><div style="font-weight:600;margin-bottom:2px;">Subscription Required</div><div>${errEsc || 'This account does not have an active Gemini license.'}</div></div>`;
        } else if (acc.quotas && acc.quotas.length > 0) {
            const uq = dedupeQuotas(acc.quotas);
            const gemini = uq.filter(q => q.family === 'gemini');
            const argon = uq.filter(q => q.family === 'argon');
            const claude = uq.filter(q => q.family === 'claude');
            const other = uq.filter(q => q.family !== 'gemini' && q.family !== 'argon' && q.family !== 'claude');
            const claudeExhausted = claude.some(q => q.fraction === 0);
            let gh = '';
            if (acc.plan_notice) {
                const noticeLink = acc.plan_notice_url
                    ? `<div style="margin-top:4px;"><a href="${escHtml(sanitizeHttpsUrl(acc.plan_notice_url))}" target="_blank" rel="noopener noreferrer" style="color:#60a5fa;text-decoration:underline;font-size:10px;font-weight:600;">Learn more ↗</a></div>`
                    : '';
                gh += `<div class="agy-usage-alert alert-warning" style="margin-bottom:6px;"><div style="font-weight:600;margin-bottom:2px;">Google AI Plan Ineligible</div><div>${escHtml(acc.plan_notice)}</div>${noticeLink}</div>`;
            }
            if (acc.refresh_error) gh += `<div class="agy-usage-alert alert-warning" style="margin-bottom:6px;"><div style="font-weight:600;margin-bottom:1px;">Not Refreshed (Cached)</div><div>${escHtml(acc.refresh_error)}</div></div>`;
            if (rlAlertHtml) gh += rlAlertHtml;
            if (gemini.length) gh += `<div class="agy-usage-group"><div class="agy-group-title">Gemini Models</div>${gemini.map(renderBucketHtml).join('')}</div>`;
            if (argon.length) gh += `<div class="agy-usage-group" style="margin-top:6px;"><div class="agy-group-title">Gemini 4 Argon</div>${argon.map(renderBucketHtml).join('')}</div>`;
            if (claude.length) gh += `<div class="agy-usage-group" style="margin-top:6px;"><div class="agy-group-title">Claude and GPT models</div>${claude.map(renderBucketHtml).join('')}</div>`;
            if (claudeExhausted) gh += `<div style="font-size:11px;color:#f59e0b;background:rgba(245,158,11,0.12);padding:5px 8px;border-radius:5px;margin-top:6px;border:1px solid rgba(245,158,11,0.25);line-height:1.3;">Claude 5-hour limit reached. Switch prompt bar dropdown to Gemini models.</div>`;
            if (other.length) gh += `<div class="agy-usage-group" style="margin-top:6px;"><div class="agy-group-title">Other Models</div>${other.map(renderBucketHtml).join('')}</div>`;
            body = gh;
        } else if (acc.license_status === 'exhausted' || acc.tier === 'Resource Exhausted') {
            body = `${rlAlertHtml}<div class="agy-usage-alert alert-error"><div style="font-weight:600;margin-bottom:2px;">Resource Exhausted</div><div>${errEsc || '5-Hour or weekly quota limit reached.'}</div></div>`;
        } else if (acc.license_status === 'refresh_failed' || acc.license_status === 'network_error' || acc.license_status === 'forbidden_transient' || acc.refresh_error) {
            body = `${rlAlertHtml}<div class="agy-usage-alert alert-warning"><div style="font-weight:600;margin-bottom:2px;">Refresh Failed</div><div>${errEsc || 'Could not fetch live quota/models from Google. Check proxy/network and click Refresh.'}</div></div>`;
        } else if (rlAlertHtml) {
            body = `${rlAlertHtml}<div style="font-size:11px;color:var(--agy-dropdown-subtext);padding:4px 0;">Loading usage telemetry...</div>`;
        } else {
            body = `<div style="font-size:11px;color:var(--agy-dropdown-subtext);padding:8px 0;">Loading usage telemetry...</div>`;
        }

        const primBadge = acc.is_primary ? '<div style="font-size:11px;color:#eab308;font-weight:600;margin-top:2px;">★ Primary Account (Native Session)</div>' : '<div style="font-size:11px;opacity:0.6;margin-top:2px;">Secondary Account</div>';
        const bypassBadge = acc.is_bypassed ? '<div class="agy-bypass-badge" style="display:inline-block;font-size:10px;color:#10b981;background:rgba(16,185,129,0.15);border:1px solid rgba(16,185,129,0.3);padding:1px 6px;border-radius:3px;font-weight:600;margin-top:3px;">Region Bypass</div>' : '';
        const modelsSummary = modelCount ? `<div style="font-size:11px;color:var(--agy-dropdown-text);background:var(--agy-dropdown-hover);border:1px solid var(--agy-dropdown-border);padding:6px 10px;border-radius:6px;margin-bottom:8px;display:flex;align-items:center;justify-content:space-between;"><strong style="color:var(--agy-dropdown-text);font-weight:600;">Models:</strong><span style="font-weight:600;color:var(--agy-dropdown-text);">${modelCount}</span></div>` : '';
        const footer = `<div class="agy-usage-footer" style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">${!acc.is_primary ? `<button class="agy-flyout-primary-btn" data-email="${email}" style="background:#3b82f6;color:#fff;border:none;padding:3px 8px;border-radius:4px;font-size:10px;cursor:pointer;font-weight:600;">⭐ Make Primary</button>` : ''}<button class="agy-flyout-logout-btn" data-email="${email}">Log Out (${email})</button></div>`;
        const badgeStyle = badgeText === 'PAID PRO' ? 'background:rgba(168,85,247,0.2);color:#c084fc;border:1px solid rgba(168,85,247,0.4);' : (badgeText === 'FREE PRO' ? 'background:rgba(59,130,246,0.2);color:#60a5fa;border:1px solid rgba(59,130,246,0.4);' : (badgeText === 'FREE' ? 'background:rgba(16,185,129,0.16);color:#34d399;border:1px solid rgba(16,185,129,0.35);' : ''));

        const REFRESH_SVG_PATH = 'M480-160q-134 0-227-93t-93-227q0-134 93-227t227-93q69 0 132 28.5T720-690v-110h80v280H520v-80h168q-32-56-87.5-88T480-720q-100 0-170 70t-70 170q0 100 70 170t170 70q77 0 139-44t87-116h84q-28 106-114 173t-196 67Z';
        const COPY_SVG_PATH = 'M360-240q-33 0-56.5-23.5T280-320v-480q0-33 23.5-56.5T360-880h360q33 0 56.5 23.5T800-800v480q0 33-23.5 56.5T720-240H360Zm0-80h360v-480H360v480ZM200-80q-33 0-56.5-23.5T120-160v-560h80v560h440v80H200Zm160-240v-480 480Z';
        const refIconCls = acc._isUpdating ? 'agy-spin-icon' : 'agy-refresh-icon';
        const refreshBtn = `<button type="button" class="agy-flyout-refresh-btn${acc._isUpdating ? ' is-spinning' : ''}" data-email="${email}" title="${acc._isUpdating ? 'Refreshing status &amp; quota' : 'Refresh account quota'}" aria-label="Refresh account quota"><span class="${refIconCls}"><svg viewBox="0 -960 960 960" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="${REFRESH_SVG_PATH}"/></svg></span></button>`;
        const copyIconBtn = `<button type="button" class="agy-flyout-copy-email" data-email="${email}" title="Copy email" aria-label="Copy email"><svg viewBox="0 -960 960 960" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="${COPY_SVG_PATH}"/></svg></button>`;

        return `
            <div class="agy-usage-flyout-header">
                <div>
                    <div class="agy-usage-title">Usage limits</div>
                    <div class="agy-usage-email-sub"><span>${email}</span>${copyIconBtn}<span>•</span><span style="color:var(--agy-accent,#38bdf8);font-weight:600;">${planName}</span></div>
                    ${primBadge}
                    ${bypassBadge}
                </div>
                <div class="agy-flyout-header-right">${refreshBtn}<span class="agy-tier-badge" style="${badgeStyle}">${escHtml(badgeText)}</span></div>
            </div>
            ${modelsSummary}
            ${body}
            ${footer}
        `;
    };

    function buildFlyoutSvg(pathD, size) {
        if (typeof document.createElementNS !== 'function') return null;
        const sz = String(size || 13);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 -960 960 960');
        svg.setAttribute('width', sz);
        svg.setAttribute('height', sz);
        svg.setAttribute('fill', 'currentColor');
        svg.setAttribute('aria-hidden', 'true');
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        p.setAttribute('d', pathD);
        svg.appendChild(p);
        return svg;
    }

    function buildFlyoutRefreshSvg() {
        return buildFlyoutSvg('M480-160q-134 0-227-93t-93-227q0-134 93-227t227-93q69 0 132 28.5T720-690v-110h80v280H520v-80h168q-32-56-87.5-88T480-720q-100 0-170 70t-70 170q0 100 70 170t170 70q77 0 139-44t87-116h84q-28 106-114 173t-196 67Z', 13);
    }

    function buildFlyoutCopySvg() {
        return buildFlyoutSvg('M360-240q-33 0-56.5-23.5T280-320v-480q0-33 23.5-56.5T360-880h360q33 0 56.5 23.5T800-800v480q0 33-23.5 56.5T720-240H360Zm0-80h360v-480H360v480ZM200-80q-33 0-56.5-23.5T120-160v-560h80v560h440v80H200Zm160-240v-480 480Z', 12);
    }

    function domEl(tag, opts, children) {
        const node = document.createElement(tag);
        if (opts) {
            if (opts.className) node.className = opts.className;
            if (opts.style) node.style.cssText = opts.style;
            if (opts.text !== undefined) node.textContent = String(opts.text);
            if (opts.attrs) {
                for (const [k, v] of Object.entries(opts.attrs)) {
                    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
                }
            }
        }
        if (Array.isArray(children)) {
            for (const c of children) {
                if (c === null || c === undefined || c === false) continue;
                node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
            }
        }
        return node;
    }

    function buildBucketEl(b) {
        const pct = clampPct(b);
        const color = pct >= 50 ? '#10b981' : (pct >= 20 ? '#f59e0b' : '#ef4444');
        const rst = formatReset(b);
        return domEl('div', { className: 'agy-bucket-box' }, [
            domEl('div', { className: 'agy-bucket-meta' }, [
                domEl('span', { text: b.label || 'Limit' }),
                domEl('span', { style: `font-weight:600;color:${color}`, text: `${pct}%` }),
            ]),
            domEl('div', { className: 'agy-bucket-bar-track' }, [
                domEl('div', { className: 'agy-bucket-bar-fill', style: `width:${pct}%;background:${color}` }),
            ]),
            rst ? domEl('div', { className: 'agy-bucket-reset', text: rst }) : null,
        ]);
    }

    function buildAlertEl(kind, title, msg, extraNodes) {
        return domEl('div', { className: `agy-usage-alert ${kind}` }, [
            domEl('div', { style: 'font-weight:600;margin-bottom:2px;', text: title }),
            domEl('div', { text: msg }),
            ...(extraNodes || []),
        ]);
    }

    function buildGroupEl(title, items, marginTop) {
        return domEl('div', { className: 'agy-usage-group', style: marginTop ? 'margin-top:6px;' : '' }, [
            domEl('div', { className: 'agy-group-title', text: title }),
            ...items.map(buildBucketEl),
        ]);
    }

    function renderFlyoutDom(flyout, acc) {
        if (!acc) {
            flyout.replaceChildren(domEl('div', { style: 'padding:10px;font-size:12px;', text: 'No account selected' }));
            return;
        }
        const { rawEmail, rawPlanName, badgeText, modelCount, errDetail, safeUrl, actionLabel } = computeFlyoutModel(acc);
        const nodes = [];

        const badgeStyle = 'background:rgba(128,128,128,0.10);color:var(--agy-dropdown-subtext,#9ca3af);border:none;opacity:0.78;';

        nodes.push(domEl('div', { className: 'agy-usage-flyout-header' }, [
            domEl('div', null, [
                domEl('div', { className: 'agy-usage-title', text: 'Usage limits' }),
                domEl('div', { className: 'agy-usage-email-sub' }, [
                    domEl('span', { text: rawEmail }),
                    rawEmail ? domEl('button', {
                        type: 'button',
                        className: 'agy-flyout-copy-email',
                        attrs: { type: 'button', 'data-email': rawEmail, title: 'Copy email', 'aria-label': 'Copy email' },
                    }, [buildFlyoutCopySvg()]) : null,
                    '•',
                    domEl('span', { style: 'color:var(--agy-accent,#38bdf8);font-weight:600;', text: rawPlanName }),
                ]),
                acc.is_primary
                    ? domEl('div', { style: 'font-size:11px;color:#eab308;font-weight:600;margin-top:2px;', text: '★ Primary Account (Native Session)' })
                    : domEl('div', { style: 'font-size:11px;opacity:0.6;margin-top:2px;', text: 'Secondary Account' }),
                acc.is_bypassed
                    ? domEl('div', { className: 'agy-bypass-badge', style: 'display:inline-block;font-size:10px;color:var(--agy-dropdown-subtext,#9ca3af);background:rgba(128,128,128,0.10);border:none;opacity:0.78;padding:1px 6px;border-radius:4px;font-weight:500;margin-top:3px;', text: 'Region Bypass' })
                    : null,
            ]),
            domEl('div', { className: 'agy-flyout-header-right' }, [
                rawEmail ? domEl('button', {
                    className: `agy-flyout-refresh-btn${acc._isUpdating ? ' is-spinning' : ''}`,
                    attrs: {
                        type: 'button',
                        'data-email': rawEmail,
                        title: acc._isUpdating ? 'Refreshing status & quota' : 'Refresh account quota',
                        'aria-label': 'Refresh account quota',
                    },
                }, [domEl('span', { className: acc._isUpdating ? 'agy-spin-icon' : 'agy-refresh-icon' }, [buildFlyoutRefreshSvg()])]) : null,
                domEl('span', { className: 'agy-tier-badge', style: badgeStyle, text: badgeText }),
            ]),
        ]));

        if (modelCount) {
            nodes.push(domEl('div', { style: 'font-size:11px;color:var(--agy-dropdown-text);background:var(--agy-dropdown-hover);border:1px solid var(--agy-dropdown-border);padding:6px 10px;border-radius:6px;margin-bottom:8px;display:flex;align-items:center;justify-content:space-between;' }, [
                domEl('strong', { style: 'color:var(--agy-dropdown-text);font-weight:600;', text: 'Models:' }),
                domEl('span', { style: 'font-weight:600;color:var(--agy-dropdown-text);', text: String(modelCount) }),
            ]));
        }

        const rlNotice = formatRateLimitNotice(acc);
        const appendRlAlert = () => {
            if (!rlNotice) return;
            const rlEl = buildAlertEl('alert-warning', rlNotice.title, rlNotice.detail);
            rlEl.style.marginBottom = '6px';
            nodes.push(rlEl);
        };

        if (acc.license_status === 'tos_violation' || acc.tier === 'TOS Disabled') {
            nodes.push(buildAlertEl(
                'alert-error',
                'Service Disabled (TOS Violation)',
                errDetail || 'This service has been disabled in this account for violation of Terms of Service. Submit an appeal to continue.',
                [
                    domEl('div', { style: 'margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;' }, [
                        domEl('a', {
                            className: 'agy-flyout-verify-link',
                            style: 'display:inline-block;background:#ef4444;color:#fff;text-decoration:none;padding:3px 8px;border-radius:4px;font-size:10px;font-weight:600;cursor:pointer;',
                            text: 'Submit Appeal ↗',
                            attrs: { href: safeUrl, target: '_blank', rel: 'noopener noreferrer', 'data-url': safeUrl },
                        }),
                        domEl('button', {
                            className: 'agy-flyout-copy-url',
                            style: 'background:rgba(255,255,255,0.08);color:var(--agy-dropdown-text);border:1px solid var(--agy-dropdown-border);padding:3px 8px;border-radius:4px;font-size:10px;cursor:pointer;',
                            text: 'Copy Appeal Link',
                            attrs: { type: 'button', 'data-url': safeUrl },
                        }),
                    ]),
                ]
            ));
        } else if (acc.license_status === 'verify_required' || acc.tier === 'Verify Required') {
            nodes.push(buildAlertEl(
                'alert-error',
                'Verification Required',
                errDetail || 'Google requires account verification (HTTP 403). Excluded from automatic routing until verified.',
                [
                    domEl('div', { style: 'margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;' }, [
                        domEl('a', {
                            className: 'agy-flyout-verify-link',
                            style: 'display:inline-block;background:#ef4444;color:#fff;text-decoration:none;padding:3px 8px;border-radius:4px;font-size:10px;font-weight:600;cursor:pointer;',
                            text: 'Verify Account ↗',
                            attrs: { href: safeUrl, target: '_blank', rel: 'noopener noreferrer', 'data-url': safeUrl },
                        }),
                        domEl('button', {
                            className: 'agy-flyout-copy-url',
                            style: 'background:rgba(255,255,255,0.08);color:var(--agy-dropdown-text);border:1px solid var(--agy-dropdown-border);padding:3px 8px;border-radius:4px;font-size:10px;cursor:pointer;',
                            text: 'Copy Link',
                            attrs: { type: 'button', 'data-url': safeUrl },
                        }),
                    ]),
                ]
            ));
        } else if (acc.license_status === 'google_blocked' || acc.tier === 'Google Blocked') {
            const titleTxt = acc.reason_code ? `Google Error (${acc.reason_code})` : (acc.error_badge || 'Account Restricted');
            const extras = safeUrl ? [
                domEl('div', { style: 'margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;' }, [
                    domEl('a', {
                        className: 'agy-flyout-verify-link',
                        style: 'display:inline-block;background:#ef4444;color:#fff;text-decoration:none;padding:3px 8px;border-radius:4px;font-size:10px;font-weight:600;cursor:pointer;',
                        text: `${actionLabel} ↗`,
                        attrs: { href: safeUrl, target: '_blank', rel: 'noopener noreferrer', 'data-url': safeUrl },
                    }),
                    domEl('button', {
                        className: 'agy-flyout-copy-url',
                        style: 'background:rgba(255,255,255,0.08);color:var(--agy-dropdown-text);border:1px solid var(--agy-dropdown-border);padding:3px 8px;border-radius:4px;font-size:10px;cursor:pointer;',
                        text: 'Copy Link',
                        attrs: { type: 'button', 'data-url': safeUrl },
                    }),
                ]),
            ] : [];
            nodes.push(buildAlertEl('alert-error', titleTxt, errDetail || 'Upstream Google service error prevented access.', extras));
        } else if (acc.license_status === 'auth_failed' || acc.tier === 'Auth Required') {
            nodes.push(buildAlertEl('alert-error', 'Logged Out / Session Expired', errDetail || 'Token refresh failed or account was signed out. Click "+ Add Account" to sign in again.'));
        } else if (acc.license_status === 'no_license' || acc.tier === 'No License') {
            nodes.push(buildAlertEl('alert-warning', 'Subscription Required', errDetail || 'This account does not have an active Gemini license.'));
        } else if (acc.quotas && acc.quotas.length > 0) {
            if (acc.plan_notice) {
                const extra = acc.plan_notice_url ? [
                    domEl('div', { style: 'margin-top:4px;' }, [
                        domEl('a', {
                            style: 'color:#60a5fa;text-decoration:underline;font-size:10px;font-weight:600;',
                            text: 'Learn more ↗',
                            attrs: { href: sanitizeHttpsUrl(acc.plan_notice_url), target: '_blank', rel: 'noopener noreferrer' },
                        }),
                    ]),
                ] : [];
                const noteEl = buildAlertEl('alert-warning', 'Google AI Plan Ineligible', String(acc.plan_notice), extra);
                noteEl.style.marginBottom = '6px';
                nodes.push(noteEl);
            }
            const uq = dedupeQuotas(acc.quotas);
            const gemini = uq.filter(q => q.family === 'gemini');
            const argon = uq.filter(q => q.family === 'argon');
            const claude = uq.filter(q => q.family === 'claude');
            const other = uq.filter(q => q.family !== 'gemini' && q.family !== 'argon' && q.family !== 'claude');
            const claudeExhausted = claude.some(q => q.fraction === 0);
            if (acc.refresh_error) {
                const warn = buildAlertEl('alert-warning', 'Not Refreshed (Cached)', String(acc.refresh_error));
                warn.style.marginBottom = '6px';
                nodes.push(warn);
            }
            appendRlAlert();
            if (gemini.length) nodes.push(buildGroupEl('Gemini Models', gemini, false));
            if (argon.length) nodes.push(buildGroupEl('Gemini 4 Argon', argon, true));
            if (claude.length) nodes.push(buildGroupEl('Claude and GPT models', claude, true));
            if (claudeExhausted) {
                nodes.push(domEl('div', {
                    style: 'font-size:11px;color:#f59e0b;background:rgba(245,158,11,0.12);padding:5px 8px;border-radius:5px;margin-top:6px;border:1px solid rgba(245,158,11,0.25);line-height:1.3;',
                    text: 'Claude 5-hour limit reached. Switch prompt bar dropdown to Gemini models.',
                }));
            }
            if (other.length) nodes.push(buildGroupEl('Other Models', other, true));
        } else if (acc.license_status === 'exhausted' || acc.tier === 'Resource Exhausted') {
            appendRlAlert();
            nodes.push(buildAlertEl('alert-error', 'Resource Exhausted', errDetail || '5-Hour or weekly quota limit reached.'));
        } else if (acc.license_status === 'refresh_failed' || acc.license_status === 'network_error' || acc.license_status === 'forbidden_transient' || acc.refresh_error) {
            appendRlAlert();
            nodes.push(buildAlertEl('alert-warning', 'Refresh Failed', errDetail || 'Could not fetch live quota/models from Google. Check proxy/network and click Refresh.'));
        } else if (rlNotice) {
            appendRlAlert();
            nodes.push(domEl('div', { style: 'font-size:11px;color:var(--agy-dropdown-subtext);padding:4px 0;', text: 'Loading usage telemetry...' }));
        } else {
            nodes.push(domEl('div', { style: 'font-size:11px;color:var(--agy-dropdown-subtext);padding:8px 0;', text: 'Loading usage telemetry...' }));
        }

        nodes.push(domEl('div', { className: 'agy-usage-footer', style: 'display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;' }, [
            !acc.is_primary ? domEl('button', {
                className: 'agy-flyout-primary-btn',
                style: 'background:#3b82f6;color:#fff;border:none;padding:3px 8px;border-radius:4px;font-size:10px;cursor:pointer;font-weight:600;',
                text: '⭐ Make Primary',
                attrs: { type: 'button', 'data-email': rawEmail },
            }) : null,
            domEl('button', {
                className: 'agy-flyout-logout-btn',
                text: `Log Out (${rawEmail})`,
                attrs: { type: 'button', 'data-email': rawEmail },
            }),
        ]));

        flyout.replaceChildren(...nodes);
    }

    window.__antigravityShowFlyout = function(flyout, acc, dropdown, _triggerEl) {
        if (!flyout) return;
        renderFlyoutDom(flyout, acc);
        flyout.classList.add('visible');
        if (dropdown) {
            const ddRect = dropdown.getBoundingClientRect(), bOffset = Math.max(10, window.innerHeight - ddRect.bottom);
            flyout.style.bottom = bOffset + 'px'; flyout.style.top = 'auto';
            if (ddRect.right + 330 > window.innerWidth) { flyout.style.left = 'auto'; flyout.style.right = (window.innerWidth - ddRect.left + 6) + 'px'; }
            else { flyout.style.left = (ddRect.right + 6) + 'px'; flyout.style.right = 'auto'; }
        }
    };
})();

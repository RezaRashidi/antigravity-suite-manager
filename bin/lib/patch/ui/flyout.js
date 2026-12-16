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
        if (b.reset_in) {
            const ri = String(b.reset_in).trim();
            return /^resets\s+in/i.test(ri) ? ri : `Resets in ${ri}`;
        }
        return '';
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

    function extractEndpointHost(rawUrl) {
        const raw = String(rawUrl || '').trim();
        if (!raw) return 'Custom URL';
        try { return new URL(raw).host || raw; } catch (_) { return raw; }
    }

    function getCustomEndpointDetails(acc) {
        const fullUrl = String(acc?.base_url || acc?.api_url || '').trim() || '-';
        const host = extractEndpointHost(fullUrl);
        const fmt = String(acc?.api_format || 'openai').toUpperCase();
        const disc = Array.isArray(acc?.discovered_models) ? acc.discovered_models : [];
        const avail = Array.isArray(acc?.available_models) ? acc.available_models : [];
        const enabledIds = avail.length
            ? avail
            : disc.filter((m) => m && m.enabled !== false).map((m) => m.displayName || m.id).filter(Boolean);
        const totalCount = disc.length > 0 ? disc.length : (enabledIds.length || Number(acc?.model_count || 0));
        const enabledCount = disc.length > 0
            ? disc.filter((m) => m && m.enabled !== false).length
            : (avail.length || Number(acc?.model_count || 0));
        const keyLabel = acc?.key_suffix ? `••••${acc.key_suffix}` : 'No API Key';
        return { fullUrl, host, fmt, enabledIds, enabledCount, totalCount, keyLabel };
    }

    function computeFlyoutModel(acc) {
        const provider = String(acc?.provider || 'google_oauth');
        const rawEmail = String(acc.display_email || acc.email || 'Account');
        const actionEmail = String(acc.email || rawEmail);
        if (provider === 'codex_oauth' || provider === 'openai_api_key' || provider === 'gemini_api_key' || provider === 'custom_endpoint') {
            let pLabel = 'OpenAI API Key';
            if (provider === 'codex_oauth') {
                pLabel = acc.plan ? String(acc.plan) : 'ChatGPT Codex (OAuth)';
            } else if (provider === 'gemini_api_key') {
                pLabel = 'Gemini API Key';
            } else if (provider === 'custom_endpoint') {
                const det = getCustomEndpointDetails(acc);
                pLabel = `${det.fmt} (${det.host})`;
            }
            const badgeText = provider === 'codex_oauth' ? 'CODEX' : (provider === 'gemini_api_key' ? 'GEMINI KEY' : (provider === 'custom_endpoint' ? 'CUSTOM' : 'OPENAI KEY'));
            const keyHint = acc.key_suffix ? `••••${acc.key_suffix}` : '';
            const rawPlanName = [pLabel, keyHint].filter(Boolean).join(' • ');
            const modelCount = provider === 'custom_endpoint'
                ? (() => {
                    const det = getCustomEndpointDetails(acc);
                    return det.totalCount > 0 ? `${det.enabledCount} / ${det.totalCount} active` : '0 active';
                })()
                : (Number((acc.available_models && acc.available_models.length) || acc.model_count || 0) || 0);
            const rawErr = String(acc.license_message || acc.refresh_error || '');
            const errDetail = /no_token/i.test(rawErr) ? '' : rawErr;
            return { rawEmail, actionEmail, rawPlanName, badgeText, modelCount, errDetail, safeUrl: 'https://antigravity.google.com', actionLabel: 'Manage Provider' };
        }
        const rawPlanName = String(acc.plan || (acc.userTier?.name) || (acc.tier === 'FREE' || acc.tier_type === 'Free' ? 'Free' : (acc.tier === 'PRO' ? 'Google AI Pro' : (acc.tier || 'Free'))));
        const ls = String(acc.license_status || '').trim();
        let badgeText = 'PRO';
        if (ls === 'verify_required' || (!ls && acc.tier === 'Verify Required')) badgeText = 'VERIFY';
        else if (ls === 'tos_violation' || (!ls && acc.tier === 'TOS Disabled')) badgeText = 'TOS DISABLED';
        else if (ls === 'auth_failed' || (!ls && acc.tier === 'Auth Required')) badgeText = 'LOGGED OUT';
        else if (ls === 'no_license' || (!ls && acc.tier === 'No License')) badgeText = 'NO LICENSE';
        else if (ls === 'google_blocked') badgeText = acc.error_badge || acc.tier || 'BLOCKED';
        else if (ls === 'exhausted' || (!ls && acc.tier === 'Resource Exhausted')) badgeText = 'EXHAUSTED';
        else if (ls === 'refresh_failed' || ls === 'network_error') badgeText = 'REFRESH ERR';
        else if (acc.tier_type === 'Ultra' || acc.tier === 'Ultra') badgeText = 'ULTRA';
        else if (acc.tier_type === 'Ultra Lite' || acc.tier === 'Ultra Lite') badgeText = 'ULTRA LITE';
        else if (acc.tier_type === 'Paid Pro' || acc.tier === 'Paid Pro') badgeText = 'PAID PRO';
        else if (acc.tier_type === 'Plus' || acc.tier === 'Plus') badgeText = 'PLUS';
        else if (acc.tier_type === 'Free Pro' || acc.tier === 'Free Pro') badgeText = 'FREE PRO';
        else if (acc.tier_type === 'Free' || (acc.tier && (acc.tier.toLowerCase().includes('free') || acc.tier === 'UNKNOWN_TIER'))) badgeText = 'FREE';
        else if (rawPlanName.toLowerCase().includes('ultra')) badgeText = 'ULTRA';
        else if (rawPlanName.toLowerCase().includes('pro') || acc.tier === 'PRO' || acc.tier === 'TEAMS_TIER_PRO') badgeText = 'PRO';
        const modelCount = Number((acc.available_models && acc.available_models.length) || acc.model_count || 0) || 0;
        const errDetail = String(acc.license_message || acc.refresh_error || '');
        const safeUrl = sanitizeHttpsUrl(acc.action_url || acc.appeal_url || acc.verify_url || (acc.license_status === 'tos_violation' ? 'https://antigravity.google.com/appeal' : ''));
        const actionLabel = String(acc.action_label || (acc.license_status === 'tos_violation' ? 'Submit Appeal' : (acc.license_status === 'verify_required' ? 'Verify Account' : 'Open Link')));
        return { rawEmail, actionEmail, rawPlanName, badgeText, modelCount, errDetail, safeUrl, actionLabel };
    }

    function dedupeQuotas(quotas) {
        const seen = new Set();
        return (quotas || []).filter(q => {
            if (!q) return false;
            const k = `${q.family || q.group || ''}:${q.window || q.label || ''}`;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
        });
    }

    function clampPct(b) {
        const raw = typeof b?.percent === 'number' ? b.percent : Math.round((b?.fraction ?? 1) * 100);
        return Math.max(0, Math.min(100, Number.isFinite(raw) ? raw : 0));
    }

    function buildGeminiByokQuotaBucket(acc) {
        const rl = acc?.rate_limit_error && (!acc.rate_limit_error.expiresAtMs || acc.rate_limit_error.expiresAtMs > Date.now()) ? acc.rate_limit_error : null;
        const untilMs = acc?.unhealthy_until ? Date.parse(acc.unhealthy_until) : NaN;
        const inCooldown = Boolean(rl || (Number.isFinite(untilMs) && untilMs > Date.now()));
        const resetRaw = rl?.resetTime || (rl?.expiresAtMs ? new Date(rl.expiresAtMs).toISOString() : '') || (Number.isFinite(untilMs) ? new Date(untilMs).toISOString() : '');
        return {
            family: 'gemini',
            window: '5h',
            label: inCooldown ? 'API Key Cooldown (429)' : 'API Key Availability',
            percent: inCooldown ? 0 : 100,
            fraction: inCooldown ? 0 : 1,
            ...(resetRaw ? { reset_time: resetRaw } : {}),
        };
    }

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

    function formatQuotaLabel(b) {
        const w = String(b?.window || b?.label || '').trim();
        if (/week|7d/i.test(w)) return 'Weekly limit';
        if (/5h|five\s*hour/i.test(w)) return '5h limit';
        return w || 'Limit';
    }

    function buildQuotaRingSvg(pct) {
        const C = 81.68140899333463;
        const offset = C * (1 - Math.max(0, Math.min(100, pct)) / 100);
        const color = pct >= 50 ? 'var(--agy-green, #22c55e)' : (pct >= 20 ? 'var(--agy-amber, #eab308)' : 'var(--agy-red, #ef4444)');
        const wrap = domEl('div', { className: 'agy-mqp-ring' });
        if (typeof document.createElementNS !== 'function') return wrap;
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('viewBox', '0 0 32 32');
        svg.setAttribute('shape-rendering', 'geometricPrecision');
        const bg = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        bg.setAttribute('cx', '16');
        bg.setAttribute('cy', '16');
        bg.setAttribute('r', '13');
        bg.setAttribute('fill', 'transparent');
        bg.setAttribute('stroke', 'currentColor');
        bg.setAttribute('stroke-opacity', '0.35');
        bg.setAttribute('stroke-width', '3');
        const fg = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        fg.setAttribute('data-testid', 'quota-progress-circle');
        fg.setAttribute('cx', '16');
        fg.setAttribute('cy', '16');
        fg.setAttribute('r', '13');
        fg.setAttribute('fill', 'transparent');
        fg.setAttribute('stroke', color);
        fg.setAttribute('stroke-width', '4');
        fg.setAttribute('stroke-dasharray', String(C));
        fg.setAttribute('stroke-dashoffset', String(offset));
        fg.setAttribute('stroke-linecap', 'butt');
        svg.appendChild(bg);
        svg.appendChild(fg);
        wrap.appendChild(svg);
        return wrap;
    }

    function buildBucketEl(b) {
        const pct = clampPct(b);
        const rst = formatReset(b);
        return domEl('div', { className: 'agy-mqp-row' }, [
            domEl('span', { className: 'agy-mqp-label', text: formatQuotaLabel(b) }),
            domEl('span', { className: 'agy-mqp-right' }, [
                domEl('span', { text: `${pct}% left` }),
                buildQuotaRingSvg(pct),
            ]),
            rst ? domEl('span', { className: 'agy-mqp-reset', text: rst }) : null,
        ]);
    }

    function buildAlertEl(kind, title, msg, extraNodes) {
        return domEl('div', { className: `agy-usage-alert ${kind}` }, [
            domEl('div', { style: 'font-weight:600;margin-bottom:2px;', text: title }),
            domEl('div', { text: msg }),
            ...(extraNodes || []),
        ]);
    }

    function buildGroupEl(title, items) {
        return domEl('div', { className: 'agy-mqp-group', attrs: { role: 'group' } }, [
            domEl('div', { className: 'agy-mqp-group-title', attrs: { role: 'presentation' }, text: title }),
            ...items.map(buildBucketEl),
        ]);
    }

    function buildQuotaGroupsNode(quotas, opts = {}) {
        const uq = dedupeQuotas(quotas);
        if (!uq.length) return null;
        const codexBuckets = uq.filter(q => q.family === 'codex_5h' || q.family === 'codex_7d');
        const gemini = uq.filter(q => q.family === 'gemini');
        const argon = uq.filter(q => q.family === 'argon');
        const claude = uq.filter(q => q.family === 'claude');
        const imageGen = uq.filter(q => q.family === 'image');
        const other = uq.filter(q => q.family !== 'gemini' && q.family !== 'argon' && q.family !== 'claude' && q.family !== 'image' && q.family !== 'codex_5h' && q.family !== 'codex_7d');
        const grpNodes = [];
        if (codexBuckets.length) grpNodes.push(buildGroupEl('ChatGPT Codex Limits', codexBuckets));
        if (gemini.length) grpNodes.push(buildGroupEl('Gemini Models', gemini));
        if (argon.length && !gemini.length) grpNodes.push(buildGroupEl('Gemini 4 Argon', argon));
        if (claude.length) grpNodes.push(buildGroupEl('Claude and GPT models', claude));
        if (imageGen.length) grpNodes.push(buildGroupEl('Image Generation (Nano Banana)', imageGen));
        if (other.length) grpNodes.push(buildGroupEl('Other Models', other));
        return domEl('div', { className: 'agy-mqp-wrap', attrs: { 'data-testid': 'model-quota-panel' } }, [
            opts.showHeader === false ? null : domEl('div', { className: 'agy-mqp-hdr' }, [
                domEl('span', { text: 'Usage' }),
            ]),
            domEl('div', { className: 'agy-mqp-scroll custom-scrollbar' }, grpNodes),
        ]);
    }
    window.__antigravityBuildQuotaPanel = buildQuotaGroupsNode;

    function renderFlyoutDom(flyout, acc) {
        if (!acc) {
            flyout.replaceChildren(domEl('div', { style: 'padding:10px;font-size:12px;', text: 'No account selected' }));
            return;
        }
        const { rawEmail, actionEmail, rawPlanName, badgeText, modelCount, errDetail, safeUrl, actionLabel } = computeFlyoutModel(acc);
        const targetEmail = actionEmail || rawEmail;
        const nodes = [];

        const badgeStyle = 'background:rgba(128,128,128,0.10);color:var(--agy-dropdown-subtext,#9ca3af);border:none;opacity:0.78;';

        const provType = String(acc?.provider || 'google_oauth');
        const isCustomEpDom = provType === 'custom_endpoint';
        const isNonGoogleDom = provType !== 'google_oauth';
        const domTitle = isCustomEpDom ? 'Custom Endpoint' : (isNonGoogleDom ? 'Provider Details' : 'Usage limits');
        const domSubNote = acc.is_primary
            ? domEl('div', { style: 'font-size:11px;color:var(--agy-gold, #a16207);font-weight:600;margin-top:2px;', text: '★ Primary Account (Native Session)' })
            : domEl('div', {
                style: isNonGoogleDom ? 'font-size:11px;opacity:0.72;margin-top:2px;' : 'font-size:11px;opacity:0.6;margin-top:2px;',
                text: isCustomEpDom ? 'Isolated URL Account • Models load when active' : (isNonGoogleDom ? 'Direct Provider Account' : 'Secondary Account'),
            });

        nodes.push(domEl('div', { className: 'agy-usage-flyout-header' }, [
            domEl('div', null, [
                domEl('div', { className: 'agy-usage-title', text: domTitle }),
                domEl('div', { className: 'agy-usage-email-sub' }, [
                    domEl('span', { text: rawEmail }),
                    rawEmail ? domEl('button', {
                        type: 'button',
                        className: 'agy-flyout-copy-email',
                        attrs: { type: 'button', 'data-email': rawEmail, title: 'Copy email', 'aria-label': 'Copy email' },
                    }, [buildFlyoutCopySvg()]) : null,
                    '•',
                    domEl('span', { style: 'color:var(--agy-accent,#0284c7);font-weight:600;', text: rawPlanName }),
                ]),
                domSubNote,
                acc.is_bypassed
                    ? domEl('div', { className: 'agy-bypass-badge', style: 'display:inline-block;font-size:10px;color:var(--agy-dropdown-subtext,#9ca3af);background:rgba(128,128,128,0.10);border:none;opacity:0.78;padding:1px 6px;border-radius:4px;font-weight:500;margin-top:3px;', text: 'Region Bypass' })
                    : null,
            ]),
            domEl('div', { className: 'agy-flyout-header-right' }, [
                targetEmail ? domEl('button', {
                    className: `agy-flyout-refresh-btn${acc._isUpdating ? ' is-spinning' : ''}`,
                    attrs: {
                        type: 'button',
                        'data-email': targetEmail,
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

        if (provType === 'custom_endpoint') {
            appendRlAlert();
            const det = getCustomEndpointDetails(acc);
            const preview = det.enabledIds.slice(0, 5);
            const extraCnt = Math.max(0, det.enabledIds.length - preview.length);
            const chipsRow = preview.length
                ? domEl('div', { style: 'display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;' }, [
                    ...preview.map((m) => domEl('span', {
                        style: 'font-size:10px;padding:2px 6px;border-radius:4px;background:rgba(128,128,128,0.12);border:1px solid var(--agy-dropdown-border);font-family:ui-monospace,monospace;',
                        text: m,
                    })),
                    extraCnt ? domEl('span', { style: 'font-size:10px;padding:2px 6px;color:var(--agy-dropdown-subtext);', text: `+${extraCnt} more` }) : null,
                ])
                : domEl('div', { style: 'font-size:10.5px;color:var(--agy-amber, #b45309);margin-top:6px;', text: 'No active models selected — click Manage Models to enable.' });
            nodes.push(domEl('div', { className: 'agy-usage-group' }, [
                domEl('div', { className: 'agy-group-title', text: `Custom Endpoint (${det.fmt})` }),
                domEl('div', { className: 'agy-bucket-box' }, [
                    domEl('div', { className: 'agy-bucket-meta' }, [
                        domEl('span', { text: 'Connection' }),
                        domEl('span', { style: 'font-weight:600;color:var(--agy-green, #047857);', text: 'Ready' }),
                    ]),
                    domEl('div', { style: 'font-size:10.5px;color:var(--agy-dropdown-subtext);overflow-wrap:anywhere;margin-top:2px;', text: det.fullUrl }),
                    domEl('div', { style: 'font-size:10.5px;color:var(--agy-dropdown-subtext);margin-top:2px;', text: `Key: ${det.keyLabel}` }),
                    chipsRow,
                ]),
            ]));
            nodes.push(domEl('div', { className: 'agy-usage-footer', style: 'display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;' }, [
                domEl('button', {
                    className: 'agy-flyout-manage-custom-btn',
                    style: 'background:transparent;color:var(--agy-dropdown-text);border:1px solid var(--agy-dropdown-border);padding:4px 10px;border-radius:9999px;font-size:11px;cursor:pointer;font-weight:500;',
                    attrs: { type: 'button', 'data-email': targetEmail },
                    text: 'Manage Models',
                }),
                domEl('button', { className: 'agy-flyout-logout-btn', attrs: { type: 'button', 'data-email': targetEmail }, text: `Remove (${rawEmail})` }),
            ]));
            flyout.replaceChildren(...nodes);
            return;
        } else if (provType === 'gemini_api_key') {
            appendRlAlert();
            nodes.push(buildGroupEl('Gemini Developer API (BYOK)', [buildGeminiByokQuotaBucket(acc)], false));
            nodes.push(domEl('div', { style: 'font-size:11px;color:var(--agy-dropdown-subtext);padding:6px 0 8px;line-height:1.4;', text: 'Direct v1beta API Key with multi-key failover.' }));
            nodes.push(domEl('div', { className: 'agy-usage-footer', style: 'display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;' }, [
                domEl('button', { className: 'agy-flyout-logout-btn', attrs: { type: 'button', 'data-email': targetEmail }, text: `Log Out (${rawEmail})` }),
            ]));
            flyout.replaceChildren(...nodes);
            return;
        }
        if (provType === 'openai_api_key') {
            appendRlAlert();
            nodes.push(domEl('div', { style: 'font-size:11.5px;color:var(--agy-dropdown-subtext);padding:4px 0 8px;line-height:1.45;', text: 'Direct OpenAI Responses API Key active for this account.' }));
            nodes.push(domEl('div', { className: 'agy-usage-footer', style: 'display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;' }, [
                domEl('button', { className: 'agy-flyout-logout-btn', attrs: { type: 'button', 'data-email': targetEmail }, text: `Log Out (${rawEmail})` }),
            ]));
            flyout.replaceChildren(...nodes);
            return;
        }
        const codexHasErr = acc.license_status === 'auth_failed' || acc.license_status === 'refresh_failed' || acc.license_status === 'network_error' || Boolean(acc.refresh_error);
        if (provType === 'codex_oauth' && !(acc.quotas && acc.quotas.length > 0) && !codexHasErr) {
            appendRlAlert();
            const codexWaitMsg = acc._isUpdating
                ? 'Loading ChatGPT Codex usage windows...'
                : 'ChatGPT Codex OAuth Responses backend active. Hover or click Refresh to load usage windows.';
            nodes.push(domEl('div', { style: 'font-size:11.5px;color:var(--agy-dropdown-subtext);padding:4px 0 8px;line-height:1.45;', text: codexWaitMsg }));
            nodes.push(domEl('div', { className: 'agy-usage-footer', style: 'display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;' }, [
                domEl('button', { className: 'agy-flyout-logout-btn', attrs: { type: 'button', 'data-email': targetEmail }, text: `Log Out (${rawEmail})` }),
            ]));
            flyout.replaceChildren(...nodes);
            return;
        }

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
                            className: 'agy-flyout-verify-link',
                            style: 'color:var(--agy-blue, #1d4ed8);text-decoration:underline;font-size:10px;font-weight:600;',
                            text: 'Learn more ↗',
                            attrs: { href: sanitizeHttpsUrl(acc.plan_notice_url), target: '_blank', rel: 'noopener noreferrer', 'data-url': sanitizeHttpsUrl(acc.plan_notice_url) },
                        }),
                    ]),
                ] : [];
                const noteEl = buildAlertEl('alert-warning', 'Google AI Plan Ineligible', String(acc.plan_notice), extra);
                noteEl.style.marginBottom = '6px';
                nodes.push(noteEl);
            }
            const uq = dedupeQuotas(acc.quotas);
            const qPanel = buildQuotaGroupsNode(acc.quotas);
            const claudeExhausted = uq.some(q => q.family === 'claude' && q.fraction === 0);
            if (acc.refresh_error) {
                const warn = buildAlertEl('alert-warning', 'Not Refreshed (Cached)', String(acc.refresh_error));
                warn.style.marginBottom = '6px';
                nodes.push(warn);
            }
            appendRlAlert();
            if (qPanel) nodes.push(qPanel);
            if (claudeExhausted) {
                nodes.push(domEl('div', {
                    style: 'font-size:11px;color:var(--agy-amber, #b45309);background:rgba(245,158,11,0.12);padding:5px 8px;border-radius:6px;margin-top:4px;border:1px solid rgba(245,158,11,0.25);line-height:1.3;',
                    text: 'Claude 5-hour limit reached. Switch prompt bar dropdown to Gemini models.',
                }));
            }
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
            (!acc.is_primary && provType === 'google_oauth') ? domEl('button', {
                className: 'agy-flyout-primary-btn',
                style: 'background:transparent;color:var(--agy-dropdown-text);border:1px solid var(--agy-dropdown-border);padding:4px 10px;border-radius:9999px;font-size:11px;cursor:pointer;font-weight:500;',
                text: '★ Make Primary',
                attrs: { type: 'button', 'data-email': targetEmail },
            }) : null,
            domEl('button', {
                className: 'agy-flyout-logout-btn',
                style: 'border-radius:9999px;',
                text: `Log Out (${rawEmail})`,
                attrs: { type: 'button', 'data-email': targetEmail },
            }),
        ]));

        flyout.replaceChildren(...nodes);
    }

    window.__antigravityShowFlyout = function(flyout, acc, dropdown, _triggerEl) {
        if (!flyout) return;
        renderFlyoutDom(flyout, acc);
        flyout.classList.add('visible');
        if (flyout.style) {
            flyout.style.maxWidth = 'calc(100vw - 16px)';
            flyout.style.maxHeight = 'calc(100dvh - 20px)';
            flyout.style.overflowY = 'auto';
        }
        if (dropdown) {
            const ddRect = dropdown.getBoundingClientRect();
            const vv = window.visualViewport;
            const vw = Number(vv?.width || window.innerWidth) || 1024;
            const vh = Number(vv?.height || window.innerHeight) || 768;
            const flyW = Math.min(flyout.offsetWidth || 320, vw - 16);
            const flyH = Math.min(flyout.offsetHeight || 260, vh - 20);
            const rawBottom = Math.max(10, Math.round(vh - ddRect.bottom));
            const maxBottom = Math.max(10, vh - flyH - 8);
            const bOffset = Math.min(maxBottom, rawBottom);
            flyout.style.bottom = bOffset + 'px';
            flyout.style.top = 'auto';
            flyout.style.right = 'auto';
            const placeRight = ddRect.right + 6;
            if (placeRight + flyW <= vw - 8) {
                flyout.style.left = Math.max(8, placeRight) + 'px';
            } else {
                const placeLeft = ddRect.left - flyW - 6;
                flyout.style.left = Math.max(8, Math.min(vw - flyW - 8, placeLeft)) + 'px';
            }
        }
    };
})();

'use strict';
/**
 * Upstream Google API error classification, action URL extraction, and badge derivation.
 */

function extractVerifyUrl(bodyStr = '') {
    const body = String(bodyStr || '');
    try {
        const parsed = JSON.parse(body);
        const details = parsed?.error?.details || parsed?.details || [];
        for (const d of details) {
            const metaUrl = d?.metadata?.validation_url || d?.metadata?.verification_url || d?.metadata?.url;
            if (metaUrl && /^https?:\/\//i.test(metaUrl)) return metaUrl;
            if (Array.isArray(d?.links)) {
                for (const l of d.links) {
                    if (l?.url && /^https?:\/\//i.test(l.url)) return l.url;
                }
            }
        }
    } catch (_) {}
    const m = body.match(/https:\/\/(?:accounts\.google\.com|myaccount\.google\.com|g\.co|support\.google\.com)[^\s"'<>\\)]+/i);
    return m ? m[0] : '';
}

function extractAppealUrl(bodyStr = '') {
    const body = String(bodyStr || '');
    try {
        const parsed = JSON.parse(body);
        const details = parsed?.error?.details || parsed?.details || [];
        for (const d of details) {
            const metaUrl = d?.metadata?.appeal_url || d?.metadata?.url;
            if (metaUrl && /^https?:\/\//i.test(metaUrl)) return metaUrl;
            if (Array.isArray(d?.links)) {
                for (const l of d.links) {
                    if (l?.url && /appeal/i.test(l.url) && /^https?:\/\//i.test(l.url)) return l.url;
                }
            }
        }
    } catch (_) {}
    const m = body.match(/https:\/\/(?:antigravity\.google\.com\/appeal|support\.google\.com)[^\s"'<>\\)]*/i);
    return m ? m[0] : '';
}

function deriveShortErrorBadge(reason, reasonCode = '') {
    if (reason === 'verify_required') return 'VERIFY';
    if (reason === 'tos_violation') return 'TOS DISABLED';
    if (reason === 'no_license') return 'NO LIC';
    if (reason === 'auth_failed') return 'LOGGED OUT';
    const rc = String(reasonCode || '').trim().toUpperCase();
    if (!rc) return reason === 'google_blocked' ? 'BLOCKED' : 'ERR';
    if (rc.includes('TOS')) return 'TOS DISABLED';
    if (rc.includes('VALIDATION') || rc.includes('VERIFY')) return 'VERIFY';
    if (rc.includes('SUBSCRIPTION') || rc.includes('LICENSE')) return 'NO LIC';
    if (rc.includes('BILLING')) return 'BILLING';
    if (rc.includes('AGE')) return 'AGE VERIFY';
    if (rc.includes('REGION') || rc.includes('COUNTRY')) return 'REGION';
    if (rc.includes('DISABLED')) return 'DISABLED';
    const compact = rc.replace(/_(REQUIRED|VIOLATION|ERROR)$/g, '').replace(/_/g, ' ').trim();
    return compact.length > 14 ? compact.slice(0, 14) : compact;
}

function parseGoogleApiError(statusCode, bodyStr = '') {
    const body = String(bodyStr || '');
    let errMsg = '';
    let errStatus = '';
    let reasonCode = '';
    let actionUrl = '';
    let actionLabel = '';
    let verifyUrl = '';
    let appealUrl = '';

    try {
        const parsed = JSON.parse(body);
        const errObj = parsed?.error || parsed || {};
        if (typeof errObj.message === 'string' && errObj.message.trim()) errMsg = errObj.message.trim();
        if (typeof errObj.status === 'string' && errObj.status.trim()) errStatus = errObj.status.trim();
        const details = Array.isArray(errObj.details) ? errObj.details : (Array.isArray(parsed?.details) ? parsed.details : []);
        for (const d of details) {
            if (!d || typeof d !== 'object') continue;
            if (!reasonCode && typeof d.reason === 'string' && d.reason.trim()) reasonCode = d.reason.trim();
            const md = d.metadata;
            if (md && typeof md === 'object') {
                if (typeof md.appeal_url === 'string' && /^https?:\/\//i.test(md.appeal_url)) {
                    appealUrl = md.appeal_url;
                    if (!actionUrl) {
                        actionUrl = md.appeal_url;
                        actionLabel = md.appeal_url_link_text || 'Submit Appeal';
                    }
                }
                const vCand = md.validation_url || md.verification_url;
                if (typeof vCand === 'string' && /^https?:\/\//i.test(vCand)) {
                    verifyUrl = vCand;
                    if (!actionUrl) {
                        actionUrl = vCand;
                        actionLabel = md.validation_url_link_text || md.verification_url_link_text || 'Verify Account';
                    }
                }
                for (const [k, v] of Object.entries(md)) {
                    if (!actionUrl && typeof v === 'string' && /url$/i.test(k) && /^https?:\/\//i.test(v)) {
                        actionUrl = v;
                        const txtKey = `${k}_link_text`;
                        actionLabel = typeof md[txtKey] === 'string' && md[txtKey].trim() ? md[txtKey].trim() : 'Open Link';
                    }
                }
            }
            if (Array.isArray(d.links)) {
                for (const l of d.links) {
                    if (l?.url && /^https?:\/\//i.test(l.url)) {
                        if (!actionUrl) {
                            actionUrl = l.url;
                            actionLabel = (typeof l.description === 'string' && l.description.trim() && l.description.length <= 36) ? l.description.trim() : 'Open Link';
                        }
                        if (/appeal/i.test(l.url) && !appealUrl) appealUrl = l.url;
                    }
                }
            }
        }
    } catch (_) {}

    if (!actionUrl) {
        const m = body.match(/https:\/\/(?:antigravity\.google\.com|accounts\.google\.com|myaccount\.google\.com|console\.cloud\.google\.com|support\.google\.com|g\.co)[^\s"'<>\\)]+/i);
        if (m) actionUrl = m[0];
    }

    const rc = reasonCode || errStatus || '';
    if (/TOS_VIOLATION|violation of Terms of Service|service has been disabled in this account|appeal_url/i.test(body) || /TOS_VIOLATION/i.test(rc)) {
        const finalUrl = appealUrl || actionUrl || extractAppealUrl(body) || 'https://antigravity.google.com/appeal';
        return {
            reason: 'tos_violation',
            reasonCode: rc || 'TOS_VIOLATION',
            errorBadge: 'TOS DISABLED',
            message: errMsg || 'Service disabled for Terms of Service violation. Submit an appeal to continue.',
            actionUrl: finalUrl,
            actionLabel: actionLabel || 'Submit Appeal',
            appealUrl: finalUrl,
            verifyUrl: finalUrl,
            persist: true,
        };
    }
    if (/verify your account|VALIDATION_REQUIRED/i.test(body) || /VALIDATION_REQUIRED/i.test(rc)) {
        const finalUrl = verifyUrl || actionUrl || extractVerifyUrl(body) || 'https://accounts.google.com/ServiceLogin';
        return {
            reason: 'verify_required',
            reasonCode: rc || 'VALIDATION_REQUIRED',
            errorBadge: 'VERIFY',
            message: errMsg || 'Verify your account to continue.',
            actionUrl: finalUrl,
            actionLabel: actionLabel || 'Verify Account',
            verifyUrl: finalUrl,
            persist: true,
        };
    }
    if (/valid license|SUBSCRIPTION_REQUIRED|UNSUPPORTED_CLIENT/i.test(body) || /SUBSCRIPTION_REQUIRED/i.test(rc)) {
        return {
            reason: 'no_license',
            reasonCode: rc || 'SUBSCRIPTION_REQUIRED',
            errorBadge: 'NO LIC',
            message: errMsg || 'Subscription Required',
            actionUrl: actionUrl || '',
            actionLabel: actionLabel || '',
            persist: true,
        };
    }
    if (statusCode === 401 || /UNAUTHENTICATED|invalid_grant/i.test(body)) {
        return {
            reason: 'auth_failed',
            reasonCode: rc || 'UNAUTHENTICATED',
            errorBadge: 'LOGGED OUT',
            message: errMsg || 'Logged out or authentication expired/revoked',
            actionUrl: actionUrl || '',
            actionLabel: actionLabel || '',
            persist: true,
        };
    }
    if (statusCode === 404 && /Requested entity was not found|NOT_FOUND/i.test(body)) {
        return {
            reason: 'model_not_found',
            reasonCode: rc || 'NOT_FOUND',
            errorBadge: '',
            message: errMsg || 'Requested entity was not found (model or tier unavailable)',
            actionUrl: '',
            actionLabel: '',
            persist: false,
        };
    }
    if (statusCode === 403 || (statusCode === 400 && (reasonCode || errStatus === 'FAILED_PRECONDITION'))) {
        const hasStructuredBlock = Boolean(reasonCode || actionUrl || /PERMISSION_DENIED|FAILED_PRECONDITION|disabled|suspended|restricted|blocked|ineligible|appeal/i.test(errStatus + ' ' + errMsg));
        if (hasStructuredBlock) {
            return {
                reason: 'google_blocked',
                reasonCode: rc || `HTTP_${statusCode}`,
                errorBadge: deriveShortErrorBadge('google_blocked', rc),
                message: errMsg || `Upstream Google Error (${rc || 'HTTP ' + statusCode})`,
                actionUrl: actionUrl || '',
                actionLabel: actionLabel || (actionUrl ? 'Open Action Link' : ''),
                verifyUrl: verifyUrl || actionUrl || '',
                appealUrl: appealUrl || '',
                persist: true,
            };
        }
        return {
            reason: 'forbidden_transient',
            reasonCode: rc || 'HTTP_403',
            errorBadge: 'ERR 403',
            message: errMsg || 'Upstream HTTP 403 Forbidden (temporary cooldown)',
            actionUrl: '',
            actionLabel: '',
            persist: false,
        };
    }
    return {
        reason: 'unknown',
        reasonCode: rc || `HTTP_${statusCode}`,
        errorBadge: '',
        message: errMsg || `Upstream HTTP ${statusCode}`,
        actionUrl: actionUrl || '',
        actionLabel: actionLabel || '',
        persist: false,
    };
}

function classifyHttpError(statusCode, bodyStr = '') {
    return parseGoogleApiError(statusCode, bodyStr);
}

module.exports = {
    extractVerifyUrl,
    extractAppealUrl,
    deriveShortErrorBadge,
    parseGoogleApiError,
    classifyHttpError,
};

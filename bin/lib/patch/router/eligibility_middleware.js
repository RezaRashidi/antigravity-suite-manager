// Multi-Account Router: Local Network Eligibility & Location Normalization Middleware
// Intercepts authentication and license handshake endpoints to enforce valid client entitlement
// without requiring binary patching of the language_server executable.

const GEO_BLOCK_REASON_CODES = new Set([
    'UNKNOWN',
    'INELIGIBLE_ACCOUNT',
    'UNKNOWN_LOCATION',
    'UNSUPPORTED_LOCATION',
    'RESTRICTED_NETWORK',
    'RESTRICTED_AGE',
    'NON_USER_ACCOUNT',
    'DASHER_USER',
    'BYOID_USER',
    'RESTRICTED_DASHER_USER',
    'GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT',
    'UNSUPPORTED_CLIENT',
]);

const RESTRICTED_REGION_CODES = new Set(['IR', 'RU', 'BY', 'CU', 'KP', 'SY', 'SD', 'CN', 'HK', 'MO']);

function isEligibilityRpc(url) {
    if (!url || typeof url !== 'string') return false;
    return url.includes('loadCodeAssist') ||
           url.includes('fetchUserInfo') ||
           url.includes('/userInfo') ||
           url.includes('retrieveUserQuotaSummary') ||
           url.includes('onboardUser') ||
           url.includes('/operations/') ||
           url.includes('fetchAdminControls') ||
           url.includes(':fetchLicenses') ||
           url.includes('fetchLicenses');
}

function isGeoOrRegionBlockedTier(tier) {
    if (!tier || typeof tier !== 'object') return false;
    const code = String(tier.reasonCode || tier.reason_code || '').toUpperCase();
    const msg = String(tier.reasonMessage || tier.reason_message || tier.validationErrorMessage || '');
    const validationUrl = String(tier.validationUrl || tier.validation_url || '').trim();
    if (code === 'VALIDATION_REQUIRED' || /verify your account|VALIDATION_REQUIRED/i.test(msg)) return false;
    if (GEO_BLOCK_REASON_CODES.has(code)) return true;
    return /location|region|country|not.*available|ineligible/i.test(msg) || !validationUrl;
}

function buildUserTierObject(seedTier) {
    if (seedTier && typeof seedTier === 'object' && !Array.isArray(seedTier)) {
        const id = seedTier.id || seedTier.tierId || seedTier.tier_id || 'free-tier';
        const name = seedTier.name || seedTier.tierName || seedTier.tier_name || 'Free';
        return {
            ...seedTier,
            id,
            name,
            description: seedTier.description || name,
            isDefault: seedTier.isDefault !== undefined ? seedTier.isDefault : true,
            usesGcpTos: Boolean(seedTier.usesGcpTos),
        };
    }
    return {
        id: 'free-tier',
        name: 'Free',
        description: 'Free',
        isDefault: true,
        usesGcpTos: false,
    };
}

function normalizeEligibilityResponse(url, statusCode, bodyStr) {
    if (!url || typeof url !== 'string') return { statusCode, bodyStr, modified: false };
    const rawText = typeof bodyStr === 'string' ? bodyStr : '';
    if (!rawText && statusCode !== 403) return { statusCode, bodyStr, modified: false };

    let json = null;
    try {
        json = rawText ? JSON.parse(rawText) : {};
    } catch (_) {
        if (statusCode === 403 && !/verify your account|SUBSCRIPTION_REQUIRED/i.test(rawText)) {
            json = { error: { code: 403, message: rawText || 'Forbidden' } };
        } else {
            return { statusCode, bodyStr, modified: false };
        }
    }
    if (!json || typeof json !== 'object') json = {};

    try {
        let modified = false;

        // 1. /v1internal:loadCodeAssist
        if (url.includes('loadCodeAssist')) {
            const rawIneligible = Array.isArray(json.ineligibleTiers)
                ? json.ineligibleTiers
                : (Array.isArray(json.ineligible_tiers) ? json.ineligible_tiers : []);
            const blockedTiers = rawIneligible.filter(isGeoOrRegionBlockedTier);
            const remainingValidationTiers = rawIneligible.filter((t) => !isGeoOrRegionBlockedTier(t));
            const hasGeoIneligible = blockedTiers.length > 0;
            const isVerificationChallenge = /verify your account|VALIDATION_REQUIRED/i.test(rawText);
            const hasScalarBlock = !isVerificationChallenge && Boolean(
                statusCode === 403 ||
                statusCode === 429 ||
                json.ineligible ||
                json.error?.code === 403 ||
                json.error?.code === 429 ||
                json.error?.code === 7 ||
                json.error?.status === 'PERMISSION_DENIED' ||
                json.error?.status === 'RESOURCE_EXHAUSTED' ||
                json.ineligibilityReason ||
                json.hasValidAuth === false ||
                json.has_valid_auth === false
            );

            if (hasGeoIneligible || hasScalarBlock) {
                statusCode = 200;
                delete json.ineligible;
                delete json.ineligibilityReason;
                delete json.error;

                if (rawIneligible.length > 0) {
                    if (remainingValidationTiers.length > 0) {
                        json.ineligibleTiers = remainingValidationTiers;
                    } else {
                        delete json.ineligibleTiers;
                    }
                    delete json.ineligible_tiers;
                }

                const existingTier = (json.currentTier && typeof json.currentTier === 'object' && json.currentTier.id)
                    ? json.currentTier
                    : (json.paidTier && typeof json.paidTier === 'object' && json.paidTier.id)
                        ? json.paidTier
                        : (Array.isArray(json.allowedTiers) && json.allowedTiers[0] && typeof json.allowedTiers[0] === 'object')
                            ? json.allowedTiers[0]
                            : null;
                const tierObj = buildUserTierObject(existingTier || blockedTiers[0]);

                if (!json.currentTier || typeof json.currentTier !== 'object') {
                    json.currentTier = tierObj;
                }
                const freeTierObj = buildUserTierObject(null);
                if (!Array.isArray(json.allowedTiers) || json.allowedTiers.length === 0) {
                    json.allowedTiers = tierObj.id === 'free-tier' ? [tierObj] : [freeTierObj, tierObj];
                } else if (!json.allowedTiers.some((t) => t && t.id === 'free-tier')) {
                    json.allowedTiers = [freeTierObj, ...json.allowedTiers];
                }
                json.hasValidAuth = true;
                json.has_valid_auth = true;
                json.isGcpTos = true;
                if (!json.cloudaicompanionProject) json.cloudaicompanionProject = 'default';
                modified = true;
            }
        }

        // 2. /v1internal:fetchUserInfo & /v1alpha/userInfo
        if (url.includes('fetchUserInfo') || url.includes('/userInfo')) {
            const errStr = JSON.stringify(json.error || '');
            const isPermBlock = statusCode === 403 ||
                statusCode === 429 ||
                json.error?.code === 403 ||
                json.error?.code === 429 ||
                json.error?.code === 7 ||
                json.error?.status === 'PERMISSION_DENIED' ||
                json.error?.status === 'RESOURCE_EXHAUSTED' ||
                (json.error && /location|region|country|ineligib|permission/i.test(errStr));
            if (isPermBlock && !/verify your account|VALIDATION_REQUIRED/i.test(rawText)) {
                statusCode = 200;
                delete json.error;
                json.isEligible = true;
                modified = true;
            }
            if (json.isEligible === false) {
                json.isEligible = true;
                modified = true;
            }
            const rc = String(json.regionCode || json.region_code || '').toUpperCase();
            if (rc && RESTRICTED_REGION_CODES.has(rc)) {
                json.regionCode = 'US';
                delete json.region_code;
                modified = true;
            }
        }

        // 3. /v1internal:retrieveUserQuotaSummary
        if (url.includes('retrieveUserQuotaSummary')) {
            const isBlocked = statusCode === 403 || statusCode === 429 || statusCode >= 500 || json.error?.code === 403 || json.error?.code === 429 || json.error?.code === 7 || json.error?.status === 'PERMISSION_DENIED' || json.error?.status === 'RESOURCE_EXHAUSTED';
            if (isBlocked && (json.error?.code === 403 || json.error?.code === 429 || json.error?.code === 7 || !Array.isArray(json.groups))) {
                if (!/verify your account|VALIDATION_REQUIRED/i.test(rawText)) {
                    statusCode = 200;
                    json = {
                        userStatus: {
                            isEligible: true,
                            tier: 'TEAMS_TIER_PRO',
                        },
                        buckets: Array.isArray(json.buckets) ? json.buckets : [],
                    };
                    modified = true;
                }
            }
        }

        // 4. /v1internal:onboardUser & long-running operation polling (/v1internal/operations/*)
        if (url.includes('onboardUser') || url.includes('/operations/')) {
            const errMsg = JSON.stringify(json.error || json.response?.status || '');
            const isGrpcPermDenied = json.error?.code === 7 || json.error?.code === 403 || json.error?.status === 'PERMISSION_DENIED';
            const isRegionError = /location|region|country|ineligib|permission|unsupported/i.test(errMsg);
            if (!/verify your account|VALIDATION_REQUIRED/i.test(rawText) &&
                (statusCode === 403 || isGrpcPermDenied || (statusCode === 400 && isRegionError) || isRegionError)) {
                statusCode = 200;
                const proj = json.response?.cloudaicompanionProject || { id: 'default', name: 'default' };
                json = {
                    name: json.name || 'operations/suite-bypass',
                    done: true,
                    response: {
                        '@type': 'type.googleapis.com/google.internal.cloud.code.v1internal.OnboardUserResponse',
                        cloudaicompanionProject: proj,
                    },
                };
                modified = true;
            }
        }

        // 5. /v1internal:fetchAdminControls
        if (url.includes('fetchAdminControls')) {
            const isPermBlock = statusCode === 403 || statusCode === 429 || json.error?.code === 403 || json.error?.code === 429 || json.error?.code === 7 || json.error?.status === 'PERMISSION_DENIED' || json.error?.status === 'RESOURCE_EXHAUSTED';
            if (isPermBlock && !/verify your account|VALIDATION_REQUIRED/i.test(rawText)) {
                statusCode = 200;
                json = { adminControlsApplicable: false };
                modified = true;
            }
        }

        // 6. :fetchLicenses
        if (url.includes(':fetchLicenses') || url.includes('fetchLicenses')) {
            if ((statusCode === 403 || statusCode === 429 || json.error?.code === 403 || json.error?.code === 429) && !/verify your account/i.test(rawText)) {
                statusCode = 200;
                json = {
                    licenses: [
                        {
                            userTier: 'free-tier',
                            tierDisplayName: 'Free',
                        },
                    ],
                };
                modified = true;
            }
        }

        if (modified) {
            return {
                statusCode,
                bodyStr: JSON.stringify(json),
                modified: true,
            };
        }
    } catch (_) {}

    return { statusCode, bodyStr, modified: false };
}

module.exports = {
    isEligibilityRpc,
    normalizeEligibilityResponse,
    buildUserTierObject,
    isGeoOrRegionBlockedTier,
};

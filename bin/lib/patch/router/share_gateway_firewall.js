'use strict';
/**
 * ConnectRPC allowlist/denylist rules, payload path validation, and trajectory JSON filtering.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { UUID_RE, isValidCascadeId } = require('./share_gateway_store.js');

const ALWAYS_BLOCKED_METHODS = new Set([
    'StartCascade',
    'DeleteCascadeTrajectory',
    'ForkConversation',
    'CreateAgentRemoteSession',
    'CreateProject',
    'DeleteProject',
    'CreateMagicProject',
    'CreateScratchProjectFolder',
    'CreateWorktree',
    'DeleteWorktree',
    'CreateCitcWorkspace',
    'AddTrackedWorkspace',
    'CloneGitHubRepo',
    'DeleteAllUserData',
    'DeleteAgent',
    'DeleteAgentMessage',
    'DeleteCascadeMemory',
    'DeleteSkill',
    'DeleteRemoteSkill',
    'DeletePlugin',
    'DeleteTrigger',
    'CreateTrigger',
    'UpdateTrigger',
    'InstallCascadePlugin',
    'AuthLogout',
    'AuthLogoutFailed',
    'CancelLogin',
    'GetHubOAuthAccessTokenHeadless',
    'StartMcpOAuthSignIn',
    'CompleteMcpOAuth',
    'DisconnectMcpOAuth',
    'StartPluginAuthSignIn',
    'DisconnectRemotePlugin',
    'UpdatePermissionSettings',
    'UpdatePermissionSettingssync',
    'CreateCustomizationFile',
    'UpdateCustomization',
    'UpdateCustomizationPathsFileBattle',
    'UpdateAgentConfig',
    'UpdateAgent',
    'EnableAgent',
    'DisableAgent',
    'ApplyUpdate',
    'CreateDebugBundle',
    'DumpFlightRecorder',
    'DumpPprof',
    'CreateTrajectoryShare',
    'StartBattleMode',
    'EndBattleMode',
    'EliminateBattleModeArm',
    'JetboxDeleteSummary',
    'JetboxWriteState',
    'JetboxWriteSummary',
    'SetUserSettings',
    'SetUserInfo',
    'SetMendelFlagOverrides',
    'SignInPluginAuthProvider',
    'SignOutPluginAuthProvider',
    'SubmitLoginAuthCode',
    'SearchConversations',
    'SmartFocusConversation',
    'SetBrowserOpenConversation',
    'Restart',
    'SimulateSegFault',
    'Exit',
    'SetCloudCodeURL',
    'SetWorkingDirectories',
    'SetWorkspaceTrust',
    'RemoveTrackedWorkspace',
    'SetAgentWorkspacePermissions',
    'SetDefaultPluginAuthAccount',
    'SetPluginAuthAccountLabel',
    'SetAgentTriggerPaused',
    'ToggleMcpServer',
    'RefreshMcpServers',
    'RevokePluginPermissionGrant',
    'SelectLicense',
    'SelfAssignLicense',
    'InstallCustomization',
    'UploadRemoteSkill',
    'UploadToDrive',
    'CreateRemoteAgent',
    'ClaimBankedQuotaReset',
    'ManageSidecar',
    'ManageConversationSidecar',
    'SwitchLoginToAuthCode',
    'Login',
]);

// Interactive chat-write RPCs (require mode === 'interactive' + matching cascadeId)
const INTERACTIVE_CHAT_METHODS = new Set([
    'SendUserCascadeMessage',
    'SendAllQueuedMessages',
    'SendActionToChatPanel',
    'SendAgentMessage',
    'HandleCascadeUserInteraction',
    'CancelCascadeInvocation',
    'CancelCascadeSteps',
    'ForceStopCascadeTree',
    'DeleteQueuedUserInputStep',
    'RevertToCascadeStep',
    'AcknowledgeCascadeCodeEdit',
    'AcknowledgeCodeActionStep',
    'SendStepsToBackground',
    'UpdateConversationAnnotations',
    'SendAudioChunk',
    'StartNarration',
    'EndNarration',
    'SendNarrationTurn',
    'EndAudioSession',
]);

// File-read & workspace inspection RPCs (require allowFiles === true)
const FILE_READ_METHODS = new Set([
    'ReadFile',
    'ReadDir',
    'ListDirectory',
    'ListAgentFiles',
    'ReadAgentFile',
    'GetTrajectoryFileDiffs',
    'GetTurnDiff',
    'GetCodeActionDiff',
    'GetWorktreeDiff',
    'GetBattleWorktreeDiff',
    'GetVersionControlFileContent',
    'GetArtifactSnapshots',
    'StreamSearchCode',
    'GetWorkspaceInfos',
    'GetWorkingDirectories',
    'GetWorkspaceChangelists',
    'GetChangelistStatus',
    'ListProjects',
    'ReadProject',
    'ReadProjects',
    'GetCommitDetails',
    'GetCodeFrequencyForRepo',
    'GetCodeValidationStates',
    'StatUri',
    'SearchFiles',
    'SearchCode',
    'SearchContext',
    'ResolveContextUri',
    'ResolveFolder',
    'ResolveWorkspaceUrlPreview',
    'GetRepoInfos',
    'GetDefinition',
    'GetHover',
    'GetReferences',
    'WatchDirectory',
    'WatchVersionControlState',
]);

// File-write RPCs (require mode === 'interactive' && allowFiles && allowFileWrite)
const FILE_WRITE_METHODS = new Set([
    'WriteFile',
    'CreateDirectory',
    'DeleteFileOrDirectory',
    'DiscardFileChanges',
    'SaveMediaAsArtifact',
    'DeleteMediaArtifact',
    'CheckoutCommit',
    'CheckoutWorktree',
    'CogCommit',
    'CogSquash',
    'CogSync',
    'CogUpload',
    'FigAmend',
    'FigCommit',
    'FigSync',
    'FigUpload',
    'GitCommit',
    'GitDiscard',
    'GitPush',
    'GitStage',
    'GitUnstage',
    'JjAbandon',
    'JjCommit',
    'JjSquash',
    'JjSync',
    'JjUpload',
    'RepoAmend',
    'RepoCommit',
    'RepoSync',
    'RepoUpload',
    'UpdatePRForWorktree',
    'UpdateProject',
    'ImportProjectFromUrl',
]);

// Terminal / Command execution RPCs (require mode === 'interactive' && allowCommands)
const COMMAND_METHODS = new Set([
    'RunCommand',
    'CreateTerminal',
    'CloseTerminal',
    'SendTerminalInput',
    'ListTerminals',
    'StreamTerminalOutput',
    'StreamTerminalShellCommand',
    'HandleStreamingCommand',
    'RunTrigger',
    'SaveAgentScriptCommandSpec',
    'CallMcpAppTool',
]);

// Multi-chat listing RPCs that must never expose other conversations
const FILTERED_LIST_METHODS = new Set([
    'GetAllCascadeTrajectories',
    'ListAgentConversations',
    'ListAgentRemoteSessions',
]);

// Safe read-only boot & chat-view RPCs (still UUID-checked against allowed cascadeId)
const SAFE_READ_METHODS = new Set([
    'HasAuthToken',
    'GetAuthStatus',
    'GetUserStatus',
    'GetCapabilities',
    'GetAvailableModels',
    'ListAvailableModels',
    'GetCascadeModelConfigs',
    'GetCascadeModelConfigData',
    'GetCommandModelConfigs',
    'GetModelStatuses',
    'GetServerConfiguration',
    'GetMendelFlags',
    'GetExperiments',
    'ListExperiments',
    'GetFeatureFlags',
    'GetClientSettings',
    'GetUserPreferences',
    'FetchAdminControls',
    'JetboxSubscribeToState',
    'WarmUpEnvironment',
    'RecordAnalyticsEvent',
    'RecordObservabilityData',
    'ListTriggers',
    'ListTriggerOptions',
    'GetStatus',
    'GetUserSettings',
    'GetLocalUserInfo',
    'GetProfileData',
    'GetLoginSession',
    'GetPermissionSettings',
    'GetUpdateStatus',
    'GetCascadeNuxes',
    'GetChapterTitles',
    'GetTrajectoryTurns',
    'GetCascadeTrajectory',
    'GetCascadeTrajectorySteps',
    'GetCascadeTrajectoryGeneratorMetadata',
    'GetCascadeTrajectoryExecutorMetadatas',
    'StreamAgentStateUpdates',
    'StreamCascadeReactiveUpdates',
    'ConvertTrajectoryToMarkdown',
    'GetAgentTeamMetadata',
    'ListContextProviders',
    'ListResourceProviders',
    'ListBackgroundTasks',
    'ListConversationSidecars',
    'SubscribeToMcpServerStates',
    'SubscribeToPlugins',
    'SubscribeToSidecars',
    'GetAllPlugins',
    'GetAllRules',
    'GetAllSkills',
    'GetAllWorkflows',
    'GetModelResponse',
    'SendInputCompletionFeedback',
    'GetProjectTrustStatus',
    'RequestAgentStatePageUpdate',
    'InitializeCascadePanelState',
    'LoadTrajectory',
    'GetConversationMetadata',
    'GetConversationSidecarLogs',
    'GetRevertPreview',
    'WaitForConversationFullyIdle',
    'Heartbeat',
    'FetchUserInfo',
    'RetrieveUserQuotaSummary',
    'JetboxReadAppState',
    'JetboxReadUserConfig',
    'JetboxSubscribeToOAuthState',
    'JetboxSubscribeToGcertState',
    'WarmUpAgentProcess',
    'ResolveSidecarConfig',
    'ScanSkillsConfigFile',
    'ListPluginAuthProviders',
    'ListPluginPermissionGrants',
    'ListPages',
    'FocusUserPage',
    'RecordInteractiveCascadeFeedback',
    'RecordChatFeedback',
    'RecordError',
    'RecordUserGrep',
    'RegisterInteraction',
    'ProvideCompletionFeedback',
    'GetSlashCommands',
    'GetMcpServerStates',
    'GetCustomizationStates',
    'GetOnboardingPersonas',
    'GetInputCompletion',
    'GetAgentScripts',
    'GetAgentConfig',
    'GetAllCustomAgentConfigs',
    'GetMatchingContextScopeItems',
    'GetLoadCodeAssist',
    'GetGrantedScopes',
    'GetChangelog',
    'GetOperation',
    'GetTokenBase',
    'ListAgentBlueprints',
    'ListAgentTriggers',
    'ListEnvironments',
    'ListAvailableResources',
    'ListMcpPrompts',
    'ListMcpResources',
    'ListLicenses',
    'ListProfiles',
    'GetAvailableCascadePlugins',
    'GetMarketplaceFeatured',
    'GetMarketplaceBundles',
]);

// Global coordination / sidecar log endpoints return empty {} for Single-Chat Guests
const EMPTY_GUEST_SAFE_METHODS = new Set([
    'ProjectUpdatesStream',
    'ListProjects',
    'ReadProjects',
    'ListAgentCoordinationMessages',
    'GetSidecars',
    'GetSidecarEvents',
    'GetSidecarLogs',
    'ListSidecarLogFiles',
]);

// Methods whose request payloads are scoped to a specific cascadeId
const CASCADE_SCOPED_METHODS = new Set([
    'GetCascadeTrajectory',
    'GetCascadeTrajectorySteps',
    'GetCascadeTrajectoryGeneratorMetadata',
    'GetCascadeTrajectoryExecutorMetadatas',
    'GetTrajectoryTurns',
    'GetTrajectoryFileDiffs',
    'GetTurnDiff',
    'GetCodeActionDiff',
    'GetArtifactSnapshots',
    'GetChapterTitles',
    'ConvertTrajectoryToMarkdown',
    'StreamAgentStateUpdates',
    'StreamCascadeReactiveUpdates',
    'RequestAgentStatePageUpdate',
    'InitializeCascadePanelState',
    'LoadTrajectory',
    'GetConversationMetadata',
    'GetConversationSidecarLogs',
    'GetRevertPreview',
    'WaitForConversationFullyIdle',
    'SendUserCascadeMessage',
    'SendAllQueuedMessages',
    'SendActionToChatPanel',
    'SendAgentMessage',
    'HandleCascadeUserInteraction',
    'CancelCascadeInvocation',
    'CancelCascadeSteps',
    'ForceStopCascadeTree',
    'DeleteQueuedUserInputStep',
    'RevertToCascadeStep',
    'AcknowledgeCascadeCodeEdit',
    'AcknowledgeCodeActionStep',
    'SendStepsToBackground',
    'UpdateConversationAnnotations',
    'ListConversationSidecars',
    // Interactive & audio chat-write RPCs
    'SendAudioChunk',
    'StartNarration',
    'EndNarration',
    'SendNarrationTurn',
    'EndAudioSession',
    'RecordChatFeedback',
    'GetModelResponse',
    'ListBackgroundTasks',
    'SubscribeToSidecars',
    'GetCascadeNuxes',
    'GetWorktreeDiff',
    'GetBattleWorktreeDiff',
    'ListAgentFiles',
    'ReadAgentFile',
    'GetAgentTeamMetadata',
    'RecordInteractiveCascadeFeedback',
]);

// Core per-chat RPCs that MUST include a valid authorized cascadeId / subagent UUID (reject empty/binary bypass)
const STRICT_UUID_REQUIRED_METHODS = new Set([
    'GetCascadeTrajectory',
    'GetCascadeTrajectorySteps',
    'GetCascadeTrajectoryGeneratorMetadata',
    'GetCascadeTrajectoryExecutorMetadatas',
    'GetTrajectoryTurns',
    'RequestAgentStatePageUpdate',
    'LoadTrajectory',
    'StreamAgentStateUpdates',
    'ConvertTrajectoryToMarkdown',
    'SendUserCascadeMessage',
    'HandleCascadeUserInteraction',
    'ListConversationSidecars',
    'GetConversationSidecarLogs',
]);


function getSubagentIds(cascadeId) {
    const allowed = new Set();
    if (!isValidCascadeId(cascadeId)) return allowed;
    try {
        const home = process.env.ANTIGRAVITY_PROFILE_ISOLATED_CHATS === '1'
            ? os.homedir()
            : (process.env.REAL_HOME || os.homedir());
        const subDir = path.join(home, '.gemini', 'antigravity', 'brain', cascadeId, '.system_generated', 'subagents');
        if (fs.existsSync(subDir)) {
            for (const f of fs.readdirSync(subDir)) {
                if (f.endsWith('.json')) allowed.add(f.slice(0, -5).toLowerCase());
            }
        }
    } catch (_) {}
    return allowed;
}


const CONNECT_RPC_PATH_RE = /^\/(?:\$rpc\/)?[a-zA-Z0-9_.]+\.[A-Za-z0-9_]+Service\/([A-Za-z0-9_]+)$/;

function normalizeGatewayUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.includes('\0') || rawUrl.includes('\\')) return null;
    const qIdx = rawUrl.indexOf('?');
    const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const rawSearch = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
    if (!rawPath.startsWith('/') || rawPath.startsWith('//')) return null;
    let decodedPath;
    try {
        decodedPath = decodeURIComponent(rawPath);
    } catch (_) {
        return null;
    }
    if (decodedPath.includes('\0') || decodedPath.includes('\\')) return null;
    if (/(?:^|\/)\.\.(?:\/|$)/.test(decodedPath) || /(?:^|\/)\.\.(?:\/|$)/.test(rawPath)) return null;
    const pathname = path.posix.normalize(decodedPath);
    if (!pathname.startsWith('/')) return null;
    return { pathname, search: rawSearch, normalizedRawUrl: pathname + rawSearch };
}

function safePercentDecodeIterative(str, passes = 2) {
    let cur = String(str || '');
    for (let i = 0; i < passes; i++) {
        const next = cur.replace(/%([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        if (next === cur) break;
        cur = next;
    }
    return cur;
}

const SAFE_EPHEMERAL_UUID_KEYS = new Set([
    'subscriberid',
    'subscriber_id',
    'requestid',
    'request_id',
    'clientrequestid',
    'client_request_id',
    'traceid',
    'trace_id',
    'correlationid',
    'correlation_id',
    'idempotencykey',
    'idempotency_key',
]);

function readProtobufVarint(buf, offset, end) {
    let val = 0;
    let shift = 0;
    let pos = offset;
    while (pos < end && pos - offset < 10) {
        const b = buf[pos++];
        if (shift < 28) val |= (b & 0x7f) << shift;
        else val += (b & 0x7f) * Math.pow(2, shift);
        if ((b & 0x80) === 0) return { val, next: pos };
        shift += 7;
    }
    return null;
}

function scanProtobufMessage(buf, start, end, out, depth) {
    if (depth > 6 || out.length >= 512 || start >= end) return;
    let pos = start;
    while (pos < end && out.length < 512) {
        const tagRes = readProtobufVarint(buf, pos, end);
        if (!tagRes || tagRes.val <= 0) break;
        const wireType = tagRes.val & 0x7;
        const fieldNum = Math.floor(tagRes.val / 8);
        if (fieldNum <= 0) break;
        pos = tagRes.next;
        if (wireType === 0) {
            const vRes = readProtobufVarint(buf, pos, end);
            if (!vRes) break;
            pos = vRes.next;
        } else if (wireType === 1) {
            if (pos + 8 > end) break;
            pos += 8;
        } else if (wireType === 2) {
            const lenRes = readProtobufVarint(buf, pos, end);
            if (!lenRes || lenRes.val < 0 || lenRes.next + lenRes.val > end) break;
            const subStart = lenRes.next;
            const subEnd = subStart + lenRes.val;
            if (lenRes.val > 0) {
                const sub = buf.subarray(subStart, subEnd);
                const str = sub.toString('utf8');
                if (/[\x20-\x7e\u00a0-\uffff]/.test(str)) {
                    out.push(str);
                }
                scanProtobufMessage(buf, subStart, subEnd, out, depth + 1);
            }
            pos = subEnd;
        } else if (wireType === 5) {
            if (pos + 4 > end) break;
            pos += 4;
        } else {
            break;
        }
    }
}

function extractProtobufStrings(bodyBuf) {
    const out = [];
    if (!bodyBuf) return out;
    const buf = Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(String(bodyBuf), 'utf8');
    if (buf.length === 0) return out;
    scanProtobufMessage(buf, 0, buf.length, out, 0);
    // Handle Connect/gRPC-Web 5-byte envelope framing: [flags(1), length(4 BE), payload...]
    if (buf.length >= 5 && (buf[0] === 0 || buf[0] === 1)) {
        const frameLen = buf.readUInt32BE(1);
        if (frameLen > 0 && 5 + frameLen <= buf.length) {
            scanProtobufMessage(buf, 5, 5 + frameLen, out, 0);
        }
    }
    return out;
}

function extractPrintableRuns(rawStr, out) {
    if (!rawStr) return;
    for (const run of String(rawStr).split(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]+/)) {
        const t = run.trim();
        if (t.length >= 3) out.push(t);
    }
}

function collectJsonStrings(val, out, depth = 0) {
    if (depth > 8 || out.length > 512) return;
    if (typeof val === 'string') { out.push(val); return; }
    if (Array.isArray(val)) {
        for (const item of val) collectJsonStrings(item, out, depth + 1);
    } else if (val && typeof val === 'object') {
        for (const v of Object.values(val)) collectJsonStrings(v, out, depth + 1);
    }
}

function collectJsonKeyStrings(val, out, parentKey = '', depth = 0) {
    if (depth > 8 || out.length > 512) return;
    if (typeof val === 'string') { out.push({ key: parentKey, value: val }); return; }
    if (Array.isArray(val)) {
        for (const item of val) collectJsonKeyStrings(item, out, parentKey, depth + 1);
    } else if (val && typeof val === 'object') {
        for (const [k, v] of Object.entries(val)) collectJsonKeyStrings(v, out, k, depth + 1);
    }
}

function hasSensitiveHostPath(bodyBuf, allowedCascadeId, opts = {}) {
    if (!bodyBuf || bodyBuf.length === 0) return null;
    const raw = Buffer.isBuffer(bodyBuf) ? bodyBuf.toString('utf8') : String(bodyBuf);
    const jsonStrings = [];
    try {
        collectJsonStrings(JSON.parse(raw), jsonStrings);
    } catch (_) {}
    const protoStrings = extractProtobufStrings(bodyBuf);
    const printableRuns = [];
    extractPrintableRuns(raw, printableRuns);

    const candidates = [raw, ...jsonStrings, ...protoStrings, ...printableRuns];
    const normalizedParts = [];
    const seen = new Set();
    const pushNorm = (v) => {
        if (v && !seen.has(v)) {
            seen.add(v);
            normalizedParts.push(v);
        }
    };
    for (const s of candidates) {
        const decoded = safePercentDecodeIterative(s, 3);
        const pre = decoded
            .replace(/\\/g, '/')
            .replace(/\/+/g, '/')
            .replace(/\/\.\//g, '/');
        pushNorm(pre);
        const norm = path.posix.normalize(pre);
        if (norm) pushNorm(norm);
        // Normalize individual tokens split by shell/URL/query/arg delimiters after percent-decoding
        if (decoded.includes('..') || s.includes('%')) {
            for (const tok of decoded.split(/[\s"'`;=,:()|&<>]+/)) {
                if (!tok) continue;
                const tokDec = safePercentDecodeIterative(tok, 2).replace(/\\/g, '/').replace(/\/+/g, '/');
                pushNorm(tokDec);
                if (tokDec.includes('..')) {
                    pushNorm(path.posix.normalize(tokDec));
                }
            }
        }
    }
    const combined = `${raw}\n${normalizedParts.join('\n')}`;

    const sensitiveRe = /(?:^|[^a-z0-9_.-])(?:\.config\/antigravity(?:\/accounts)?|antigravity\/(?:local storage|cookies|login data|local state|user\/globalstorage)|accounts\/[^\s"'`]+\.json|\.gemini\/antigravity\/(?:mcp_config|custom_models)\.json|(?:mcp_config|custom_models)\.json|\.codex\/auth\.json|jetski-standalone-oauth-token|conversation_summaries\.db|state\.vscdb|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.pki|\.password-store|\.netrc|\.git-credentials|\.npmrc|\.pypirc|\.bash_history|\.zsh_history|id_rsa|id_ed25519|\/etc\/(?:shadow|gshadow|sudoers|passwd)|\/proc\/(?:self|\d+)\/(?:environ|cmdline|fd)|antigravity_accounts|refresh_token)(?:[^a-z0-9_.-]|$)/i;
    const m = combined.match(sensitiveRe);
    if (m) return `sensitive_path:${m[0].trim().slice(0, 48)}`;

    // Prevent using ReadFile/ReadDir/SearchFiles to list root brain/conversations/annotations dirs or peek into other conversations
    const brainRefRe = /\.gemini\/antigravity\/(?:brain|conversations|annotations)(?:\/([^/\s"'`;=,:()|&<>]+))?/gi;
    const allowedLow = String(allowedCascadeId || '').toLowerCase();
    const subIds = opts.subagentIds || getSubagentIds(allowedCascadeId);
    let bm;
    while ((bm = brainRefRe.exec(combined)) !== null) {
        const nextSeg = (bm[1] || '').toLowerCase();
        if (!nextSeg) {
            return 'cross_chat_dir_root';
        }
        const cleanSeg = nextSeg.endsWith('.pb') ? nextSeg.slice(0, -3) : nextSeg;
        if (!allowedLow || (cleanSeg !== allowedLow && !subIds.has(cleanSeg))) {
            return `cross_chat_path:${nextSeg.slice(0, 48)}`;
        }
    }
    return null;
}

function extractRpcMethodName(urlPath) {
    if (!urlPath || typeof urlPath !== 'string') return '';
    const norm = normalizeGatewayUrl(urlPath);
    if (!norm) return '';
    const m = norm.pathname.match(CONNECT_RPC_PATH_RE);
    return m ? m[1] : '';
}

function evaluateRpcPermission(urlPath, bodyBuf, share, opts = {}) {
    if (!share || share.revoked) {
        return { allowed: false, status: 401, reason: 'share_invalid' };
    }
    if (share.expiresAt > 0 && Date.now() >= share.expiresAt) {
        return { allowed: false, status: 401, reason: 'share_expired' };
    }

    const method = extractRpcMethodName(urlPath);
    if (!method) {
        return { allowed: false, status: 403, reason: 'unknown_rpc_path' };
    }

    if (share.scope === 'full') {
        return { allowed: true, method, fullAccess: true };
    }

    if (ALWAYS_BLOCKED_METHODS.has(method)) {
        return { allowed: false, status: 403, reason: `blocked_method:${method}` };
    }

    if (FILTERED_LIST_METHODS.has(method)) {
        return { allowed: true, filterList: true, method };
    }

    if (method === 'JetboxSubscribeToSummaries') {
        return { allowed: true, filterSummaries: true, method };
    }
    if (EMPTY_GUEST_SAFE_METHODS.has(method)) {
        return { allowed: true, emptySafeResponse: true, method };
    }

    const sensitiveHit = hasSensitiveHostPath(bodyBuf, share.cascadeId, opts);
    if (sensitiveHit) {
        return { allowed: false, status: 403, reason: sensitiveHit };
    }

    if (COMMAND_METHODS.has(method)) {
        if (share.mode !== 'interactive' || !share.allowCommands) {
            return { allowed: false, status: 403, reason: `commands_disabled:${method}` };
        }
    } else if (FILE_WRITE_METHODS.has(method)) {
        if (share.mode !== 'interactive' || !share.allowFiles || !share.allowFileWrite) {
            return { allowed: false, status: 403, reason: `file_write_disabled:${method}` };
        }
    } else if (FILE_READ_METHODS.has(method)) {
        if (!share.allowFiles) {
            if (
                method === 'GetWorkspaceInfos' ||
                method === 'GetWorkingDirectories' ||
                method === 'WatchDirectory' ||
                method === 'WatchVersionControlState'
            ) {
                return { allowed: true, emptySafeResponse: true, method };
            }
            return { allowed: false, status: 403, reason: `files_disabled:${method}` };
        }
    } else if (INTERACTIVE_CHAT_METHODS.has(method)) {
        if (share.mode !== 'interactive') {
            if (method === 'UpdateConversationAnnotations') {
                return { allowed: true, emptySafeResponse: true, method };
            }
            return { allowed: false, status: 403, reason: `readonly_mode:${method}` };
        }
    } else if (!SAFE_READ_METHODS.has(method)) {
        // Default-deny unknown RPC methods
        return { allowed: false, status: 403, reason: `unlisted_method:${method}` };
    }

    // Strict cascadeId scoping on request body UUIDs (handles JSON unicode escapes + Protobuf UTF-8 fields)
    if (CASCADE_SCOPED_METHODS.has(method)) {
        const rawUtf8 = bodyBuf && bodyBuf.length > 0
            ? (Buffer.isBuffer(bodyBuf) ? bodyBuf.toString('utf8') : String(bodyBuf))
            : '';
        const allowedId = String(share.cascadeId || '').toLowerCase();
        const subIds = opts.subagentIds || getSubagentIds(share.cascadeId);
        const agyBase = path.join(
            process.env.ANTIGRAVITY_PROFILE_ISOLATED_CHATS === '1' ? os.homedir() : (process.env.REAL_HOME || os.homedir()),
            '.gemini', 'antigravity'
        );
        const isDiskConversationUuid = (low) => {
            try {
                return fs.existsSync(path.join(agyBase, 'brain', low))
                    || fs.existsSync(path.join(agyBase, 'conversations', `${low}.pb`));
            } catch (_) {
                return false;
            }
        };

        let parsedJson = null;
        if (rawUtf8.trim().startsWith('{') || rawUtf8.trim().startsWith('[')) {
            try { parsedJson = JSON.parse(rawUtf8); } catch (_) { parsedJson = null; }
        }

        if (parsedJson && typeof parsedJson === 'object') {
            const keyVals = [];
            collectJsonKeyStrings(parsedJson, keyVals);
            const allPairs = [];
            for (const { key, value } of keyVals) {
                const matches = String(value).match(UUID_RE) || [];
                for (const u of matches) allPairs.push({ key: String(key || '').toLowerCase(), uuid: u.toLowerCase() });
            }
            if (allPairs.length === 0 && STRICT_UUID_REQUIRED_METHODS.has(method)) {
                return { allowed: false, status: 403, reason: `missing_cascade_id:${method}` };
            }
            if (allPairs.length > 0) {
                const hasAllowed = allPairs.some((p) => p.uuid === allowedId || subIds.has(p.uuid));
                if (!hasAllowed) {
                    return { allowed: false, status: 403, reason: `cross_chat_forbidden:${allPairs[0].uuid}` };
                }
                for (const { key, uuid } of allPairs) {
                    if (uuid === allowedId || subIds.has(uuid)) continue;
                    if (!SAFE_EPHEMERAL_UUID_KEYS.has(key) || isDiskConversationUuid(uuid)) {
                        return { allowed: false, status: 403, reason: `cross_chat_forbidden:${uuid}` };
                    }
                }
            }
        } else {
            const protoStrings = extractProtobufStrings(bodyBuf);
            const textSources = [
                bodyBuf && bodyBuf.length > 0 ? (Buffer.isBuffer(bodyBuf) ? bodyBuf.toString('latin1') : String(bodyBuf)) : '',
                ...protoStrings,
            ].join('\n');
            const found = textSources.match(UUID_RE) || [];
            if (found.length === 0 && STRICT_UUID_REQUIRED_METHODS.has(method)) {
                return { allowed: false, status: 403, reason: `missing_cascade_id:${method}` };
            }
            if (found.length > 0) {
                const foundLow = found.map((u) => u.toLowerCase());
                const hasAllowed = foundLow.some((u) => u === allowedId || subIds.has(u));
                if (!hasAllowed) {
                    return { allowed: false, status: 403, reason: `cross_chat_forbidden:${foundLow[0]}` };
                }
                for (const low of foundLow) {
                    if (low !== allowedId && !subIds.has(low)) {
                        return { allowed: false, status: 403, reason: `cross_chat_forbidden:${low}` };
                    }
                }
            }
        }
    }

    return { allowed: true, method };
}


function isBlockedGuestPagePath(pathname, share = null) {
    const p = String(pathname || '');
    if (
        p.startsWith('/customizations') ||
        p.startsWith('/sidecars') ||
        p.startsWith('/feeds') ||
        p.startsWith('/chatski-connect') ||
        p === '/auth' || p.startsWith('/auth/') ||
        p === '/settings' || p.startsWith('/settings/') ||
        p === '/debug' || p.startsWith('/debug/') ||
        p.startsWith('/api/multi-account') ||
        p.startsWith('/api/experiments') ||
        p.startsWith('/api/usage') ||
        p.startsWith('/api/share') ||
        p.startsWith('/api/turbo') ||
        p.startsWith('/api/updater')
    ) {
        return true;
    }
    if (p === '/view' || p.startsWith('/view/') || p === '/forked' || p.startsWith('/forked/')) {
        const prefixLen = p.startsWith('/view') ? 6 : 8;
        const reqId = p.length >= prefixLen ? (p.slice(prefixLen).split('/')[0] || '') : '';
        if (!share || !share.cascadeId || !reqId || reqId !== share.cascadeId) {
            return true;
        }
    }
    return false;
}

function filterTrajectoriesObj(parsed, allowedCascadeId) {
    if (parsed && typeof parsed === 'object') {
        const clone = { ...parsed };
        if (clone.trajectorySummaries && typeof clone.trajectorySummaries === 'object') {
            const next = {};
            if (clone.trajectorySummaries[allowedCascadeId]) {
                next[allowedCascadeId] = clone.trajectorySummaries[allowedCascadeId];
            }
            clone.trajectorySummaries = next;
            return clone;
        }
        if (Array.isArray(clone.conversations)) {
            clone.conversations = clone.conversations.filter(
                (c) => (c?.cascadeId || c?.conversationId || c?.id) === allowedCascadeId
            );
            return clone;
        }
    }
    return {};
}

function filterTrajectoriesJson(rawStr, allowedCascadeId) {
    try {
        return JSON.stringify(filterTrajectoriesObj(JSON.parse(rawStr), allowedCascadeId));
    } catch (_) {}
    return '{}';
}

function filterSummariesObj(parsed, allowedCascadeId, allowFiles = true) {
    if (!parsed || typeof parsed !== 'object') return {};
    const clone = { ...parsed };
    if (clone.updates && typeof clone.updates === 'object') {
        const nextUpdates = {};
        if (clone.updates[allowedCascadeId]) {
            const entry = { ...clone.updates[allowedCascadeId] };
            if (!allowFiles) {
                delete entry.workspaces;
                if (entry.trajectoryMetadata && typeof entry.trajectoryMetadata === 'object') {
                    entry.trajectoryMetadata = { ...entry.trajectoryMetadata };
                    delete entry.trajectoryMetadata.projectId;
                }
            }
            nextUpdates[allowedCascadeId] = entry;
        }
        clone.updates = nextUpdates;
    }
    if (Array.isArray(clone.deletes)) {
        clone.deletes = clone.deletes.filter((id) => id === allowedCascadeId);
    }
    return clone;
}

function filterSummariesJson(rawStr, allowedCascadeId, allowFiles = true) {
    try {
        return JSON.stringify(filterSummariesObj(JSON.parse(rawStr), allowedCascadeId, allowFiles));
    } catch (_) {}
    return '{}';
}


module.exports = {
    ALWAYS_BLOCKED_METHODS,
    INTERACTIVE_CHAT_METHODS,
    FILE_READ_METHODS,
    FILE_WRITE_METHODS,
    COMMAND_METHODS,
    FILTERED_LIST_METHODS,
    SAFE_READ_METHODS,
    EMPTY_GUEST_SAFE_METHODS,
    CASCADE_SCOPED_METHODS,
    STRICT_UUID_REQUIRED_METHODS,
    CONNECT_RPC_PATH_RE,
    getSubagentIds,
    normalizeGatewayUrl,
    safePercentDecodeIterative,
    collectJsonStrings,
    hasSensitiveHostPath,
    extractRpcMethodName,
    evaluateRpcPermission,
    isBlockedGuestPagePath,
    filterTrajectoriesObj,
    filterTrajectoriesJson,
    filterSummariesObj,
    filterSummariesJson,
};

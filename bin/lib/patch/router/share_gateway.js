'use strict';

/**
 * Scoped LAN Share Gateway for Antigravity App.
 *
 * Exposes a single authorized conversation (cascadeId) over LAN HTTP only while
 * at least one active share link exists. Enforces protocol-level ConnectRPC
 * isolation, configurable guest permissions (Read-Only / Interactive, Files,
 * File Writes, Commands), and per-share Account routing override.
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { logTraffic } = require('./bindings.js');
const { isValidEmailIdentifier } = require('./accounts.js');
const { proxyFirewalledWebSocket, encodeWsFrame } = require('./ws_proxy.js');

const DEFAULT_SHARE_PORT = Number(
    process.env.ANTIGRAVITY_SHARE_PORT ||
    ((Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999) + 1000)
) || 42999;
const MAX_RPC_BODY_BYTES = 16 * 1024 * 1024;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const _shares = new Map(); // token -> share record
const _sessions = new Map(); // sessionId -> { sessionId, shareToken, boundIp, uaHash, createdAt }
const _activeSockets = new Set();
const _failedEntryAttempts = new Map(); // remoteIp -> { count, resetAt }
const MAX_VIEWERS_PER_SHARE = 500;
const ENTRY_RATE_WINDOW_MS = 60000;
const ENTRY_RATE_MAX_FAILS = 25;
let _gatewayServer = null;
let _gatewayPort = DEFAULT_SHARE_PORT;
let _lsAuthProvider = null;

// Strictly forbidden RPCs (never allowed for any guest regardless of toggles)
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

function isValidCascadeId(cid) {
    if (!cid || typeof cid !== 'string') return false;
    if (cid.length > 128 || cid.includes('..') || cid.includes('/') || cid.includes('\\') || cid.includes('\0')) return false;
    return /^[A-Za-z0-9._-]+$/.test(cid);
}

function setLanguageServerAuthProvider(fn) {
    _lsAuthProvider = typeof fn === 'function' ? fn : null;
}

function getLanguageServerAuth() {
    if (typeof _lsAuthProvider === 'function') {
        try {
            const res = _lsAuthProvider();
            if (res && res.port > 0) return res;
        } catch (_) {}
    }
    try {
        const authBoot = require('../authBootstrap.js');
        const port = typeof authBoot.getActiveLsPort === 'function' ? authBoot.getActiveLsPort() : 0;
        const csrfToken = typeof authBoot.getActiveLsCsrfToken === 'function' ? authBoot.getActiveLsCsrfToken() : '';
        if (port > 0) {
            return { port, csrfToken, mintBootstrapToken: authBoot.mintActiveLsBootstrapToken || null };
        }
    } catch (_) {}
    return { port: 0, csrfToken: '', mintBootstrapToken: null };
}

const VPN_IFACE_RE = /^(?:ppp|tun|tap|wg|tailscale|zt|utun|nordlynx|warp|singbox|mihomo|clash|v2ray|nekobox|xray|vpn)/i;
const VIRTUAL_BRIDGE_RE = /^(?:docker|br-|veth|virbr|podman|cni|flannel|kube|lxc|lxd|vboxnet|vmnet)/i;
const PHYSICAL_NIC_RE = /^(?:eth|enp|eno|ens|enx|em|wlan|wlp|wlo|wls|wlx)/i;

function classifyInterface(name, info) {
    const n = String(name || '');
    const ip = String(info?.address || '');
    const mask = String(info?.netmask || '');
    if (ip === '127.0.0.1' || n === 'lo') return { priority: 4, kind: 'local', tag: 'Local' };
    if (VPN_IFACE_RE.test(n) || mask === '255.255.255.255') return { priority: 2, kind: 'vpn', tag: 'VPN' };
    if (VIRTUAL_BRIDGE_RE.test(n)) return { priority: 3, kind: 'virtual', tag: 'Virtual' };
    if (PHYSICAL_NIC_RE.test(n)) {
        const isPrivate = ip.startsWith('192.168.') || ip.startsWith('10.') || /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip);
        return { priority: isPrivate ? 0 : 1, kind: 'lan', tag: 'LAN' };
    }
    const isPrivate = ip.startsWith('192.168.') || ip.startsWith('10.') || /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip);
    return { priority: isPrivate ? 1 : 2, kind: 'lan', tag: 'Net' };
}

function getLanInterfaces(ifacesOverride = null) {
    const out = [];
    try {
        const ifaces = ifacesOverride || os.networkInterfaces();
        for (const [name, list] of Object.entries(ifaces || {})) {
            if (!Array.isArray(list)) continue;
            for (const info of list) {
                if (!info || info.family !== 'IPv4' || info.internal) continue;
                const ip = info.address;
                const cls = classifyInterface(name, info);
                out.push({
                    ip,
                    iface: name,
                    kind: cls.kind,
                    priority: cls.priority,
                    label: `${ip} (${name} · ${cls.tag})`,
                });
            }
        }
    } catch (_) {}
    out.sort((a, b) => a.priority - b.priority || a.iface.localeCompare(b.iface) || a.ip.localeCompare(b.ip));
    const unique = [];
    const seen = new Set();
    for (const item of out) {
        if (!seen.has(item.ip)) {
            seen.add(item.ip);
            unique.push(item);
        }
    }
    if (!seen.has('127.0.0.1')) {
        unique.push({ ip: '127.0.0.1', iface: 'lo', kind: 'local', priority: 4, label: '127.0.0.1 (lo · Local)' });
    }
    // Insert 0.0.0.0 (All Networks) right after primary physical LAN NICs so default selection stays concrete LAN IP
    const insertIdx = unique.findIndex((x) => x.priority > 0);
    const allEntry = { ip: '0.0.0.0', iface: 'all', kind: 'all', priority: 1, label: '0.0.0.0 (All Networks)' };
    if (insertIdx === -1) unique.push(allEntry);
    else unique.splice(insertIdx, 0, allEntry);
    return unique;
}

function getLanAddresses(ifacesOverride = null) {
    return getLanInterfaces(ifacesOverride).map((x) => x.ip);
}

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

function deleteShareSessions(sh) {
    if (!sh) return;
    if (sh.sessions instanceof Map) {
        for (const sid of sh.sessions.keys()) {
            _sessions.delete(sid);
        }
        sh.sessions.clear();
    }
    for (const [sid, sess] of _sessions.entries()) {
        if (sess && sess.shareToken === sh.token) {
            _sessions.delete(sid);
        }
    }
}

function hashUserAgent(ua) {
    return crypto.createHash('sha256').update(String(ua || '').trim().slice(0, 512)).digest('hex').slice(0, 24);
}

function pruneExpiredShares() {
    const now = Date.now();
    let removed = 0;
    for (const [tok, sh] of _shares.entries()) {
        if (sh.revoked || (sh.expiresAt > 0 && now >= sh.expiresAt)) {
            closeShareSockets(sh);
            deleteShareSessions(sh);
            _shares.delete(tok);
            removed += 1;
        }
    }
    if (removed > 0) {
        if (_shares.size === 0) stopShareGateway();
    }
}

function normalizeSocketIp(addr) {
    const s = String(addr || '').trim();
    if (!s) return '';
    if (s === '::1') return '127.0.0.1';
    if (s.startsWith('::ffff:')) return s.slice(7);
    return s;
}

function isSocketAllowedForShare(socket, share) {
    if (!share || !share.lanIp || share.lanIp === '0.0.0.0') return true;
    const localIp = normalizeSocketIp(socket?.localAddress);
    if (!localIp) return true;
    if (share.lanIp === '127.0.0.1') return localIp === '127.0.0.1';
    // Allow exact bound NIC IP plus host loopback for local testing; reject other NICs (e.g. VPN/Docker)
    return localIp === share.lanIp || localIp === '127.0.0.1';
}

function sanitizeShareForClient(sh) {
    const port = _gatewayPort || DEFAULT_SHARE_PORT;
    const allIfaces = getLanInterfaces();
    const concreteIfaces = allIfaces.filter((x) => x.ip !== '0.0.0.0');
    const allNetworks = sh.lanIp === '0.0.0.0';
    const primaryConcreteIp = (concreteIfaces[0] && concreteIfaces[0].ip) || '127.0.0.1';
    const displayIp = allNetworks ? primaryConcreteIp : (sh.lanIp || primaryConcreteIp);
    const urls = allNetworks
        ? concreteIfaces.map((x) => ({ ip: x.ip, iface: x.iface, label: x.label, url: `http://${x.ip}:${port}/s/${sh.token}` }))
        : [{ ip: displayIp, iface: '', label: displayIp, url: `http://${displayIp}:${port}/s/${sh.token}` }];
    const activeSessions = sh.sessions instanceof Map ? sh.sessions.size : 0;
    const firstSess = activeSessions > 0 ? sh.sessions.values().next().value : null;
    return {
        token: sh.token,
        scope: sh.scope || 'chat',
        cascadeId: sh.cascadeId || '',
        title: sh.title || (sh.scope === 'full' ? 'Full Access (Personal Browser)' : (sh.cascadeId || '').slice(0, 8)),
        mode: sh.mode,
        allowFiles: Boolean(sh.allowFiles),
        allowFileWrite: Boolean(sh.allowFileWrite),
        allowCommands: Boolean(sh.allowCommands),
        accountEmail: sh.accountEmail || '',
        lanIp: sh.lanIp || displayIp,
        allNetworks,
        port,
        url: `http://${displayIp}:${port}/s/${sh.token}`,
        urls,
        createdAt: sh.createdAt,
        expiresAt: sh.expiresAt,
        viewerCount: sh.viewers ? sh.viewers.size : 0,
        maxViewers: Number(sh.maxViewers || 0),
        oneTime: Boolean(sh.oneTime),
        entryConsumed: Boolean(sh.entryConsumed),
        activeSessions,
        boundIp: firstSess?.boundIp || '',
    };
}

function getShareAccountOverride(cascadeId) {
    pruneExpiredShares();
    let match = null;
    for (const sh of _shares.values()) {
        if (!sh.accountEmail || sh.revoked) continue;
        const matchesChat = cascadeId && sh.scope !== 'full' && sh.cascadeId === cascadeId;
        const matchesFull = sh.scope === 'full';
        if (matchesChat || matchesFull) {
            if (!match || (matchesChat && match.scope === 'full') || (sh.scope === match.scope && sh.createdAt > match.createdAt)) {
                match = sh;
            }
        }
    }
    return match ? match.accountEmail : null;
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

function collectJsonStrings(val, out, depth = 0) {
    if (depth > 8 || out.length > 512) return;
    if (typeof val === 'string') { out.push(val); return; }
    if (Array.isArray(val)) {
        for (const item of val) collectJsonStrings(item, out, depth + 1);
    } else if (val && typeof val === 'object') {
        for (const v of Object.values(val)) collectJsonStrings(v, out, depth + 1);
    }
}

function hasSensitiveHostPath(bodyBuf, allowedCascadeId, opts = {}) {
    if (!bodyBuf || bodyBuf.length === 0) return null;
    const raw = Buffer.isBuffer(bodyBuf) ? bodyBuf.toString('utf8') : String(bodyBuf);
    const jsonStrings = [];
    try {
        collectJsonStrings(JSON.parse(raw), jsonStrings);
    } catch (_) {}
    const candidates = [raw, ...jsonStrings];
    const normalizedParts = candidates.map((s) =>
        safePercentDecodeIterative(s, 2)
            .replace(/\\/g, '/')
            .replace(/\/+/g, '/')
            .replace(/\/\.\//g, '/')
    );
    const combined = `${raw}\n${normalizedParts.join('\n')}`;

    const sensitiveRe = /(?:^|[^a-z0-9_.-])(?:\.config\/antigravity(?:\/accounts)?|antigravity\/(?:local storage|cookies|login data|local state|user\/globalstorage)|accounts\/[^\s"'`]+\.json|jetski-standalone-oauth-token|conversation_summaries\.db|state\.vscdb|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.pki|\.password-store|\.netrc|\.git-credentials|\.npmrc|\.pypirc|\.bash_history|\.zsh_history|id_rsa|id_ed25519|\/etc\/(?:shadow|gshadow|sudoers|passwd)|\/proc\/(?:self|\d+)\/(?:environ|cmdline|fd)|antigravity_accounts|refresh_token)(?:[^a-z0-9_.-]|$)/i;
    const m = combined.match(sensitiveRe);
    if (m) return `sensitive_path:${m[0].trim().slice(0, 48)}`;

    // Prevent using ReadFile/SearchCode to peek into other conversations under ~/.gemini/antigravity/{brain,conversations,annotations}
    const brainRefRe = /\.gemini\/antigravity\/(?:brain|conversations|annotations)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
    const allowedLow = String(allowedCascadeId || '').toLowerCase();
    const subIds = opts.subagentIds || getSubagentIds(allowedCascadeId);
    let bm;
    while ((bm = brainRefRe.exec(combined)) !== null) {
        const refId = bm[1].toLowerCase();
        if (refId !== allowedLow && !subIds.has(refId)) {
            return `cross_chat_path:${refId}`;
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

    // Strict cascadeId scoping on request body UUIDs (works on both JSON and Protobuf UTF-8 fields)
    if (CASCADE_SCOPED_METHODS.has(method)) {
        const text = bodyBuf && bodyBuf.length > 0
            ? (Buffer.isBuffer(bodyBuf) ? bodyBuf.toString('latin1') : String(bodyBuf))
            : '';
        const found = text.match(UUID_RE) || [];
        if (found.length === 0 && STRICT_UUID_REQUIRED_METHODS.has(method)) {
            return { allowed: false, status: 403, reason: `missing_cascade_id:${method}` };
        }
        if (found.length > 0) {
            const allowedId = share.cascadeId.toLowerCase();
            const subIds = opts.subagentIds || getSubagentIds(share.cascadeId);
            const foundLow = found.map((u) => u.toLowerCase());
            const hasAllowed = foundLow.some((u) => u === allowedId || subIds.has(u));
            if (!hasAllowed) {
                return { allowed: false, status: 403, reason: `cross_chat_forbidden:${foundLow[0]}` };
            }
            // If payload has allowedId plus another UUID (e.g. random browser subscriberId / requestId),
            // allow ephemeral client UUIDs while strictly blocking any other real conversation UUID on disk.
            const brainBase = path.join(
                process.env.ANTIGRAVITY_PROFILE_ISOLATED_CHATS === '1' ? os.homedir() : (process.env.REAL_HOME || os.homedir()),
                '.gemini', 'antigravity', 'brain'
            );
            for (const low of foundLow) {
                if (low === allowedId || subIds.has(low)) continue;
                try {
                    if (fs.existsSync(path.join(brainBase, low))) {
                        return { allowed: false, status: 403, reason: `cross_chat_forbidden:${low}` };
                    }
                } catch (_) {}
            }
        }
    }

    return { allowed: true, method };
}

function safeDecodeUriComponent(s) {
    try { return decodeURIComponent(s); } catch (_) { return String(s || ''); }
}

function parseCookies(cookieHeader) {
    const out = {};
    if (!cookieHeader || typeof cookieHeader !== 'string') return out;
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) out[k] = safeDecodeUriComponent(v);
    }
    return out;
}

function buildRandomUuidPolyfillJs() {
    return `
// Polyfill crypto.randomUUID on non-localhost plain HTTP (where window.isSecureContext is false)
try {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID !== 'function' && typeof crypto.getRandomValues === 'function') {
    crypto.randomUUID = function() {
      var b = new Uint8Array(16);
      crypto.getRandomValues(b);
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      var h = [];
      for (var i = 0; i < 16; i++) h.push((b[i] + 0x100).toString(16).slice(1));
      return h.slice(0,4).join('') + '-' + h.slice(4,6).join('') + '-' + h.slice(6,8).join('') + '-' + h.slice(8,10).join('') + '-' + h.slice(10,16).join('');
    };
  }
} catch(_) {}
`;
}

function stripUiEmojis(str) {
    return String(str || '')
        .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0E\uFE0F]/gu, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
}

function escapeHtmlText(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj) {
    return JSON.stringify(obj)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function normalizeShareTitle(title, scope = 'chat', cascadeId = '') {
    const fallback = scope === 'full' ? 'Full Access (Personal Browser)' : (cascadeId ? `Chat ${cascadeId.slice(0, 8)}` : 'Shared Chat');
    let clean = stripUiEmojis(title || '');
    clean = clean.replace(/\s+-\s+(?:Antigravity(?:\s+IDE)?|Jetbox|Jetski Web)$/i, '').trim();
    if (!clean || /^untitled conversation$/i.test(clean)) return fallback;
    return clean.slice(0, 96);
}

function sanitizeHtmlHeadForBrowser(html, share) {
    const cleanSvgIcon = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'><rect width='64' height='64' rx='14' fill='%230f172a'/><path d='M32 13L18 50h7.5l3.2-9h6.6l3.2 9H46L32 13zm-1.2 21l1.2-3.8 1.2 3.8h-2.4z' fill='%23f8fafc'/></svg>";
    const cleanTitle = share.scope === 'full'
        ? 'Antigravity'
        : `${normalizeShareTitle(share.title, 'chat', share.cascadeId)} - Antigravity`;

    let out = String(html || '');
    // Replace Jetbox's hardcoded gift-emoji (🎁) SVG favicon with a clean vector Antigravity monogram
    // Attribute-aware regex so <svg>...</svg> inside href="..." does not truncate on inner '>'
    out = out.replace(
        /<link\b(?:[^>"']|"[^"]*"|'[^']*')*\brel=["'](?:shortcut\s+)?icon["'](?:[^>"']|"[^"]*"|'[^']*')*\/?>/gi,
        `<link rel="icon" type="image/svg+xml" href="${cleanSvgIcon}" />`
    );
    out = out.replace(
        /<title>[^<]*<\/title>/i,
        `<title>${escapeHtmlText(cleanTitle)}</title>`
    );
    return out;
}

function buildTitleGuardJs(defaultTitle, isGuest) {
    return `
try {
  var _cleanTitleStr = function(v) {
    var s = String(v || '').replace(/[\\u2600-\\u27BF]|\\uD83C[\\uDF00-\\uDFFF]|\\uD83D[\\uDC00-\\uDE4F]|\\uD83D[\\uDE80-\\uDEFF]|\\uD83E[\\uDD00-\\uDDFF]|\\uFE0E|\\uFE0F/g, '').replace(/\\s{2,}/g, ' ').trim();
    s = s.replace(/ - (?:Jetbox|Jetski Web)$/i, ' - Antigravity').replace(/^(?:Jetbox|Jetski Web)$/i, 'Antigravity');
    if (${isGuest ? 'true' : 'false'}) {
      if (/^Untitled Conversation(?:\\s+-|$)/i.test(s) && ${safeJsonForScript(defaultTitle)}) {
        s = ${safeJsonForScript(defaultTitle)} + ' - Antigravity';
      }
      if (!s || /^Antigravity$/i.test(s)) {
        s = ${safeJsonForScript(defaultTitle)} ? (${safeJsonForScript(defaultTitle)} + ' - Antigravity') : 'Antigravity';
      }
    }
    return s;
  };
  var _tdesc = Object.getOwnPropertyDescriptor(Document.prototype, 'title');
  if (_tdesc && typeof _tdesc.set === 'function' && typeof _tdesc.get === 'function') {
    Object.defineProperty(document, 'title', {
      configurable: true,
      get: function() { return _tdesc.get.call(document); },
      set: function(val) { return _tdesc.set.call(document, _cleanTitleStr(val)); }
    });
  }
  document.title = _cleanTitleStr(document.title || ${safeJsonForScript(defaultTitle || 'Antigravity')});
} catch(_) {}`;
}

function buildBrowserPolyfillJs() {
    return `
// 0. Dummy client-side CSRF placeholder; share_gateway swaps in the real token strictly server-side
window.__APP_CONFIG__ = Object.assign(window.__APP_CONFIG__ || {}, { csrfToken: 'guest-proxy-session' });
${buildRandomUuidPolyfillJs()}`;
}

function buildSuiteAssetTags(share) {
    if (share.scope === 'full') {
        return [
            '<link rel="stylesheet" href="/_suite/multi_account.css" />',
            '<script defer src="/_suite/rtl.js"></script>',
            '<script defer src="/_suite/multi_account.js"></script>',
            '<script defer src="/_suite/experiments.js"></script>',
        ].join('\n');
    }
    return '<script defer src="/_suite/rtl.js"></script>';
}

let _cachedRtlFontB64 = null;
function loadRtlConfigSafe() {
    const defaults = { faFont: '', enFont: '', codeFont: '', lh: '1.6', fs: '16', fw: '', isRTL: true, forceRTL: false, panelSeen: false };
    try {
        const cfgFile = path.join(process.env.REAL_HOME || os.homedir(), '.antigravity-rtl.json');
        if (fs.existsSync(cfgFile)) return { ...defaults, ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')) };
    } catch (_) {}
    return defaults;
}

function serveSuiteAsset(pathname, share, res) {
    const distDir = path.join(__dirname, '..');
    const send = (status, ct, body) => {
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
        res.writeHead(status, { 'Content-Type': ct, 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
        res.end(buf);
    };

    if (pathname === '/_suite/rtl.js') {
        try {
            const rtlDir = path.join(distDir, 'rtl');
            const parts = ['rtl_engine.js', 'rtl_styles.js', 'rtl_ui_app.js']
                .map((f) => path.join(rtlDir, f))
                .filter((p) => fs.existsSync(p))
                .map((p) => fs.readFileSync(p, 'utf8'));
            if (!parts.length) return send(200, 'text/javascript; charset=utf-8', '// RTL bundle not present');
            if (_cachedRtlFontB64 === null) {
                const fp = path.join(rtlDir, 'Vazirmatn-Variable.woff2');
                _cachedRtlFontB64 = fs.existsSync(fp) ? fs.readFileSync(fp).toString('base64') : '';
            }
            const cfg = loadRtlConfigSafe();
            const isGuest = share.scope !== 'full';
            const sysFonts = { all: ['Vazirmatn'], fa: ['Vazirmatn'], en: [], code: [], weights: {} };
            const boot = [
                parts.join('\n;\n'),
                `window.__AGY_RTL_FONTS__ = ${safeJsonForScript(sysFonts)};`,
                `if (window.__antigravityMountAppRtl) { window.__antigravityMountAppRtl(${safeJsonForScript(_cachedRtlFontB64)}, ${safeJsonForScript(cfg)}, ${safeJsonForScript(sysFonts)}, ${Boolean(isGuest)}, ""); }`,
            ].join('\n;\n');
            return send(200, 'text/javascript; charset=utf-8', boot);
        } catch (err) {
            return send(500, 'text/javascript; charset=utf-8', `// RTL load error: ${err?.message || ''}`);
        }
    }

    if (share.scope !== 'full') {
        return send(403, 'application/json', JSON.stringify({ error: 'Forbidden in single-chat guest session' }));
    }

    if (pathname === '/_suite/multi_account.css') {
        try {
            const cssPath = path.join(distDir, 'ui', 'styles.css');
            const css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, 'utf8') : '';
            return send(200, 'text/css; charset=utf-8', css);
        } catch (_) {
            return send(200, 'text/css; charset=utf-8', '');
        }
    }

    if (pathname === '/_suite/multi_account.js') {
        try {
            const bridge = `
(function(){
  var B = window.location.origin;
  window.__AGY_ROUTER_HOST__ = B;
  if (!window.antigravityMultiAccount) {
    window.antigravityMultiAccount = {
      getState: function(){ return fetch(B + '/api/multi-account/state').then(function(r){ return r.json(); }); },
      bindCascade: function(c, e, m){ return fetch(B + '/api/multi-account/bind', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ cascadeId:c, email:e, model:m }) }).then(function(r){ return r.json(); }); },
      setActiveAccount: function(e){ return fetch(B + '/api/multi-account/bind', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ cascadeId:'__default__', email:e, active:true }) }).then(function(r){ return r.json(); }); },
      setPrimary: function(e){ return fetch(B + '/api/multi-account/set-primary', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ email:e }) }).then(function(r){ return r.json(); }); },
      reorder: function(o){ return fetch(B + '/api/multi-account/reorder', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ order:o }) }).then(function(r){ return r.json(); }); },
      removeAccount: function(e){ return fetch(B + '/api/multi-account/remove', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ email:e }) }).then(function(r){ return r.json(); }); },
      startLogin: function(){ return fetch(B + '/api/multi-account/login', { method:'POST' }).then(function(r){ return r.json(); }); },
      log: function(){ return Promise.resolve(true); }
    };
  }
})();`;
            const files = ['ui/flyout.js', 'ui/mount.js', 'multi_account_ui.js']
                .map((f) => path.join(distDir, f))
                .filter((p) => fs.existsSync(p))
                .map((p) => fs.readFileSync(p, 'utf8'));
            return send(200, 'text/javascript; charset=utf-8', bridge + '\n;\n' + files.join('\n;\n'));
        } catch (err) {
            return send(500, 'text/javascript; charset=utf-8', `// Multi-account UI error: ${err?.message || ''}`);
        }
    }

    if (pathname === '/_suite/experiments.js') {
        try {
            const expDir = path.join(distDir, 'experiments');
            const featPath = path.join(expDir, 'suite_features_ui.js');
            const uiPath = path.join(expDir, 'experiments_ui_app.js');
            const cat = require('../experiments_catalog.js');
            const expRouter = require('./experiments.js');
            const cfg = expRouter.readExperimentsState();
            const parts = [];
            parts.push('window.__AGY_ROUTER_HOST__ = window.location.origin;');
            if (fs.existsSync(featPath)) parts.push(fs.readFileSync(featPath, 'utf8'));
            if (fs.existsSync(uiPath)) parts.push(fs.readFileSync(uiPath, 'utf8'));
            parts.push(`if (window.__antigravityMountAppExperiments) { window.__antigravityMountAppExperiments(${safeJsonForScript(cat.EXPERIMENT_CATALOG)}, ${safeJsonForScript(cfg)}, ${safeJsonForScript(cfg.flags)}, false, ""); }`);
            return send(200, 'text/javascript; charset=utf-8', parts.join('\n;\n'));
        } catch (err) {
            return send(500, 'text/javascript; charset=utf-8', `// Experiments UI error: ${err?.message || ''}`);
        }
    }

    return send(404, 'text/plain', 'Not Found');
}

function proxyToLocalRouter(req, res, rawUrl) {
    const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
    const chunks = [];
    let bytes = 0;
    let aborted = false;
    req.on('data', (c) => {
        if (aborted) return;
        bytes += c.length;
        if (bytes > 2 * 1024 * 1024) {
            aborted = true;
            if (!res.headersSent) { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end('{"error":"Payload too large"}'); }
            req.destroy();
            return;
        }
        chunks.push(c);
    });
    req.on('end', () => {
        if (aborted) return;
        const body = Buffer.concat(chunks);
        const hdrs = {
            host: `127.0.0.1:${routerPort}`,
            origin: `http://127.0.0.1:${routerPort}`,
        };
        if (req.headers['content-type']) hdrs['content-type'] = req.headers['content-type'];
        if (body.length > 0) hdrs['content-length'] = body.length;
        const r = http.request({
            hostname: '127.0.0.1',
            port: routerPort,
            path: rawUrl,
            method: req.method,
            headers: hdrs,
            timeout: 15000,
        }, (upRes) => {
            const rh = { ...upRes.headers };
            delete rh['access-control-allow-origin'];
            if (!res.headersSent) res.writeHead(upRes.statusCode || 200, rh);
            upRes.pipe(res);
        });
        r.on('error', () => {
            if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('{"error":"Local router unreachable"}'); }
        });
        res.on('close', () => { if (!res.writableEnded) r.destroy(); });
        if (body.length > 0) r.write(body);
        r.end();
    });
}

function buildGuestInjectScript(share) {
    const isFull = share.scope === 'full';
    const cleanShareTitle = normalizeShareTitle(share.title, share.scope, share.cascadeId);
    const cfg = {
        scope: isFull ? 'full' : 'chat',
        cascadeId: share.cascadeId || '',
        title: cleanShareTitle,
        mode: share.mode,
        allowFiles: Boolean(share.allowFiles),
        allowFileWrite: Boolean(share.allowFileWrite),
        allowCommands: Boolean(share.allowCommands),
        accountEmail: share.accountEmail || '',
        maxViewers: Number(share.maxViewers || 0),
        oneTime: Boolean(share.oneTime),
    };
    if (isFull) {
        return `<script>(function(){
'use strict';
window.__AGY_ROUTER_HOST__ = window.location.origin;${buildRandomUuidPolyfillJs()}${buildTitleGuardJs('Antigravity', false)}
})();</script>\n${buildSuiteAssetTags(share)}`;
    }
    return `<script>(function(){
'use strict';
var CFG = ${safeJsonForScript(cfg)};
var TARGET_PATH = '/c/' + encodeURIComponent(CFG.cascadeId);${buildBrowserPolyfillJs()}${buildTitleGuardJs(cleanShareTitle, true)}

// 1. Lock client-side router strictly to this shared chat
function enforceRoute() {
  try {
    var p = window.location.pathname || '/';
    if (p !== TARGET_PATH && !p.startsWith(TARGET_PATH + '/')) {
      window.history.replaceState(null, '', TARGET_PATH);
    }
  } catch(_) {}
}
try {
  var origPush = history.pushState.bind(history);
  history.pushState = function(st, ti, url) {
    if (typeof url === 'string' && !url.includes(CFG.cascadeId)) return;
    return origPush(st, ti, url);
  };
  var origReplace = history.replaceState.bind(history);
  history.replaceState = function(st, ti, url) {
    if (typeof url === 'string' && url !== '/' && !url.includes(CFG.cascadeId) && !url.startsWith('#')) return;
    return origReplace(st, ti, url);
  };
} catch(_) {}
enforceRoute();

// 2. Inject guest layout lock CSS (hide sidebar, settings, other chats, account switcher, flags)
var st = document.createElement('style');
st.id = 'agy-guest-share-style';
var css = [
  '.agy-layout-vars, .agy-portaled-layout-vars, [data-testid="sidebar-split"] { --sidebar-width: 0px !important; }',
  '[data-testid="sidebar-split"] > :first-child, [data-testid="sidebar-split"] > [data-split-sash="true"], [data-testid="sidebar-peek-hot-zone"], [data-testid="sidebar-popover-backdrop"], [data-testid="sidebar-popover-backdrop"] + [role="dialog"], [data-testid="conversation-list-sidebar"], [data-testid="sidebar-navigation-items"], [data-testid="sidebar-header-logo"], [data-testid="sidebar-add-project-button"], [data-testid="customize-sidebar-button"], [data-testid="in-tab-sidebar-overlay"], [data-testid="in-tab-sidebar-scrim"], [data-testid="settings-sidebar"], [data-testid="app-logo-menu-trigger"], [data-testid="app-icon-new-conversation-button"], [data-testid="new-conversation-button"], [data-testid="project-selector-trigger"], [data-testid="conversations-palette-filter-trigger"], aside, #suite-flags-topbar-wrapper, #agy-multi-account-pill, #suite-speed-telemetry-pill { display: none !important; width: 0 !important; min-width: 0 !important; flex: 0 0 0px !important; pointer-events: none !important; }',
  '[data-testid="sidebar-split"] > :last-child { flex: 1 1 100% !important; width: 100% !important; max-width: 100% !important; min-width: 100% !important; left: 0 !important; }',
  'a[href="/"], a[href^="/customizations"], a[href^="/sidecars"], a[href^="/feeds"], button[aria-label*="sidebar" i], button[aria-label*="New Conversation" i], button[aria-label*="New chat" i], button[aria-label*="Settings" i] { display: none !important; }',
  'body { padding-top: 30px !important; box-sizing: border-box !important; }'
];
if (CFG.mode === 'readonly') {
  css.push('.surface-composer, [data-testid="composer"], [aria-label="Message input"], [data-testid="chat-composer-send-wrapper"] { display: none !important; }');
}
if (!CFG.allowFiles) {
  css.push('[data-testid="file-tree"], [data-testid="workspace-panel"], [data-testid="files-pane"] { display: none !important; }');
}
st.textContent = css.join('\\n');
(document.head || document.documentElement).appendChild(st);

    // 4. Render compact guest status banner (pure DOM, zero innerHTML)
function mountBanner() {
  if (document.getElementById('agy-guest-share-banner') || !document.body) return;
  var bar = document.createElement('div');
  bar.id = 'agy-guest-share-banner';
  bar.style.cssText = 'position:fixed;top:0;left:0;right:0;height:30px;z-index:2147483647;display:flex;align-items:center;justify-content:space-between;padding:0 12px;background:#0f172a;color:#e2e8f0;border-bottom:1px solid rgba(148,163,184,0.28);font:500 11.5px/1 system-ui,-apple-system,sans-serif;direction:ltr;';
  var left = document.createElement('span');
  left.textContent = 'Antigravity Shared Chat · ' + (CFG.mode === 'interactive' ? 'Interactive' : 'Read-Only');
  var right = document.createElement('span');
  right.style.cssText = 'opacity:0.82;display:flex;gap:10px;';
  var perms = [
    'Files: ' + (CFG.allowFiles ? (CFG.allowFileWrite ? 'Read+Write' : 'Read') : 'Blocked'),
    'Cmds: ' + (CFG.allowCommands ? 'Allowed' : 'Blocked')
  ];
  if (CFG.maxViewers === 1) perms.push('1-Device Lock');
  if (CFG.oneTime) perms.push('One-Time');
  if (CFG.accountEmail) perms.push('Acct: ' + CFG.accountEmail);
  right.textContent = perms.join(' · ');
  bar.appendChild(left);
  bar.appendChild(right);
  document.body.appendChild(bar);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountBanner);
else mountBanner();
setInterval(function(){ enforceRoute(); mountBanner(); }, 1200);
})();</script>\n${buildSuiteAssetTags(share)}`;
}

function isBlockedGuestPagePath(pathname) {
    return (
        pathname.startsWith('/customizations') ||
        pathname.startsWith('/sidecars') ||
        pathname.startsWith('/feeds') ||
        pathname.startsWith('/chatski-connect') ||
        pathname.startsWith('/auth/') ||
        pathname.startsWith('/api/multi-account') ||
        pathname.startsWith('/api/experiments') ||
        pathname.startsWith('/api/usage') ||
        pathname.startsWith('/api/share')
    );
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

function closeShareSockets(sh) {
    if (!sh || !sh.wsSockets) return;
    for (const sock of sh.wsSockets) {
        try { sock.write(encodeWsFrame(0x8, Buffer.from([0x03, 0xf0]), false)); } catch (_) {}
        try { sock.destroy(); } catch (_) {}
    }
    sh.wsSockets.clear();
}

function mintLsBootstrapToken(lsAuth, options = {}) {
    if (!lsAuth || !lsAuth.port) return Promise.resolve('');
    if (typeof lsAuth.mintBootstrapToken === 'function') {
        return Promise.resolve(lsAuth.mintBootstrapToken()).then((t) => String(t || '')).catch(() => '');
    }
    if (!lsAuth.csrfToken) return Promise.resolve('');
    const upProto = options.upstreamProtocol || 'https:';
    const client = upProto === 'http:' ? http : https;
    const payload = '{}';
    return new Promise((resolve) => {
        const req = client.request({
            hostname: '127.0.0.1',
            port: lsAuth.port,
            path: '/auth/mint',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
                'x-codeium-csrf-token': lsAuth.csrfToken,
            },
            ...(upProto === 'https:' ? { rejectUnauthorized: false } : {}),
            timeout: 3000,
        }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { if (body.length < 4096) body += c; });
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(body);
                    resolve(String(parsed.bootstrapToken || parsed.token || ''));
                } catch (_) {
                    resolve('');
                }
            });
        });
        req.on('error', () => resolve(''));
        req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve(''); });
        req.write(payload);
        req.end();
    });
}

function isEntryRateLimited(remoteIp) {
    const ip = normalizeSocketIp(remoteIp) || 'unknown';
    const now = Date.now();
    const rec = _failedEntryAttempts.get(ip);
    if (!rec) return false;
    if (now >= rec.resetAt) {
        _failedEntryAttempts.delete(ip);
        return false;
    }
    return rec.count >= ENTRY_RATE_MAX_FAILS;
}

function recordEntryFailure(remoteIp) {
    const ip = normalizeSocketIp(remoteIp) || 'unknown';
    const now = Date.now();
    if (_failedEntryAttempts.size > 1000) _failedEntryAttempts.clear();
    const rec = _failedEntryAttempts.get(ip);
    if (!rec || now >= rec.resetAt) {
        _failedEntryAttempts.set(ip, { count: 1, resetAt: now + ENTRY_RATE_WINDOW_MS });
    } else {
        rec.count += 1;
    }
}

function isSameOriginGatewayRequest(req) {
    const headers = req?.headers || {};
    const secFetch = String(headers['sec-fetch-site'] || '').toLowerCase();
    if (secFetch === 'cross-site') return false;
    const origin = headers.origin || headers.Origin || '';
    const host = headers.host || headers.Host || '';
    if (origin) {
        try {
            const u = new URL(origin);
            if (!host || u.host.toLowerCase() !== String(host).toLowerCase()) return false;
        } catch (_) {
            return false;
        }
    }
    return true;
}

function isSameOriginGatewayMutationAllowed(req) {
    if (!isSameOriginGatewayRequest(req)) return false;
    const headers = req?.headers || {};
    const method = String(req?.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        const ct = String(headers['content-type'] || '').toLowerCase();
        const len = Number(headers['content-length'] || 0);
        if (len > 0 && !ct.includes('application/json') && !ct.includes('application/proto') && !ct.includes('application/connect')) {
            return false;
        }
    }
    return true;
}

function resolveAuthenticatedSession(req, socket) {
    const cookies = parseCookies(req?.headers?.cookie || '');
    const sid = cookies.agy_share_sid || '';
    const sess = sid ? _sessions.get(sid) : null;
    const share = sess ? _shares.get(sess.shareToken) : null;
    if (!sess || !share || share.revoked || (share.expiresAt > 0 && Date.now() >= share.expiresAt)) {
        return { ok: false, status: 401, error: 'Unauthorized: invalid or expired share session' };
    }
    if (!isSocketAllowedForShare(socket, share)) {
        return { ok: false, status: 403, error: 'Forbidden: network interface mismatch' };
    }
    if (share.maxViewers > 0) {
        const reqIp = normalizeSocketIp(socket?.remoteAddress);
        const reqUa = hashUserAgent(req?.headers?.['user-agent'] || '');
        if (sess.boundIp && reqIp && sess.boundIp !== reqIp) {
            return { ok: false, status: 403, error: 'Forbidden: session is locked to another device/IP' };
        }
        if (share.maxViewers === 1 && sess.uaHash && reqUa !== sess.uaHash) {
            return { ok: false, status: 403, error: 'Forbidden: session is locked to the first browser' };
        }
    }
    return { ok: true, share, session: sess };
}

function isEntryPrefetchRequest(req) {
    if (!req) return false;
    if (String(req.method || 'GET').toUpperCase() === 'HEAD') return true;
    const secPurpose = String(req.headers?.['sec-purpose'] || '').toLowerCase();
    const purpose = String(req.headers?.purpose || '').toLowerCase();
    const xMoz = String(req.headers?.['x-moz'] || '').toLowerCase();
    return secPurpose.includes('prefetch') || purpose.includes('prefetch') || xMoz.includes('prefetch');
}

function renderEntryBlockedHtml(title, msg) {
    return `<!doctype html><html><body style="font-family:system-ui;background:#0f172a;color:#e2e8f0;padding:40px;text-align:center;"><h2>${escapeHtmlText(title)}</h2><p>${escapeHtmlText(msg)}</p></body></html>`;
}

function handleGatewayRequest(req, res, options = {}) {
    pruneExpiredShares();
    const rawUrl = req.url || '/';
    const norm = normalizeGatewayUrl(rawUrl);
    if (!norm) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        return res.end('Bad Request');
    }
    const pathname = norm.pathname;
    const effectiveInputUrl = norm.normalizedRawUrl;

    if (pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'ok' }));
    }

    // 1. Entry link: GET /s/<token> -> set HttpOnly bound session cookie & redirect to /c/<cascadeId>
    if (pathname.startsWith('/s/')) {
        const remoteIp = req.socket?.remoteAddress || 'guest';
        const clientIp = normalizeSocketIp(remoteIp) || 'guest';
        if (isEntryRateLimited(remoteIp)) {
            res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '60' });
            return res.end('Too Many Requests');
        }
        const token = (pathname.slice(3).split('/')[0] || '').trim();
        const share = _shares.get(token);
        if (!share || share.revoked || (share.expiresAt > 0 && Date.now() >= share.expiresAt)) {
            recordEntryFailure(remoteIp);
            res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
            return res.end(renderEntryBlockedHtml('Share Link Expired or Revoked', 'Ask the host to generate a new Antigravity chat share link.'));
        }
        if (!isSocketAllowedForShare(req.socket, share)) {
            res.writeHead(403, { 'Content-Type': 'text/plain' });
            return res.end('Forbidden: share is restricted to a different network interface.');
        }
        // Do not let HEAD probes or browser link-prefetch burn One-Time links or claim the 1-device slot
        if (isEntryPrefetchRequest(req)) {
            res.writeHead(204, { 'Cache-Control': 'no-store' });
            return res.end();
        }
        // One-Time Entry check: once redeemed once, /s/<token> can never be redeemed again
        if (share.oneTime && share.entryConsumed) {
            logTraffic(`[SHARE_ENTRY_DENY] reason=one_time_consumed token=...${token.slice(-6)} ip=${clientIp}`);
            res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
            return res.end(renderEntryBlockedHtml('One-Time Share Link Already Used', 'This share link was configured for one-time entry and has already been opened.'));
        }

        const existingCookies = parseCookies(req.headers.cookie || '');
        const existingSid = existingCookies.agy_share_sid || '';
        const existingSess = existingSid ? _sessions.get(existingSid) : null;
        const uaHash = hashUserAgent(req.headers?.['user-agent'] || '');
        const isSameExistingViewer = Boolean(
            existingSess &&
            existingSess.shareToken === token &&
            (!existingSess.boundIp || existingSess.boundIp === clientIp) &&
            (share.maxViewers !== 1 || !existingSess.uaHash || existingSess.uaHash === uaHash)
        );

        // Device / Guest Count Lock: reject new devices once maxViewers active sessions exist
        if (share.maxViewers > 0 && share.sessions.size >= share.maxViewers && !isSameExistingViewer) {
            logTraffic(`[SHARE_ENTRY_DENY] reason=max_viewers_${share.maxViewers} token=...${token.slice(-6)} ip=${clientIp}`);
            res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
            return res.end(renderEntryBlockedHtml('Share Locked to First Device', 'This share link has already been claimed by another device and cannot be opened elsewhere.'));
        }

        let sidToSet = isSameExistingViewer ? existingSess.sessionId : '';
        if (!sidToSet) {
            sidToSet = crypto.randomBytes(24).toString('base64url');
            const sessObj = {
                sessionId: sidToSet,
                shareToken: token,
                boundIp: clientIp,
                uaHash,
                createdAt: Date.now(),
            };
            _sessions.set(sidToSet, sessObj);
            share.sessions.set(sidToSet, sessObj);
        }
        if (share.oneTime) {
            share.entryConsumed = true;
            share.entryConsumedAt = Date.now();
        }
        if (share.viewers.size < MAX_VIEWERS_PER_SHARE) {
            share.viewers.add(clientIp);
        }
        const dest = share.scope === 'full'
            ? (share.cascadeId ? `/c/${encodeURIComponent(share.cascadeId)}` : '/')
            : `/c/${encodeURIComponent(share.cascadeId)}`;
        const finishRedirect = (bootTok) => {
            const loc = (share.scope === 'full' && bootTok) ? `${dest}#t=${encodeURIComponent(bootTok)}` : dest;
            res.writeHead(302, {
                'Set-Cookie': `agy_share_sid=${encodeURIComponent(sidToSet)}; Path=/; HttpOnly; SameSite=Lax`,
                'Location': loc,
                'Cache-Control': 'no-store',
                'Referrer-Policy': 'no-referrer',
            });
            res.end();
        };
        if (share.scope === 'full') {
            const lsAuth = options.lsAuthOverride || getLanguageServerAuth();
            void mintLsBootstrapToken(lsAuth, options).then(finishRedirect);
            return;
        }
        return finishRedirect('');
    }

    // 2. Authenticate bound session cookie on all subsequent requests (strictly cookie-only, no URL query token)
    const authSess = resolveAuthenticatedSession(req, req.socket);
    if (!authSess.ok) {
        res.writeHead(authSess.status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: authSess.error }));
    }
    const share = authSess.share;

    // Enforce same-origin check on all state-changing requests (CSRF protection)
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
        if (!isSameOriginGatewayMutationAllowed(req)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden cross-origin request on share gateway' }));
        }
    }

    // 2b. Serve authenticated Suite patch assets (RTL for all; Multi-Account & Experiments UI for Full Access only)
    if (pathname.startsWith('/_suite/')) {
        return serveSuiteAsset(pathname, share, res);
    }

    const isRpc = CONNECT_RPC_PATH_RE.test(pathname);

    // 3. Route enforcement (Full Access allows all LS routes + authenticated local router API; Single Chat locks strictly to 1 chat)
    if (share.scope === 'full') {
        if (pathname.startsWith('/auth/mint') || pathname.startsWith('/api/share')) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden route on share gateway' }));
        }
        if (pathname.startsWith('/api/multi-account') || pathname.startsWith('/api/usage') || pathname.startsWith('/api/experiments')) {
            if (!isSameOriginGatewayMutationAllowed(req)) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Forbidden cross-origin request on local router proxy' }));
            }
            return proxyToLocalRouter(req, res, effectiveInputUrl);
        }
    } else {
        if (isBlockedGuestPagePath(pathname)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden route in guest share session' }));
        }
        if (req.method !== 'GET' && req.method !== 'HEAD' && !isRpc) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden non-RPC method in guest share session' }));
        }
        if (pathname.startsWith('/c/') || pathname.startsWith('/chat/')) {
            const prefixLen = pathname.startsWith('/c/') ? 3 : 6;
            const requestedId = (pathname.slice(prefixLen).split('/')[0] || '');
            if (requestedId && requestedId !== share.cascadeId) {
                res.writeHead(403, { 'Content-Type': 'text/plain' });
                return res.end('Forbidden: access is restricted to the shared conversation only.');
            }
        }
    }

    const lsAuth = options.lsAuthOverride || getLanguageServerAuth();
    if (!lsAuth || !lsAuth.port) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Antigravity Language Server is not running' }));
    }
    const bodyChunks = [];
    let bodyBytes = 0;
    let aborted = false;

    req.on('data', (c) => {
        if (aborted) return;
        bodyBytes += c.length;
        if (bodyBytes > MAX_RPC_BODY_BYTES) {
            aborted = true;
            if (!res.headersSent) {
                res.writeHead(413, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Payload too large' }));
            }
            req.destroy();
            return;
        }
        bodyChunks.push(c);
    });

    req.on('end', () => {
        if (aborted) return;
        const bodyBuf = Buffer.concat(bodyChunks);

        let rpcDecision = null;
        if (isRpc) {
            rpcDecision = evaluateRpcPermission(pathname, bodyBuf, share);
            if (!rpcDecision.allowed) {
                logTraffic(`[SHARE_BLOCK] token=...${share.token.slice(-6)} path=${pathname} reason=${rpcDecision.reason}`);
                res.writeHead(rpcDecision.status || 403, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ code: 'permission_denied', message: `Blocked by share policy (${rpcDecision.reason})` }));
            }
            if (rpcDecision.emptySafeResponse) {
                const ct = String(req.headers['content-type'] || '').toLowerCase();
                if (ct.includes('json')) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end('{}');
                }
                res.writeHead(200, { 'Content-Type': 'application/proto' });
                return res.end(Buffer.alloc(0));
            }
        }

        const upProto = options.upstreamProtocol || 'https:';
        const upClient = upProto === 'http:' ? http : https;
        const upHeaders = { ...req.headers };
        upHeaders.host = `127.0.0.1:${lsAuth.port}`;
        upHeaders.origin = `${upProto}//127.0.0.1:${lsAuth.port}`;
        delete upHeaders.cookie;
        delete upHeaders.referer;
        delete upHeaders['accept-encoding']; // Simplify HTML injection & JSON filtering
        const incomingCsrf = String(req.headers['x-codeium-csrf-token'] || '');
        if (share.scope === 'full' && incomingCsrf && incomingCsrf !== 'guest-proxy-session') {
            upHeaders['x-codeium-csrf-token'] = incomingCsrf;
        } else if (lsAuth.csrfToken) {
            upHeaders['x-codeium-csrf-token'] = lsAuth.csrfToken;
        }
        const isSpaPageRoute = req.method === 'GET' && !isRpc && (
            pathname.startsWith('/c/') ||
            pathname.startsWith('/chat/') ||
            pathname.startsWith('/view/') ||
            pathname.startsWith('/settings') ||
            pathname.startsWith('/customizations') ||
            pathname.startsWith('/sidecars') ||
            pathname.startsWith('/feeds') ||
            pathname.startsWith('/forked/')
        ) && !/\.[a-z0-9]{2,6}$/i.test(pathname);
        const effectiveRawUrl = isSpaPageRoute ? '/' : effectiveInputUrl;
        const upPath = lsAuth.csrfToken && effectiveRawUrl.includes('guest-proxy-session')
            ? effectiveRawUrl.replace(/guest-proxy-session/g, encodeURIComponent(lsAuth.csrfToken))
            : effectiveRawUrl;
        if (bodyBuf.length > 0) {
            upHeaders['content-length'] = bodyBuf.length;
        } else {
            delete upHeaders['content-length'];
        }
        delete upHeaders['transfer-encoding'];

        const upOpts = {
            hostname: '127.0.0.1',
            port: lsAuth.port,
            path: upPath,
            method: req.method,
            headers: upHeaders,
            // Safe strictly because hostname is pinned to loopback 127.0.0.1
            ...(upProto === 'https:' ? { rejectUnauthorized: false } : {}),
        };

        const upReq = upClient.request(upOpts, (upRes) => {
            const ct = String(upRes.headers['content-type'] || '').toLowerCase();
            const isHtml = ct.includes('text/html');
            const needsFilterList = Boolean(rpcDecision && rpcDecision.filterList);
            const needsFilterSummaries = Boolean(rpcDecision && rpcDecision.filterSummaries);

            if (isHtml || needsFilterList || needsFilterSummaries) {
                const chunks = [];
                upRes.on('data', (c) => chunks.push(c));
                upRes.on('end', () => {
                    let payloadBuf = Buffer.concat(chunks);
                    const resHeaders = { ...upRes.headers };
                    delete resHeaders['content-encoding'];
                    delete resHeaders['transfer-encoding'];
                    delete resHeaders['set-cookie'];
                    delete resHeaders['content-security-policy'];
                    delete resHeaders['cross-origin-opener-policy'];

                    if (isHtml) {
                        resHeaders['x-frame-options'] = 'SAMEORIGIN';
                        resHeaders['x-content-type-options'] = 'nosniff';
                        resHeaders['referrer-policy'] = 'no-referrer';
                        let html = sanitizeHtmlHeadForBrowser(payloadBuf.toString('utf8'), share);
                        const inject = buildGuestInjectScript(share);
                        if (html.includes('</head>')) html = html.replace('</head>', inject + '\n</head>');
                        else html = inject + '\n' + html;
                        payloadBuf = Buffer.from(html, 'utf8');
                    } else if (needsFilterList) {
                        if (ct.includes('json')) {
                            payloadBuf = Buffer.from(filterTrajectoriesJson(payloadBuf.toString('utf8'), share.cascadeId), 'utf8');
                        } else {
                            // Never leak binary protobuf list of other conversations
                            payloadBuf = Buffer.alloc(0);
                        }
                    } else if (needsFilterSummaries) {
                        if (ct.includes('json')) {
                            payloadBuf = Buffer.from(filterSummariesJson(payloadBuf.toString('utf8'), share.cascadeId, Boolean(share.allowFiles)), 'utf8');
                        } else {
                            payloadBuf = Buffer.alloc(0);
                        }
                    }

                    resHeaders['content-length'] = payloadBuf.length;
                    if (!res.headersSent) {
                        res.writeHead(upRes.statusCode || 200, resHeaders);
                        res.end(payloadBuf);
                    }
                });
                upRes.on('error', () => {
                    if (!res.headersSent) {
                        res.writeHead(502, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: 'Upstream response error' }));
                    }
                });
                return;
            }

            const resHeaders = { ...upRes.headers };
            delete resHeaders['set-cookie'];
            delete resHeaders['connection'];
            delete resHeaders['keep-alive'];
            if (!res.headersSent) {
                res.writeHead(upRes.statusCode || 200, resHeaders);
            }
            upRes.pipe(res);
            upRes.on('error', () => {
                if (!res.destroyed) res.destroy();
            });
        });

        upReq.on('error', (err) => {
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err && err.message ? err.message : 'Upstream LS error' }));
            }
        });

        res.on('close', () => {
            if (!res.writableEnded) upReq.destroy();
        });

        if (bodyBuf.length > 0) upReq.write(bodyBuf);
        upReq.end();
    });
}

function handleGatewayUpgrade(req, socket, head, options = {}) {
    pruneExpiredShares();
    const norm = normalizeGatewayUrl(req.url || '/');
    if (!norm) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }
    const authSess = resolveAuthenticatedSession(req, socket);
    if (!authSess.ok) {
        socket.write(`HTTP/1.1 ${authSess.status === 401 ? '401 Unauthorized' : '403 Forbidden'}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
    }
    const share = authSess.share;
    // Cross-Site WebSocket Hijacking (CSWSH) protection: require matching Origin / non-cross-site
    if (!isSameOriginGatewayRequest(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }
    const lsAuth = options.lsAuthOverride || getLanguageServerAuth();
    if (!lsAuth || !lsAuth.port) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }

    // Route ConnectRPC WebSocket (/connect-websocket) through the RFC 6455 JSON RPC firewall proxy
    // for BOTH Single-Chat Guest (full RPC/UUID isolation over 1 multiplexed WS, preventing HTTP/1.1
    // 6-connection pool starvation) AND Full Access (ensuring valid server-side CSRF injection even
    // after browser refresh or mixed tabs, plus instant socket termination on revoke).
    if (norm.pathname === '/connect-websocket') {
        proxyFirewalledWebSocket({
            req,
            clientSocket: socket,
            head,
            lsAuth,
            share,
            options,
            evaluateRpcPermission,
            filterTrajectoriesObj,
            filterSummariesObj,
            logTraffic,
        });
        return;
    }

    // Non-RPC WebSockets (e.g. /voice/ws) are blocked in Single-Chat Guest sessions
    if (share.scope !== 'full') {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }

    if (share.wsSockets) share.wsSockets.add(socket);

    const upProto = options.upstreamProtocol || 'https:';
    const rawUrl = norm.normalizedRawUrl || '/';
    const upPath = lsAuth.csrfToken && rawUrl.includes('guest-proxy-session')
        ? rawUrl.replace(/guest-proxy-session/g, encodeURIComponent(lsAuth.csrfToken))
        : rawUrl;

    const upSock = upProto === 'http:'
        ? net.connect({ host: '127.0.0.1', port: lsAuth.port })
        : tls.connect({ host: '127.0.0.1', port: lsAuth.port, rejectUnauthorized: false });

    const onConnect = () => {
        const lines = [`GET ${upPath} HTTP/1.1`];
        for (const [k, v] of Object.entries(req.headers || {})) {
            const lk = k.toLowerCase();
            if (lk === 'host' || lk === 'origin' || lk === 'cookie' || lk === 'x-codeium-csrf-token') continue;
            if (Array.isArray(v)) {
                for (const item of v) lines.push(`${k}: ${String(item).replace(/[\r\n\0]/g, '')}`);
            } else if (v !== undefined) {
                lines.push(`${k}: ${String(v).replace(/[\r\n\0]/g, '')}`);
            }
        }
        lines.push(`Host: 127.0.0.1:${lsAuth.port}`);
        lines.push(`Origin: ${upProto}//127.0.0.1:${lsAuth.port}`);
        if (lsAuth.csrfToken) lines.push(`x-codeium-csrf-token: ${lsAuth.csrfToken}`);
        lines.push('', '');
        upSock.write(lines.join('\r\n'));
        if (head && head.length > 0) upSock.write(head);
        socket.pipe(upSock);
        upSock.pipe(socket);
    };

    if (upProto === 'http:') upSock.once('connect', onConnect);
    else upSock.once('secureConnect', onConnect);

    const onSockEnd = () => {
        if (share.wsSockets) share.wsSockets.delete(socket);
        try { upSock.destroy(); } catch (_) {}
    };
    const onUpEnd = () => {
        if (share.wsSockets) share.wsSockets.delete(socket);
        try { socket.destroy(); } catch (_) {}
    };
    upSock.on('error', onUpEnd);
    socket.on('error', onSockEnd);
    socket.on('close', onSockEnd);
    upSock.on('close', onUpEnd);
}

function ensureShareGatewayRunning(port = DEFAULT_SHARE_PORT, options = {}) {
    if (_gatewayServer && !options.allowNewInstance) {
        return { server: _gatewayServer, port: _gatewayPort };
    }
    const srv = http.createServer((req, res) => handleGatewayRequest(req, res, options));
    srv.on('upgrade', (req, socket, head) => handleGatewayUpgrade(req, socket, head, options));
    srv.on('connection', (sock) => {
        _activeSockets.add(sock);
        sock.on('close', () => _activeSockets.delete(sock));
    });
    srv.on('error', (err) => {
        logTraffic(`[SHARE_GW] Server error: ${err && err.message ? err.message : String(err)}`);
    });
    const host = options.host || process.env.ANTIGRAVITY_SHARE_HOST || '0.0.0.0';
    srv.listen(port, host, () => {
        const addr = srv.address();
        const actualPort = addr && typeof addr === 'object' ? addr.port : port;
        if (!options.allowNewInstance) _gatewayPort = actualPort;
        logTraffic(`[SHARE_GW] LAN Share Gateway listening on ${host}:${actualPort}`);
    });
    if (!options.allowNewInstance) {
        _gatewayServer = srv;
        _gatewayPort = port;
    }
    return { server: srv, port };
}

function stopShareGateway() {
    if (!_gatewayServer) return false;
    const srv = _gatewayServer;
    _gatewayServer = null;
    for (const sock of _activeSockets) {
        try { sock.destroy(); } catch (_) {}
    }
    _activeSockets.clear();
    try { srv.close(); } catch (_) {}
    logTraffic('[SHARE_GW] LAN Share Gateway stopped (no active shares)');
    return true;
}

function createShare(params = {}, options = {}) {
    pruneExpiredShares();
    const scope = params.scope === 'full' ? 'full' : 'chat';
    const cascadeId = String(params.cascadeId || '').trim();
    if (scope === 'chat' && !isValidCascadeId(cascadeId)) {
        return { ok: false, error: 'Valid cascadeId is required for Single Chat share' };
    }
    if (scope === 'full' && cascadeId && !isValidCascadeId(cascadeId)) {
        return { ok: false, error: 'Invalid cascadeId' };
    }
    const mode = scope === 'full' ? 'interactive' : (params.mode === 'readonly' ? 'readonly' : 'interactive');
    const allowFiles = scope === 'full' ? true : (params.allowFiles !== undefined ? Boolean(params.allowFiles) : true);
    const allowFileWrite = scope === 'full' ? true : (Boolean(params.allowFileWrite) && allowFiles && mode === 'interactive');
    const allowCommands = scope === 'full' ? true : (Boolean(params.allowCommands) && mode === 'interactive');
    const accountEmail = (typeof params.accountEmail === 'string' && isValidEmailIdentifier(params.accountEmail.trim()))
        ? params.accountEmail.trim()
        : '';
    const ttlMinutes = Math.max(0, Math.min(10080, Number(params.ttlMinutes ?? 60) || 0));
    const lanIps = getLanAddresses();
    const requestedIp = typeof params.lanIp === 'string' ? params.lanIp.trim() : '';
    const lanIp = (requestedIp === '0.0.0.0' || (requestedIp && lanIps.includes(requestedIp)))
        ? requestedIp
        : (lanIps.find((ip) => ip !== '0.0.0.0') || '127.0.0.1');

    const rawMaxViewers = params.maxViewers !== undefined ? Number(params.maxViewers) : (params.lockFirstDevice ? 1 : 0);
    const maxViewers = Number.isFinite(rawMaxViewers) ? Math.max(0, Math.min(100, Math.round(rawMaxViewers))) : 0;
    const oneTime = Boolean(params.oneTime);

    const token = crypto.randomBytes(24).toString('base64url');
    const now = Date.now();
    const share = {
        token,
        scope,
        cascadeId,
        title: scope === 'full'
            ? (normalizeShareTitle(params.title, 'full', '') || 'Full Access (Personal Browser)')
            : normalizeShareTitle(params.title, 'chat', cascadeId),
        mode,
        allowFiles,
        allowFileWrite,
        allowCommands,
        accountEmail,
        lanIp,
        maxViewers,
        oneTime,
        entryConsumed: false,
        entryConsumedAt: 0,
        createdAt: now,
        expiresAt: ttlMinutes > 0 ? now + ttlMinutes * 60000 : 0,
        revoked: false,
        viewers: new Set(),
        sessions: new Map(),
        wsSockets: new Set(),
    };
    _shares.set(token, share);

    if (!options.skipServerStart) {
        ensureShareGatewayRunning(options.port || DEFAULT_SHARE_PORT, options);
    }
    logTraffic(`[SHARE_CREATE] scope=${scope} cascade=${cascadeId || 'all'} mode=${mode} files=${allowFiles} write=${allowFileWrite} cmds=${allowCommands} acct=${accountEmail || 'inherit'} ip=${lanIp} maxV=${maxViewers} oneTime=${oneTime}`);
    return { ok: true, share: sanitizeShareForClient(share) };
}

function updateShare(token, patch = {}) {
    pruneExpiredShares();
    const sh = _shares.get(String(token || '').trim());
    if (!sh || sh.revoked) return { ok: false, error: 'Share not found' };
    const prevMode = sh.mode;
    const prevFiles = sh.allowFiles;
    const prevWrite = sh.allowFileWrite;
    const prevCmds = sh.allowCommands;
    if (patch.mode === 'readonly' || patch.mode === 'interactive') sh.mode = patch.mode;
    if (typeof patch.allowFiles === 'boolean') sh.allowFiles = patch.allowFiles;
    if (typeof patch.allowFileWrite === 'boolean') sh.allowFileWrite = patch.allowFileWrite;
    if (typeof patch.allowCommands === 'boolean') sh.allowCommands = patch.allowCommands;
    if (sh.mode === 'readonly') {
        sh.allowFileWrite = false;
        sh.allowCommands = false;
    }
    if (!sh.allowFiles) sh.allowFileWrite = false;
    if (typeof patch.accountEmail === 'string') {
        const trimmed = patch.accountEmail.trim();
        sh.accountEmail = trimmed && isValidEmailIdentifier(trimmed) ? trimmed : '';
    }
    if (typeof patch.oneTime === 'boolean') {
        sh.oneTime = patch.oneTime;
    }
    if (patch.resetLock === true) {
        deleteShareSessions(sh);
        if (sh.viewers) sh.viewers.clear();
        sh.entryConsumed = false;
        sh.entryConsumedAt = 0;
        closeShareSockets(sh);
    }
    let viewersEvicted = false;
    if (patch.maxViewers !== undefined) {
        const mv = Number(patch.maxViewers);
        if (Number.isFinite(mv)) {
            sh.maxViewers = Math.max(0, Math.min(100, Math.round(mv)));
            if (sh.maxViewers > 0 && sh.sessions.size > sh.maxViewers) {
                const keep = Array.from(sh.sessions.entries()).slice(0, sh.maxViewers);
                const keepSet = new Set(keep.map(([k]) => k));
                for (const sid of Array.from(sh.sessions.keys())) {
                    if (!keepSet.has(sid)) {
                        sh.sessions.delete(sid);
                        _sessions.delete(sid);
                        viewersEvicted = true;
                    }
                }
            }
        }
    }
    const downgraded = (
        viewersEvicted ||
        (prevMode === 'interactive' && sh.mode === 'readonly') ||
        (prevFiles && !sh.allowFiles) ||
        (prevWrite && !sh.allowFileWrite) ||
        (prevCmds && !sh.allowCommands)
    );
    if (downgraded) {
        // Force active streaming RPCs (e.g. terminal / file watchers) to reconnect under the stricter policy
        closeShareSockets(sh);
    }
    logTraffic(`[SHARE_UPDATE] token=...${sh.token.slice(-6)} mode=${sh.mode} files=${sh.allowFiles} write=${sh.allowFileWrite} cmds=${sh.allowCommands} acct=${sh.accountEmail || 'inherit'} maxV=${sh.maxViewers} oneTime=${sh.oneTime}`);
    return { ok: true, share: sanitizeShareForClient(sh) };
}

function revokeShare(token) {
    const t = String(token || '').trim();
    const sh = _shares.get(t);
    if (!sh) return { ok: false, error: 'Share not found' };
    sh.revoked = true;
    closeShareSockets(sh);
    deleteShareSessions(sh);
    _shares.delete(t);
    logTraffic(`[SHARE_REVOKE] cascade=${sh.cascadeId} token=...${t.slice(-6)}`);
    if (_shares.size === 0) stopShareGateway();
    return { ok: true, revoked: true, activeCount: _shares.size };
}

function listShares(cascadeIdFilter = '') {
    pruneExpiredShares();
    const out = [];
    for (const sh of _shares.values()) {
        if (cascadeIdFilter && sh.cascadeId !== cascadeIdFilter) continue;
        out.push(sanitizeShareForClient(sh));
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    const lsAuth = getLanguageServerAuth();
    const lanInterfaces = getLanInterfaces();
    return {
        ok: true,
        shares: out,
        lanIps: lanInterfaces.map((x) => x.ip),
        lanInterfaces,
        port: _gatewayPort || DEFAULT_SHARE_PORT,
        running: Boolean(_gatewayServer),
        lsConnected: Boolean(lsAuth && lsAuth.port > 0),
    };
}

function clearAllSharesForTest() {
    for (const sh of _shares.values()) closeShareSockets(sh);
    _shares.clear();
    _sessions.clear();
    _failedEntryAttempts.clear();
    stopShareGateway();
}

module.exports = {
    DEFAULT_SHARE_PORT,
    setLanguageServerAuthProvider,
    getLanguageServerAuth,
    getLanInterfaces,
    getLanAddresses,
    evaluateRpcPermission,
    getShareAccountOverride,
    ensureShareGatewayRunning,
    stopShareGateway,
    createShare,
    updateShare,
    revokeShare,
    listShares,
    clearAllSharesForTest,
    handleGatewayRequest,
};

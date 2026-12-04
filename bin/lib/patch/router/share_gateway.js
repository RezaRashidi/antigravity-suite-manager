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
const { logTraffic, requireParentCompat } = require('./bindings.js');
const { isValidEmailIdentifier } = require('./accounts.js');
const { proxyFirewalledWebSocket, encodeWsFrame } = require('./ws_proxy.js');

const DEFAULT_CHAT_PORT = Number(
    process.env.ANTIGRAVITY_SHARE_CHAT_PORT ||
    process.env.ANTIGRAVITY_SHARE_PORT ||
    ((Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999) + 1000)
) || 42999;
const DEFAULT_FULL_PORT = Number(process.env.ANTIGRAVITY_SHARE_FULL_PORT || (DEFAULT_CHAT_PORT + 1)) || 43000;
const DEFAULT_SERVER_PORT = Number(process.env.ANTIGRAVITY_SERVER_PORT || (DEFAULT_CHAT_PORT + 2)) || 43001;
const DEFAULT_SHARE_PORT = DEFAULT_CHAT_PORT;
const MAX_RPC_BODY_BYTES = 16 * 1024 * 1024;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const _shares = new Map(); // token -> share record
const _sessions = new Map(); // sessionId -> { sessionId, shareToken, boundIp, uaHash, uaLabel, createdAt, lastIp, lastSeenAt, httpActiveUntil }
const _serverSessions = new Map(); // serverSid -> { sessionId, username, boundIp, uaHash, uaLabel, createdAt, expiresAt, lastIp, lastSeenAt, httpActiveUntil, wsSockets }
const _loginFailures = new Map(); // key ('ip:...' | 'user:...') -> { count, lockUntil, resetAt }
const _activeSockets = new Set();
const _extraServers = new Set();
const _liveConnMeta = new Map(); // socket -> { ip, ua, connectedAt, shareToken, sessionId, isServerSession }
const _shareHistory = []; // chronological audit events (capped at MAX_HISTORY_ENTRIES)
const _failedEntryAttempts = new Map(); // remoteIp -> { count, resetAt }
const MAX_VIEWERS_PER_SHARE = 500;
const MAX_HISTORY_ENTRIES = 300;
const ACTIVE_CONN_HTTP_WINDOW_MS = 35000;
const ENTRY_RATE_WINDOW_MS = 60000;
const ENTRY_RATE_MAX_FAILS = 25;
const SERVER_LOGIN_WINDOW_MS = 10 * 60 * 1000;
const SERVER_LOGIN_MAX_FAILS = 8;

function isTestRuntime() {
    return process.env.ANTIGRAVITY_TEST === '1' ||
        process.env.NODE_ENV === 'test' ||
        Boolean(process.env.NODE_TEST_CONTEXT);
}

function sessionKeyOf(sid) {
    if (!sid) return '';
    return crypto.createHash('sha256').update(String(sid)).digest('hex').slice(0, 12);
}

function tokenHint(tok) {
    const s = String(tok || '');
    return s.length > 8 ? `...${s.slice(-6)}` : s;
}

function summarizeUserAgent(ua) {
    const s = String(ua || '').trim();
    if (!s) return 'Unknown client';
    let browser = 'Browser';
    if (/Electron\//i.test(s)) browser = 'Electron';
    else if (/Edg\//i.test(s)) browser = 'Edge';
    else if (/Firefox\//i.test(s)) browser = 'Firefox';
    else if (/Chrome\//i.test(s) && !/Edg\//i.test(s)) browser = 'Chrome';
    else if (/Safari\//i.test(s) && !/Chrome\//i.test(s)) browser = 'Safari';
    else if (/curl\//i.test(s)) browser = 'curl';
    else if (/node|undici/i.test(s)) browser = 'HTTP Client';
    let osName = '';
    if (/Android/i.test(s)) osName = 'Android';
    else if (/iPhone|iPad|iOS/i.test(s)) osName = 'iOS';
    else if (/Windows/i.test(s)) osName = 'Windows';
    else if (/Mac OS X|Macintosh/i.test(s)) osName = 'macOS';
    else if (/Linux|X11/i.test(s)) osName = 'Linux';
    return osName ? `${browser} / ${osName}` : browser;
}

function formatDomainPublicUrl(domain) {
    const dom = normalizeServerDomain(domain);
    if (!dom) return '';
    const hostOnly = extractHostname(dom);
    const proto = (hostOnly === 'localhost' || hostOnly === '127.0.0.1' || hostOnly === '::1') ? 'http' : 'https';
    return `${proto}://${dom}`;
}

function recordShareHistoryEvent(evt = {}, options = {}) {
    const ts = Number(evt.ts || Date.now());
    const type = String(evt.type || 'info');
    const targetType = evt.targetType === 'server' ? 'server' : 'share';
    const tokenHintVal = String(evt.tokenHint || '');
    const sessionKey = String(evt.sessionKey || '');
    const ip = String(evt.ip || '');
    if (type === 'connected') {
        for (let i = _shareHistory.length - 1; i >= 0 && i >= _shareHistory.length - 25; i--) {
            const prev = _shareHistory[i];
            if (ts - prev.ts > 60000) break;
            if (
                prev.type === 'connected' &&
                prev.targetType === targetType &&
                prev.tokenHint === tokenHintVal &&
                prev.sessionKey === sessionKey &&
                prev.ip === ip
            ) {
                return false;
            }
        }
    }
    _shareHistory.push({
        id: crypto.randomBytes(8).toString('hex'),
        ts,
        type,
        targetType,
        scope: String(evt.scope || (targetType === 'server' ? 'server' : 'chat')),
        tokenHint: tokenHintVal,
        sessionKey,
        cascadeId: String(evt.cascadeId || ''),
        title: String(evt.title || ''),
        ip,
        ua: String(evt.ua || ''),
        username: String(evt.username || ''),
        expiresAt: Number(evt.expiresAt || 0),
        details: String(evt.details || ''),
    });
    if (_shareHistory.length > MAX_HISTORY_ENTRIES) {
        _shareHistory.splice(0, _shareHistory.length - MAX_HISTORY_ENTRIES);
    }
    if (!options.deferPersist) persistSharesSync(options);
    return true;
}

function getShareHistory(limit = 200) {
    const lim = Math.max(1, Math.min(MAX_HISTORY_ENTRIES, Number(limit || 200)));
    return _shareHistory.slice(-lim).reverse();
}
let _gatewayServer = null;
let _gatewayPort = DEFAULT_CHAT_PORT;
let _gatewayHost = '0.0.0.0';
let _modePorts = {
    chat: DEFAULT_CHAT_PORT,
    full: DEFAULT_FULL_PORT,
    server: DEFAULT_SERVER_PORT,
};
const _modeGateways = new Map(); // 'chat' | 'full' | 'server' -> { server, port, host, sockets }
let _lsAuthProvider = null;
let _bridgeLsAuth = null; // { port, csrfToken, pid, updatedAt }
let _sharesLoaded = false;
let _serverConfigLoaded = false;
let _activeSharesFile = '';
let _activeServerConfigFile = '';

function normalizeModePort(raw, fallback) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.max(1024, Math.min(65535, Math.round(n)));
}

function defaultPortForScope(scope) {
    if (scope === 'full') return DEFAULT_FULL_PORT;
    if (scope === 'server') return DEFAULT_SERVER_PORT;
    return DEFAULT_CHAT_PORT;
}

function countSharesByScope() {
    let chat = 0;
    let full = 0;
    for (const sh of _shares.values()) {
        if (!sh || sh.revoked) continue;
        if (sh.scope === 'full') full += 1;
        else chat += 1;
    }
    return { chat, full };
}

function defaultServerConfig() {
    return {
        enabled: false,
        username: 'admin',
        passwordSalt: '',
        passwordHash: '',
        domain: '',
        bindIp: '0.0.0.0',
        port: DEFAULT_SERVER_PORT,
        ttlMinutes: 720,
        trustProxy: true,
        strictDomainOnly: false,
        lockFirstDevice: false,
        updatedAt: 0,
    };
}
let _serverConfig = defaultServerConfig();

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

function setBridgeLsAuth(info) {
    if (!info || typeof info !== 'object') return false;
    const port = Number(info.port || 0);
    const csrfToken = String(info.csrfToken || '').trim();
    const pid = Number(info.pid || 0);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !csrfToken) return false;
    _bridgeLsAuth = { port, csrfToken, pid: Number.isInteger(pid) && pid > 0 ? pid : 0, updatedAt: Date.now() };
    return true;
}

function isPidAlive(pid) {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return true;
    try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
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
    if (_bridgeLsAuth && _bridgeLsAuth.port > 0) {
        if (isPidAlive(_bridgeLsAuth.pid)) {
            return { port: _bridgeLsAuth.port, csrfToken: _bridgeLsAuth.csrfToken, mintBootstrapToken: null };
        }
        _bridgeLsAuth = null;
    }
    try {
        const tel = require('./telemetry.js');
        if (tel && typeof tel.findLanguageServerInfo === 'function') {
            const info = tel.findLanguageServerInfo();
            if (info && Array.isArray(info.ports) && info.ports.length && info.csrf) {
                return { port: Number(info.ports[0]) || 0, csrfToken: info.csrf, mintBootstrapToken: null };
            }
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
        unique.push({ ip: '127.0.0.1', iface: 'lo', kind: 'local', priority: 4, label: '127.0.0.1 (lo · Nginx / Loopback Only)' });
    } else {
        for (const item of unique) {
            if (item.ip === '127.0.0.1') item.label = '127.0.0.1 (lo · Nginx / Loopback Only)';
        }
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

function resolveSharesFilePath(options = {}) {
    if (typeof options.sharesFile === 'string') return options.sharesFile;
    if (_activeSharesFile) return _activeSharesFile;
    if (process.env.ANTIGRAVITY_SHARES_FILE) return process.env.ANTIGRAVITY_SHARES_FILE;
    if (
        options.persist === false ||
        process.env.ANTIGRAVITY_SHARE_PERSIST === '0' ||
        process.env.ANTIGRAVITY_TEST === '1' ||
        process.env.NODE_ENV === 'test' ||
        process.env.NODE_TEST_CONTEXT
    ) {
        return '';
    }
    const rh = process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS === '1'
        ? os.homedir()
        : (process.env.REAL_HOME || os.homedir());
    return path.join(rh, '.config', 'antigravity', 'shares.json');
}

function serializeShareRecord(sh) {
    return {
        token: sh.token,
        scope: sh.scope || 'chat',
        cascadeId: sh.cascadeId || '',
        title: sh.title || '',
        mode: sh.mode,
        allowFiles: Boolean(sh.allowFiles),
        allowFileWrite: Boolean(sh.allowFileWrite),
        allowCommands: Boolean(sh.allowCommands),
        allowShare: Boolean(sh.allowShare),
        accountEmail: sh.accountEmail || '',
        lanIp: sh.lanIp || '127.0.0.1',
        useDomain: Boolean(sh.useDomain),
        maxViewers: Number(sh.maxViewers || 0),
        oneTime: Boolean(sh.oneTime),
        entryConsumed: Boolean(sh.entryConsumed),
        entryConsumedAt: Number(sh.entryConsumedAt || 0),
        createdAt: Number(sh.createdAt || Date.now()),
        expiresAt: Number(sh.expiresAt || 0),
        lastIp: String(sh.lastIp || ''),
        lastActivityAt: Number(sh.lastActivityAt || 0),
        viewers: Array.from(sh.viewers || []),
        sessions: Array.from((sh.sessions instanceof Map ? sh.sessions : new Map()).values()).map((s) => ({
            sessionId: s.sessionId,
            shareToken: sh.token,
            boundIp: s.boundIp || '',
            uaHash: s.uaHash || '',
            uaLabel: s.uaLabel || '',
            lastIp: s.lastIp || s.boundIp || '',
            lastSeenAt: Number(s.lastSeenAt || s.createdAt || Date.now()),
            createdAt: Number(s.createdAt || Date.now()),
        })),
    };
}

function persistSharesSync(options = {}) {
    const fp = resolveSharesFilePath(options);
    if (!fp) return;
    try {
        const dir = path.dirname(fp);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const payload = {
            version: 1,
            port: _modePorts.chat,
            ports: { ..._modePorts },
            shares: Array.from(_shares.values()).filter((s) => !s.revoked).map(serializeShareRecord),
            history: _shareHistory.slice(-MAX_HISTORY_ENTRIES),
        };
        const tmp = `${fp}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, fp);
    } catch (_) {}
}

function resolveServerConfigFilePath(options = {}) {
    if (typeof options.serverConfigFile === 'string') return options.serverConfigFile;
    if (_activeServerConfigFile) return _activeServerConfigFile;
    if (_activeSharesFile && !options.serverConfigFile) return '';
    if (process.env.ANTIGRAVITY_SERVER_CONFIG_FILE) return process.env.ANTIGRAVITY_SERVER_CONFIG_FILE;
    if (
        options.persist === false ||
        process.env.ANTIGRAVITY_SHARE_PERSIST === '0' ||
        process.env.ANTIGRAVITY_TEST === '1' ||
        process.env.NODE_ENV === 'test' ||
        process.env.NODE_TEST_CONTEXT
    ) {
        return '';
    }
    const rh = process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS === '1'
        ? os.homedir()
        : (process.env.REAL_HOME || os.homedir());
    return path.join(rh, '.config', 'antigravity', 'server_config.json');
}

function normalizeServerDomain(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    s = s.replace(/^https?:\/\//i, '');
    s = s.split('/')[0].split('?')[0].split('#')[0].trim().toLowerCase();
    if (!s || s.length > 253 || /[\s@\0\r\n\\]/.test(s)) return '';
    if (!/^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.test(s)) return '';
    return s;
}

function extractHostname(hostStr) {
    const s = String(hostStr || '').trim().toLowerCase();
    if (!s) return '';
    if (s.startsWith('[')) {
        const end = s.indexOf(']');
        return end !== -1 ? s.slice(1, end) : s;
    }
    const idx = s.lastIndexOf(':');
    if (idx !== -1 && /^\d+$/.test(s.slice(idx + 1))) {
        return s.slice(0, idx);
    }
    return s;
}

function hashServerPassword(password, saltHex) {
    const salt = saltHex || crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(String(password || ''), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
    return { salt, hash };
}

function verifyServerPassword(password, saltHex, expectedHashHex) {
    if (!password || !saltHex || !expectedHashHex) return false;
    try {
        const actual = Buffer.from(crypto.scryptSync(String(password), String(saltHex), 64, { N: 16384, r: 8, p: 1 }).toString('hex'), 'hex');
        const expected = Buffer.from(String(expectedHashHex), 'hex');
        if (!actual.length || actual.length !== expected.length) return false;
        return crypto.timingSafeEqual(actual, expected);
    } catch (_) {
        return false;
    }
}

function safeTimingEqual(a, b) {
    const ba = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (!ba.length || ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function persistServerConfigSync(options = {}) {
    const fp = resolveServerConfigFilePath(options);
    if (!fp) return;
    try {
        const dir = path.dirname(fp);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const now = Date.now();
        const payload = {
            version: 1,
            config: {
                enabled: Boolean(_serverConfig.enabled),
                username: String(_serverConfig.username || 'admin'),
                passwordSalt: String(_serverConfig.passwordSalt || ''),
                passwordHash: String(_serverConfig.passwordHash || ''),
                domain: String(_serverConfig.domain || ''),
                bindIp: String(_serverConfig.bindIp || '0.0.0.0'),
                port: Number(_serverConfig.port || DEFAULT_SERVER_PORT),
                ttlMinutes: Number(_serverConfig.ttlMinutes || 720),
                trustProxy: Boolean(_serverConfig.trustProxy),
                strictDomainOnly: Boolean(_serverConfig.strictDomainOnly),
                lockFirstDevice: Boolean(_serverConfig.lockFirstDevice),
                updatedAt: Number(_serverConfig.updatedAt || now),
            },
            sessions: Array.from(_serverSessions.values())
                .filter((s) => s && (!s.expiresAt || s.expiresAt > now))
                .map((s) => ({
                    sessionId: s.sessionId,
                    username: s.username,
                    boundIp: s.boundIp || '',
                    uaHash: s.uaHash || '',
                    uaLabel: s.uaLabel || '',
                    lastIp: s.lastIp || s.boundIp || '',
                    lastSeenAt: Number(s.lastSeenAt || s.createdAt || now),
                    createdAt: Number(s.createdAt || now),
                    expiresAt: Number(s.expiresAt || 0),
                })),
        };
        const tmp = `${fp}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, fp);
    } catch (_) {}
}

function initPersistedServerConfig(options = {}) {
    if (typeof options.serverConfigFile === 'string') {
        _activeServerConfigFile = options.serverConfigFile;
    }
    if (_serverConfigLoaded && !options.forceReload) return _serverConfig.enabled;
    _serverConfigLoaded = true;
    const fp = resolveServerConfigFilePath(options);
    if (!fp || !fs.existsSync(fp)) return false;

    let dirty = false;
    try {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        const c = parsed?.config || {};
        _serverConfig = {
            enabled: Boolean(c.enabled) && Boolean(c.passwordSalt && c.passwordHash),
            username: String(c.username || 'admin').trim() || 'admin',
            passwordSalt: String(c.passwordSalt || ''),
            passwordHash: String(c.passwordHash || ''),
            domain: normalizeServerDomain(c.domain || ''),
            bindIp: typeof c.bindIp === 'string' && c.bindIp.trim() ? c.bindIp.trim() : '0.0.0.0',
            port: Math.max(1024, Math.min(65535, Math.round(Number(c.port || DEFAULT_SERVER_PORT) || DEFAULT_SERVER_PORT))),
            ttlMinutes: Math.max(15, Math.min(43200, Math.round(Number(c.ttlMinutes || 720) || 720))),
            trustProxy: c.trustProxy !== undefined ? Boolean(c.trustProxy) : true,
            strictDomainOnly: Boolean(c.strictDomainOnly),
            lockFirstDevice: Boolean(c.lockFirstDevice),
            updatedAt: Number(c.updatedAt || 0),
        };
        if (_serverConfig.port !== _modePorts.chat && _serverConfig.port !== _modePorts.full) {
            _modePorts.server = _serverConfig.port;
        } else {
            _serverConfig.port = _modePorts.server;
        }
        const now = Date.now();
        const sessList = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
        for (const s of sessList) {
            if (!s || typeof s.sessionId !== 'string' || !s.sessionId) { dirty = true; continue; }
            if (s.expiresAt > 0 && now >= s.expiresAt) {
                dirty = true;
                recordShareHistoryEvent({
                    ts: s.expiresAt,
                    type: 'expired',
                    targetType: 'server',
                    scope: 'server',
                    sessionKey: sessionKeyOf(s.sessionId),
                    title: _serverConfig.domain ? `Server (${_serverConfig.domain})` : 'Server Session',
                    username: String(s.username || _serverConfig.username),
                    ip: String(s.lastIp || s.boundIp || ''),
                    expiresAt: s.expiresAt,
                    details: 'Session TTL expired',
                }, { ...options, deferPersist: true });
                continue;
            }
            _serverSessions.set(s.sessionId, {
                sessionId: s.sessionId,
                username: String(s.username || _serverConfig.username),
                boundIp: String(s.boundIp || ''),
                uaHash: String(s.uaHash || ''),
                uaLabel: String(s.uaLabel || ''),
                lastIp: String(s.lastIp || s.boundIp || ''),
                lastSeenAt: Number(s.lastSeenAt || s.createdAt || now),
                httpActiveUntil: 0,
                wsSockets: new Set(),
                createdAt: Number(s.createdAt || now),
                expiresAt: Number(s.expiresAt || 0),
            });
        }
    } catch (_) {
        dirty = true;
    }
    if (dirty) persistServerConfigSync(options);
    return _serverConfig.enabled;
}

function initPersistedShares(options = {}) {
    if (typeof options.sharesFile === 'string') {
        _activeSharesFile = options.sharesFile;
    }
    initPersistedServerConfig(options);
    if (_sharesLoaded && !options.forceReload) return _shares.size;
    _sharesLoaded = true;
    const fp = resolveSharesFilePath(options);
    let dirty = false;
    let savedPort = 0;
    if (fp && fs.existsSync(fp)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            savedPort = Number(parsed?.port || 0);
            if (parsed?.ports && typeof parsed.ports === 'object') {
                const pChat = normalizeModePort(parsed.ports.chat, _modePorts.chat);
                const pFull = normalizeModePort(parsed.ports.full, _modePorts.full);
                const pSrv = _serverConfigLoaded && _serverConfig.port !== DEFAULT_SERVER_PORT
                    ? _serverConfig.port
                    : normalizeModePort(parsed.ports.server, _modePorts.server);
                if (new Set([pChat, pFull, pSrv]).size === 3) {
                    _modePorts = { chat: pChat, full: pFull, server: pSrv };
                    _serverConfig.port = pSrv;
                }
            } else if (savedPort >= 1024 && savedPort <= 65535 && savedPort !== _modePorts.full && savedPort !== _modePorts.server) {
                _modePorts.chat = savedPort;
            }
            if (Array.isArray(parsed?.history)) {
                _shareHistory.length = 0;
                for (const h of parsed.history.slice(-MAX_HISTORY_ENTRIES)) {
                    if (h && typeof h === 'object' && h.type) _shareHistory.push(h);
                }
            }
            const list = Array.isArray(parsed?.shares) ? parsed.shares : [];
            const now = Date.now();
            for (const rec of list) {
                if (!rec || typeof rec.token !== 'string' || !rec.token || rec.revoked) { dirty = true; continue; }
                const scope = rec.scope === 'full' ? 'full' : 'chat';
                const cascadeId = String(rec.cascadeId || '').trim();
                if (scope === 'chat' && !isValidCascadeId(cascadeId)) { dirty = true; continue; }
                const expiresAt = Number(rec.expiresAt || 0);
                const resolvedTitle = resolveRealTitle(cascadeId, rec.title, scope, options);
                if (expiresAt > 0 && now >= expiresAt) {
                    dirty = true;
                    recordShareHistoryEvent({
                        ts: expiresAt,
                        type: 'expired',
                        targetType: 'share',
                        scope,
                        tokenHint: tokenHint(rec.token),
                        cascadeId,
                        title: resolvedTitle,
                        ip: String(rec.lastIp || rec.lanIp || ''),
                        expiresAt,
                        details: 'Share TTL expired',
                    }, { ...options, deferPersist: true });
                    continue;
                }
                const sh = {
                    token: rec.token,
                    scope,
                    cascadeId,
                    title: resolvedTitle,
                    mode: scope === 'full' ? 'interactive' : (rec.mode === 'readonly' ? 'readonly' : 'interactive'),
                    allowFiles: scope === 'full' ? true : Boolean(rec.allowFiles),
                    allowFileWrite: scope === 'full' ? true : Boolean(rec.allowFileWrite),
                    allowCommands: scope === 'full' ? true : Boolean(rec.allowCommands),
                    allowShare: scope === 'full' ? Boolean(rec.allowShare !== undefined ? rec.allowShare : true) : false,
                    accountEmail: typeof rec.accountEmail === 'string' && isValidEmailIdentifier(rec.accountEmail.trim()) ? rec.accountEmail.trim() : '',
                    lanIp: typeof rec.lanIp === 'string' && rec.lanIp.trim() ? rec.lanIp.trim() : '127.0.0.1',
                    useDomain: Boolean(rec.useDomain),
                    maxViewers: Math.max(0, Math.min(100, Math.round(Number(rec.maxViewers || 0) || 0))),
                    oneTime: Boolean(rec.oneTime),
                    entryConsumed: Boolean(rec.entryConsumed),
                    entryConsumedAt: Number(rec.entryConsumedAt || 0),
                    createdAt: Number(rec.createdAt || now),
                    expiresAt,
                    lastIp: String(rec.lastIp || ''),
                    lastActivityAt: Number(rec.lastActivityAt || 0),
                    revoked: false,
                    viewers: new Set(Array.isArray(rec.viewers) ? rec.viewers.slice(0, MAX_VIEWERS_PER_SHARE) : []),
                    sessions: new Map(),
                    wsSockets: new Set(),
                };
                const sessList = Array.isArray(rec.sessions) ? rec.sessions : [];
                for (const s of sessList) {
                    if (!s || typeof s.sessionId !== 'string' || !s.sessionId) continue;
                    const sessObj = {
                        sessionId: s.sessionId,
                        shareToken: sh.token,
                        boundIp: String(s.boundIp || ''),
                        uaHash: String(s.uaHash || ''),
                        uaLabel: String(s.uaLabel || ''),
                        lastIp: String(s.lastIp || s.boundIp || ''),
                        lastSeenAt: Number(s.lastSeenAt || s.createdAt || now),
                        httpActiveUntil: 0,
                        createdAt: Number(s.createdAt || now),
                    };
                    sh.sessions.set(sessObj.sessionId, sessObj);
                    _sessions.set(sessObj.sessionId, sessObj);
                }
                _shares.set(sh.token, sh);
            }
        } catch (_) {
            dirty = true;
        }
    }

    if (dirty) persistSharesSync(options);
    if (!options.skipServerStart) {
        const scCounts = countSharesByScope();
        if (options.port !== undefined) {
            const singlePort = Number(options.port);
            if (scCounts.chat > 0 || scCounts.full > 0 || _serverConfig.enabled) {
                ensureShareGatewayRunning(singlePort, options);
                logTraffic(`[SHARE_RESTORE] Restored ${_shares.size} share(s), serverMode=${_serverConfig.enabled} on port ${singlePort}`);
            }
        } else {
            if (scCounts.chat > 0) {
                ensureShareGatewayRunning(_modePorts.chat, { ...options, modeScope: 'chat' });
            }
            if (scCounts.full > 0) {
                ensureShareGatewayRunning(_modePorts.full, { ...options, modeScope: 'full' });
            }
            if (_serverConfig.enabled) {
                ensureShareGatewayRunning(_modePorts.server, { ...options, modeScope: 'server', host: _serverConfig.bindIp || '0.0.0.0' });
            }
            if (scCounts.chat > 0 || scCounts.full > 0 || _serverConfig.enabled) {
                logTraffic(`[SHARE_RESTORE] Restored chat=${scCounts.chat}(:${_modePorts.chat}) full=${scCounts.full}(:${_modePorts.full}) server=${_serverConfig.enabled}(:${_modePorts.server})`);
            }
        }
    }
    return _shares.size;
}

function resetSharesMemoryForTest() {
    for (const sh of _shares.values()) closeShareSockets(sh);
    _shares.clear();
    _sessions.clear();
    _serverSessions.clear();
    _loginFailures.clear();
    _liveConnMeta.clear();
    _shareHistory.length = 0;
    _failedEntryAttempts.clear();
    _sharesLoaded = false;
    _serverConfigLoaded = false;
    _modePorts = { chat: DEFAULT_CHAT_PORT, full: DEFAULT_FULL_PORT, server: DEFAULT_SERVER_PORT };
    _serverConfig = defaultServerConfig();
    stopShareGateway();
}

function pruneExpiredShares() {
    initPersistedShares();
    const now = Date.now();
    let removed = 0;
    for (const [tok, sh] of _shares.entries()) {
        if (sh.revoked || (sh.expiresAt > 0 && now >= sh.expiresAt)) {
            if (!sh.revoked && sh.expiresAt > 0 && now >= sh.expiresAt) {
                recordShareHistoryEvent({
                    ts: now,
                    type: 'expired',
                    targetType: 'share',
                    scope: sh.scope,
                    tokenHint: tokenHint(tok),
                    cascadeId: sh.cascadeId,
                    title: resolveRealTitle(sh.cascadeId, sh.title, sh.scope),
                    ip: sh.lastIp || sh.lanIp,
                    expiresAt: sh.expiresAt,
                    details: 'Share TTL expired',
                }, { deferPersist: true });
            }
            closeShareSockets(sh);
            deleteShareSessions(sh);
            _shares.delete(tok);
            removed += 1;
        }
    }
    let expiredServerSess = 0;
    for (const [sid, ss] of _serverSessions.entries()) {
        if (!ss || (ss.expiresAt > 0 && now >= ss.expiresAt)) {
            if (ss) {
                if (ss.wsSockets) {
                    for (const wsSock of ss.wsSockets) { try { wsSock.destroy(); } catch (_) {} }
                    ss.wsSockets.clear();
                }
                recordShareHistoryEvent({
                    ts: now,
                    type: 'expired',
                    targetType: 'server',
                    scope: 'server',
                    sessionKey: sessionKeyOf(sid),
                    title: _serverConfig.domain ? `Server (${_serverConfig.domain})` : 'Server Session',
                    username: ss.username,
                    ip: ss.lastIp || ss.boundIp,
                    expiresAt: ss.expiresAt,
                    details: 'Server session expired',
                }, { deferPersist: true });
            }
            _serverSessions.delete(sid);
            expiredServerSess += 1;
        }
    }
    if (expiredServerSess > 0) {
        persistServerConfigSync();
        persistSharesSync();
    }
    if (removed > 0) {
        persistSharesSync();
        const scCounts = countSharesByScope();
        if (scCounts.chat === 0 && _modeGateways.has('chat')) stopShareGateway('chat');
        if (scCounts.full === 0 && _modeGateways.has('full')) stopShareGateway('full');
        if (_shares.size === 0 && !_serverConfig.enabled && _gatewayServer) stopShareGateway();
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

function registerLiveConnection(socket, meta = {}) {
    if (!socket) return () => {};
    const entry = {
        ip: String(meta.ip || ''),
        ua: String(meta.ua || ''),
        connectedAt: Number(meta.connectedAt || Date.now()),
        shareToken: String(meta.shareToken || ''),
        sessionId: String(meta.sessionId || ''),
        isServerSession: Boolean(meta.isServerSession),
    };
    _liveConnMeta.set(socket, entry);
    let cleaned = false;
    return () => {
        if (cleaned) return;
        cleaned = true;
        _liveConnMeta.delete(socket);
        if (entry.sessionId) {
            let hasOther = false;
            for (const [s, m] of _liveConnMeta.entries()) {
                if (s && !s.destroyed && m.sessionId === entry.sessionId) {
                    hasOther = true;
                    break;
                }
            }
            if (!hasOther) {
                const sessRec = entry.isServerSession ? _serverSessions.get(entry.sessionId) : _sessions.get(entry.sessionId);
                if (sessRec) sessRec.httpActiveUntil = 0;
            }
        }
    };
}

function buildConnectionSnapshot(sessionsIterable, filterFn, now = Date.now()) {
    const wsBySession = new Map();
    const extraWsIps = new Set();
    let liveWsCount = 0;
    for (const [sock, m] of _liveConnMeta.entries()) {
        if (!sock || sock.destroyed) {
            _liveConnMeta.delete(sock);
            continue;
        }
        if (!filterFn(m)) continue;
        liveWsCount += 1;
        if (m.sessionId) {
            wsBySession.set(m.sessionId, (wsBySession.get(m.sessionId) || 0) + 1);
        } else if (m.ip) {
            extraWsIps.add(m.ip);
        }
    }
    const connections = [];
    const connectedIpsSet = new Set(extraWsIps);
    let latestIp = '';
    let latestSeenAt = 0;
    for (const s of sessionsIterable) {
        if (!s) continue;
        const wsCount = wsBySession.get(s.sessionId) || 0;
        const httpAlive = Boolean(s.httpActiveUntil && now < s.httpActiveUntil);
        const conn = wsCount > 0 || httpAlive;
        const ip = s.lastIp || s.boundIp || '';
        const seenAt = Number(s.lastSeenAt || s.createdAt || 0);
        if (conn && ip) connectedIpsSet.add(ip);
        if (seenAt >= latestSeenAt && ip) {
            latestSeenAt = seenAt;
            latestIp = ip;
        }
        connections.push({
            sessionKey: sessionKeyOf(s.sessionId),
            ...(s.username ? { username: s.username } : {}),
            ip: ip || 'unknown',
            ua: s.uaLabel || '',
            isConnected: conn,
            liveWsCount: wsCount,
            createdAt: Number(s.createdAt || 0),
            lastSeenAt: seenAt,
            ...(s.expiresAt ? { expiresAt: Number(s.expiresAt) } : {}),
        });
    }
    connections.sort((a, b) => Number(b.isConnected) - Number(a.isConnected) || b.lastSeenAt - a.lastSeenAt);
    return {
        isConnected: connectedIpsSet.size > 0 || liveWsCount > 0,
        liveWsCount,
        connectedIps: Array.from(connectedIpsSet),
        lastIp: latestIp,
        lastSeenAt: latestSeenAt,
        connections,
    };
}

function sanitizeShareForClient(sh, options = {}) {
    const scope = sh.scope === 'full' ? 'full' : 'chat';
    const modeGw = _modeGateways.get(scope);
    const port = Number(options.port || modeGw?.port || _modePorts[scope] || (_gatewayServer ? _gatewayPort : defaultPortForScope(scope)));
    const allIfaces = getLanInterfaces();
    const concreteIfaces = allIfaces.filter((x) => x.ip !== '0.0.0.0');
    const allNetworks = sh.lanIp === '0.0.0.0';
    const primaryConcreteIp = (concreteIfaces[0] && concreteIfaces[0].ip) || '127.0.0.1';
    const displayIp = allNetworks ? primaryConcreteIp : (sh.lanIp || primaryConcreteIp);
    const domBase = formatDomainPublicUrl(_serverConfig.domain);
    const domainUrl = domBase ? `${domBase}/s/${sh.token}` : '';
    const useDomainUrl = Boolean(sh.useDomain && domainUrl);
    const urls = allNetworks
        ? concreteIfaces.map((x) => ({ ip: x.ip, iface: x.iface, label: x.label, url: `http://${x.ip}:${port}/s/${sh.token}` }))
        : [{ ip: displayIp, iface: '', label: displayIp, url: `http://${displayIp}:${port}/s/${sh.token}` }];
    if (domainUrl) {
        urls.unshift({ ip: _serverConfig.domain, iface: 'nginx', label: `https://${_serverConfig.domain} (Nginx)`, url: domainUrl });
    }
    const activeSessions = sh.sessions instanceof Map ? sh.sessions.size : 0;
    const firstSess = activeSessions > 0 ? sh.sessions.values().next().value : null;
    const cleanTitle = resolveRealTitle(sh.cascadeId, sh.title, sh.scope, options);
    if (cleanTitle && cleanTitle !== sh.title) sh.title = cleanTitle;
    const snap = buildConnectionSnapshot(
        sh.sessions instanceof Map ? sh.sessions.values() : [],
        (m) => !m.isServerSession && m.shareToken === sh.token
    );
    return {
        token: sh.token,
        scope: sh.scope || 'chat',
        cascadeId: sh.cascadeId || '',
        title: cleanTitle,
        mode: sh.mode,
        allowFiles: Boolean(sh.allowFiles),
        allowFileWrite: Boolean(sh.allowFileWrite),
        allowCommands: Boolean(sh.allowCommands),
        allowShare: Boolean(sh.allowShare),
        accountEmail: sh.accountEmail || '',
        lanIp: sh.lanIp || displayIp,
        useDomain: useDomainUrl,
        domainUrl,
        allNetworks,
        port,
        url: useDomainUrl ? domainUrl : `http://${displayIp}:${port}/s/${sh.token}`,
        urls,
        createdAt: sh.createdAt,
        expiresAt: sh.expiresAt,
        viewerCount: sh.viewers ? sh.viewers.size : 0,
        maxViewers: Number(sh.maxViewers || 0),
        oneTime: Boolean(sh.oneTime),
        entryConsumed: Boolean(sh.entryConsumed),
        activeSessions,
        boundIp: firstSess?.boundIp || '',
        isConnected: snap.isConnected,
        liveWsCount: snap.liveWsCount,
        connectedIps: snap.connectedIps,
        lastIp: sh.lastIp || snap.lastIp || firstSess?.boundIp || '',
        lastSeenAt: snap.lastSeenAt || Number(sh.lastActivityAt || 0),
        connections: snap.connections,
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
    if (!clean || /^untitled conversation$/i.test(clean) || /^antigravity$/i.test(clean)) return fallback;
    return clean.slice(0, 96);
}

function resolveRealTitle(cascadeId, rawTitle, scope = 'chat', options = {}) {
    const normalized = normalizeShareTitle(rawTitle, scope, cascadeId);
    if (scope === 'full') return normalized || 'Full Access (Personal Browser)';
    if (!cascadeId) return normalized;
    const shortPrefix = `chat ${cascadeId.slice(0, 8)}`.toLowerCase();
    const looksGeneric = !rawTitle ||
        !normalized ||
        normalized.toLowerCase() === shortPrefix ||
        /^untitled conversation$/i.test(normalized) ||
        /^antigravity$/i.test(normalized);
    const canLookupDb = !isTestRuntime() && !options.sharesFile && !options.skipTitleDbLookup;
    if (looksGeneric && canLookupDb) {
        try {
            const ul = require('./usage_live.js');
            if (ul && typeof ul.loadConversationTitlesMap === 'function') {
                const dbTitle = ul.loadConversationTitlesMap()[cascadeId];
                if (dbTitle) {
                    const cleanedDb = normalizeShareTitle(dbTitle, 'chat', cascadeId);
                    if (cleanedDb && cleanedDb.toLowerCase() !== shortPrefix) return cleanedDb;
                }
            }
        } catch (_) {}
    }
    return normalized;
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

function isRemoteBrowserClient(req, socket) {
    if (!req) return false;
    const sock = socket || req.socket;
    const clientIp = getEffectiveClientIp(req, sock);
    const ipIsLoopback = !clientIp || clientIp === '127.0.0.1' || clientIp === '::1';
    const rawHostHdr = (_serverConfig.trustProxy && isLoopbackSocket(sock) && req.headers?.['x-forwarded-host'])
        ? String(req.headers['x-forwarded-host']).split(',')[0].trim()
        : String(req.headers?.host || '').trim();
    const hostname = extractHostname(rawHostHdr);
    const hostIsLoopback = !hostname || hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
    return !ipIsLoopback || !hostIsLoopback;
}

function serveSuiteAsset(pathname, share, res, req) {
    const distDir = path.join(__dirname, '..');
    const isRemote = isRemoteBrowserClient(req, req?.socket);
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
      startLogin: function(opts){ return fetch(B + '/api/multi-account/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ remote: opts && opts.remote !== undefined ? Boolean(opts.remote) : ${isRemote ? 'true' : 'false'} }) }).then(function(r){ return r.json(); }); },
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
            const cat = requireParentCompat('experiments_catalog');
            const expRouter = require('./experiments.js');
            const cfg = expRouter.readExperimentsState();
            const gwCfg = {
                scope: 'full',
                isServerSession: Boolean(share.isServerSession),
                isRemoteClient: isRemote,
                allowShare: Boolean(share.allowShare),
                maxViewers: Number(share.maxViewers || 0),
                oneTime: Boolean(share.oneTime),
            };
            const parts = [];
            parts.push('window.__AGY_ROUTER_HOST__ = window.location.origin;');
            parts.push(`window.__AGY_SHARE_GATEWAY_CONFIG__ = ${safeJsonForScript(gwCfg)};`);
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
            'x-agy-remote-gateway': '1',
            'x-agy-remote-client': isRemoteBrowserClient(req, req.socket) ? '1' : '0',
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

const SAFE_FULL_ACCESS_UI_STORAGE_KEYS = new Set([
    'projectsGroupBy',
    'projectsGroupByInternal',
    'projectsSortBy',
    'projectsFolderSortBy',
    'projectsOrder',
    'projectsArchivedOnlyView',
    'projectsFilterBy',
    'projectsConversationOrder',
    'pinned_conversations_order',
    'pinned_conversations_sort',
    'pinned_workspace_row_order',
    'pinnedProjectIds',
    'coordinator_conversations_order',
    'conversationsPaletteSortBy',
    'sidebar_auto_pin',
    'sidebar_collapsed_sections',
    'sidebar_collapsed_section_headers',
    'sidebar_hidden_plugin_views',
    'sidebar_plugin_views_order',
    'sidebar_section_display',
    'sidebar_last_activity_days',
    'sidebar_hidden_coordinators',
    'sidebar_hidden_agents',
    'sidebar_inbox_mode',
    'sidebar_inbox_fold_working',
    'sidebar_inbox_auto_resolve_days',
    'sidebar_inbox_resolved_state',
    'sidebarWidth',
    'inTabSidebarWidth',
    'auxPaneWidth',
    'bottomTerminalPanelHeight',
    'hubSurfaceBackgroundColor',
    'contextUsageIndicatorEnabled',
    'defaultLinkOpenTarget',
    'enable-wcv-three-layer-stack',
    'fileViewerWordWrap',
    'reviewChangesIgnoreWhitespace',
    'reviewChangesSidebarSplitPercent',
    'newConversationDefault',
    'new-convo-magic-workspace-selected',
    'new-convo-last-selected-project',
    'new-convo-selected-environments',
    'overview-panel-sections',
    'jetski.developer.customFlagOverrides',
]);

function readSafeHostUiPrefs(options = {}) {
    const out = {};
    const candidates = [];
    if (typeof options.appStorageFile === 'string') {
        if (options.appStorageFile) candidates.push(options.appStorageFile);
    } else if (process.env.ANTIGRAVITY_APP_STORAGE_FILE) {
        candidates.push(process.env.ANTIGRAVITY_APP_STORAGE_FILE);
    } else if (process.env.ANTIGRAVITY_TEST !== '1' && process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT) {
        candidates.push(path.join(os.homedir(), '.config', 'Antigravity', 'app_storage.json'));
        if (process.env.ANTIGRAVITY_PROFILE_ISOLATED_CHATS !== '1' && process.env.REAL_HOME) {
            candidates.push(path.join(process.env.REAL_HOME, '.config', 'Antigravity', 'app_storage.json'));
        }
    }
    for (const fp of candidates) {
        try {
            if (!fp || !fs.existsSync(fp)) continue;
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const [k, v] of Object.entries(parsed)) {
                    if (v === undefined || v === null) continue;
                    if (SAFE_FULL_ACCESS_UI_STORAGE_KEYS.has(k) || /^(?:theme|colorTheme|jetski\.theme)/i.test(k)) {
                        out[k] = typeof v === 'string' ? v : JSON.stringify(v);
                    }
                }
                break;
            }
        } catch (_) {}
    }
    let expState = null;
    try {
        const expRouter = require('./experiments.js');
        if (expRouter && typeof expRouter.readExperimentsState === 'function') {
            expState = expRouter.readExperimentsState();
        }
    } catch (_) {}
    return { storage: out, experiments: expState };
}

function buildHostUiPrefsSyncJs(options = {}) {
    const prefs = readSafeHostUiPrefs(options);
    const storageJson = safeJsonForScript(prefs.storage || {});
    const flagsJson = safeJsonForScript(prefs.experiments?.flags || {});
    const cfgJson = safeJsonForScript(prefs.experiments?.config || {});
    return `
try {
  var _hostUi = ${storageJson};
  var _syncKey = '__agy_host_ui_sync__';
  var _prev = {};
  try { _prev = JSON.parse(localStorage.getItem(_syncKey) || '{}') || {}; } catch(_) {}
  if (!_prev || typeof _prev !== 'object' || Array.isArray(_prev)) _prev = {};
  for (var _k in _hostUi) {
    if (!Object.prototype.hasOwnProperty.call(_hostUi, _k)) continue;
    var _nv = String(_hostUi[_k]);
    if (!Object.prototype.hasOwnProperty.call(_prev, _k) || _prev[_k] !== _nv || localStorage.getItem(_k) === null) {
      localStorage.setItem(_k, _nv);
    }
    _prev[_k] = _nv;
  }
  localStorage.setItem(_syncKey, JSON.stringify(_prev));
  var _expFlags = ${flagsJson};
  var _expCfg = ${cfgJson};
  if (_expFlags && typeof _expFlags === 'object' && Object.keys(_expFlags).length > 0) {
    var _fk = 'jetski.developer.customFlagOverrides';
    var _fo = {};
    try { _fo = JSON.parse(localStorage.getItem(_fk) || '{}') || {}; } catch(_) {}
    if (!_fo || typeof _fo !== 'object' || Array.isArray(_fo)) _fo = {};
    for (var _fi in _expFlags) { if (typeof _expFlags[_fi] === 'boolean') _fo[_fi] = _expFlags[_fi]; }
    localStorage.setItem(_fk, JSON.stringify(_fo));
    if (typeof _expFlags['enable-context-usage-indicator'] === 'boolean') {
      localStorage.setItem('contextUsageIndicatorEnabled', _expFlags['enable-context-usage-indicator'] ? 'true' : 'false');
    }
    if (document.documentElement) {
      if (_expFlags['enable-compact-layout']) document.documentElement.dataset.suiteCompact = '1';
      else delete document.documentElement.dataset.suiteCompact;
    }
  }
  if (_expCfg && typeof _expCfg === 'object') {
    globalThis.__SUITE_SIDEBAR_LIMIT = Number(_expCfg.sidebarChatLimit || 0);
    globalThis.__SUITE_CONTEXT_TARGET = Number(_expCfg.contextTarget || 0);
  }
} catch(_) {}`;
}

function buildGuestInjectScript(share, options = {}) {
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
        allowShare: Boolean(share.allowShare),
        accountEmail: share.accountEmail || '',
        maxViewers: Number(share.maxViewers || 0),
        oneTime: Boolean(share.oneTime),
    };
    if (isFull) {
        const gwCfg = {
            scope: 'full',
            isServerSession: Boolean(share.isServerSession),
            isRemoteClient: Boolean(options.isRemoteClient),
            allowShare: Boolean(share.allowShare),
            maxViewers: Number(share.maxViewers || 0),
            oneTime: Boolean(share.oneTime),
        };
        const remoteOnboardingHelperJs = `
// Remote Sign-In Helper: only in remote browsers, when native Antigravity Sign-In appears, guide user to authCode mode
(function(){
  if (typeof document === 'undefined') return;
  if (!${Boolean(options.isRemoteClient) ? 'true' : 'false'} && (location.hostname === '127.0.0.1' || location.hostname === 'localhost')) return;
  var mountHelper = function() {
    var switchBtn = document.querySelector('[data-testid="onboarding-switch-to-auth-code"]');
    var copyBtn = document.querySelector('[data-testid="onboarding-copy-sign-in-link"]');
    var codePanel = document.querySelector('[data-testid="onboarding-auth-code-panel"]');
    var host = switchBtn || copyBtn || codePanel;
    var existing = document.getElementById('agy-remote-login-helper');
    if (!host) { if (existing) existing.remove(); return; }
    if (existing) return;
    var box = document.createElement('div');
    box.id = 'agy-remote-login-helper';
    box.style.cssText = 'position:fixed;bottom:14px;left:50%;transform:translateX(-50%);z-index:2147483645;max-width:520px;width:92vw;padding:10px 14px;border-radius:10px;background:#0f172a;color:#e2e8f0;border:1px solid rgba(56,189,248,0.45);box-shadow:0 12px 30px rgba(0,0,0,0.45);font:12px/1.45 system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:space-between;gap:10px;direction:ltr;';
    var txt = document.createElement('span');
    txt.textContent = 'Remote Server Login: Google redirects back to localhost. Click "Enter authorization code" or "Copy sign-in link" to complete sign-in from this browser.';
    box.appendChild(txt);
    if (switchBtn) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Use Code Mode';
      btn.style.cssText = 'flex-shrink:0;padding:5px 10px;border-radius:6px;border:none;background:#2563eb;color:#fff;font-size:11.5px;font-weight:600;cursor:pointer;';
      btn.addEventListener('click', function(){ try { switchBtn.click(); } catch(_) {} });
      box.appendChild(btn);
    }
    if (document.body) { document.body.appendChild(box); return true; }
    return false;
  };
  if (!mountHelper()) {
    var attempts = 0;
    var hTid = setInterval(function(){
      attempts++;
      if (mountHelper() || attempts > 40) clearInterval(hTid);
    }, 1500);
  }
})();`;
        const bootTokJs = options.bootstrapToken ? `
try {
  if (!/(?:^|[#&])t=/.test(location.hash || '')) {
    try { localStorage.removeItem('agy_session_csrf_token'); } catch(_) {}
    var _curH = (location.hash || '').replace(/^#/, '');
    var _hParts = _curH ? _curH.split('&').filter(function(p){ return p && p.indexOf('t=') !== 0; }) : [];
    _hParts.push('t=' + encodeURIComponent(${safeJsonForScript(String(options.bootstrapToken))}));
    history.replaceState(history.state, '', location.pathname + location.search + '#' + _hParts.join('&'));
  }
} catch(_) {}` : '';
        return `<script>(function(){
'use strict';
window.__AGY_ROUTER_HOST__ = window.location.origin;
window.__AGY_SHARE_GATEWAY_CONFIG__ = ${safeJsonForScript(gwCfg)};${bootTokJs}${buildRandomUuidPolyfillJs()}${buildHostUiPrefsSyncJs(options)}${buildTitleGuardJs('Antigravity', false)}
${remoteOnboardingHelperJs}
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
window.addEventListener('popstate', enforceRoute);
window.addEventListener('hashchange', enforceRoute);
setInterval(function(){ if (!document.hidden) { enforceRoute(); mountBanner(); } }, 10000);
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

function isLoopbackSocket(socket) {
    const ip = normalizeSocketIp(socket?.remoteAddress);
    return ip === '127.0.0.1' || ip === '::1';
}

function getEffectiveClientIp(req, socket) {
    const rawIp = normalizeSocketIp(socket?.remoteAddress) || 'unknown';
    if (_serverConfig.trustProxy && isLoopbackSocket(socket)) {
        const realIp = String(req?.headers?.['x-real-ip'] || '').trim();
        const normReal = normalizeSocketIp(realIp);
        if (normReal && net.isIP(normReal)) return normReal;
        const xff = String(req?.headers?.['x-forwarded-for'] || '');
        if (xff) {
            const parts = xff.split(',').map((s) => normalizeSocketIp(s)).filter((s) => s && net.isIP(s));
            for (let i = parts.length - 1; i >= 0; i--) {
                if (parts[i] !== '127.0.0.1' && parts[i] !== '::1') return parts[i];
            }
            if (parts.length > 0) return parts[0];
        }
    }
    return rawIp;
}

function isRequestOverHttps(req) {
    if (req?.socket?.encrypted) return true;
    if (_serverConfig.trustProxy && isLoopbackSocket(req?.socket)) {
        const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
        if (proto === 'https') return true;
    }
    return false;
}

function isAllowedGatewayHostHeader(req, isServerRequest = false) {
    const hostHdr = String(req?.headers?.host || '').trim();
    if (!hostHdr) return !isServerRequest;
    const hostname = extractHostname(hostHdr);
    if (!hostname) return false;
    const cfgHost = extractHostname(_serverConfig.domain);
    const xfHost = (_serverConfig.trustProxy && isLoopbackSocket(req?.socket))
        ? extractHostname(String(req?.headers?.['x-forwarded-host'] || '').split(',')[0])
        : '';

    if (cfgHost && (hostname === cfgHost || xfHost === cfgHost)) return true;
    if (isServerRequest && _serverConfig.strictDomainOnly && cfgHost) {
        return hostname === cfgHost;
    }
    if (hostname === 'localhost' || net.isIP(hostname) !== 0) return true;
    return false;
}

function isSameOriginGatewayRequest(req) {
    const headers = req?.headers || {};
    const secFetch = String(headers['sec-fetch-site'] || '').toLowerCase();
    if (secFetch === 'cross-site') return false;
    const origin = headers.origin || headers.Origin || '';
    const host = String(headers.host || headers.Host || '').toLowerCase();
    if (origin) {
        try {
            const u = new URL(origin);
            const origHost = u.host.toLowerCase();
            const origHostname = u.hostname.toLowerCase();
            if (host && origHost === host) return true;
            if (_serverConfig.trustProxy && isLoopbackSocket(req?.socket)) {
                const xfHost = String(headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase();
                if (xfHost && origHost === xfHost) return true;
            }
            const cfgHost = extractHostname(_serverConfig.domain);
            if (_serverConfig.enabled && cfgHost && origHostname === cfgHost) return true;
            return false;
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
        if (len > 0 && !ct.includes('application/json') && !ct.includes('application/proto') && !ct.includes('application/connect') && !ct.includes('application/x-www-form-urlencoded')) {
            return false;
        }
    }
    return true;
}

function resolveAuthenticatedSession(req, socket, modeScope = 'any') {
    const cookies = parseCookies(req?.headers?.cookie || '');
    const srvSid = (modeScope === 'any' || modeScope === 'server') ? (cookies.agy_srv_sid || '') : '';
    if (_serverConfig.enabled && srvSid) {
        const srvSess = _serverSessions.get(srvSid);
        if (!srvSess || (srvSess.expiresAt > 0 && Date.now() >= srvSess.expiresAt)) {
            if (srvSess) {
                _serverSessions.delete(srvSid);
                persistServerConfigSync();
            }
        } else {
            if (!isAllowedGatewayHostHeader(req, true)) {
                return { ok: false, status: 403, error: 'Forbidden: untrusted Host header for Server Mode' };
            }
            if (_serverConfig.lockFirstDevice) {
                const reqIp = getEffectiveClientIp(req, socket);
                const reqUa = hashUserAgent(req?.headers?.['user-agent'] || '');
                if (srvSess.boundIp && reqIp && srvSess.boundIp !== reqIp) {
                    return { ok: false, status: 403, error: 'Forbidden: server session is locked to another device/IP' };
                }
                if (srvSess.uaHash && reqUa !== srvSess.uaHash) {
                    return { ok: false, status: 403, error: 'Forbidden: server session is locked to the first browser' };
                }
            }
            return {
                ok: true,
                isServerSession: true,
                session: srvSess,
                share: {
                    token: '__server__',
                    scope: 'full',
                    isServerSession: true,
                    serverUsername: srvSess.username,
                    cascadeId: '',
                    title: 'Antigravity Server Mode',
                    mode: 'interactive',
                    allowFiles: true,
                    allowFileWrite: true,
                    allowCommands: true,
                    allowShare: true,
                    accountEmail: '',
                    maxViewers: _serverConfig.lockFirstDevice ? 1 : 0,
                    oneTime: false,
                    wsSockets: srvSess.wsSockets || (srvSess.wsSockets = new Set()),
                },
            };
        }
    }

    if (modeScope === 'server') {
        return { ok: false, status: 401, error: 'Unauthorized: Server Mode login required' };
    }

    const sid = modeScope === 'chat'
        ? (cookies.agy_chat_sid || cookies.agy_share_sid || '')
        : (modeScope === 'full'
            ? (cookies.agy_full_sid || cookies.agy_share_sid || '')
            : (cookies.agy_share_sid || cookies.agy_full_sid || cookies.agy_chat_sid || ''));
    const sess = sid ? _sessions.get(sid) : null;
    const share = sess ? _shares.get(sess.shareToken) : null;
    if (!sess || !share || share.revoked || (share.expiresAt > 0 && Date.now() >= share.expiresAt)) {
        return { ok: false, status: 401, error: 'Unauthorized: invalid or expired share session' };
    }
    if (modeScope !== 'any' && share.scope !== modeScope) {
        return { ok: false, status: 403, error: `Forbidden: session belongs to ${share.scope} mode port` };
    }
    if (!isSocketAllowedForShare(socket, share)) {
        return { ok: false, status: 403, error: 'Forbidden: network interface mismatch' };
    }
    if (share.maxViewers > 0) {
        const reqIp = getEffectiveClientIp(req, socket);
        const reqUa = hashUserAgent(req?.headers?.['user-agent'] || '');
        if (sess.boundIp && reqIp && sess.boundIp !== reqIp) {
            return { ok: false, status: 403, error: 'Forbidden: session is locked to another device/IP' };
        }
        if (share.maxViewers === 1 && sess.uaHash && reqUa !== sess.uaHash) {
            return { ok: false, status: 403, error: 'Forbidden: session is locked to the first browser' };
        }
    }
    return { ok: true, isServerSession: false, share, session: sess };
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

function listShareAccountsSafe() {
    try {
        const mar = requireParentCompat('multi_account_router');
        const { loadAllAccounts, sanitizeAccountForClient } = require('./accounts.js');
        const rawAccs = mar.loadAllAccountsWithQuotasSync ? mar.loadAllAccountsWithQuotasSync() : Object.values(loadAllAccounts());
        return rawAccs.map(sanitizeAccountForClient).map((a) => ({
            email: a.email,
            tier: a.tier_type || a.tier || 'PRO',
            is_primary: Boolean(a.is_primary),
        }));
    } catch (_) {
        return [];
    }
}

function checkServerLoginRateLimit(ip, username) {
    const now = Date.now();
    const rec = _loginFailures.get(`ip:${ip}`);
    if (rec) {
        if (rec.lockUntil && now < rec.lockUntil) return true;
        if (now >= rec.resetAt) _loginFailures.delete(`ip:${ip}`);
    }
    const uRec = _loginFailures.get(`user:${String(username || '').toLowerCase()}`);
    if (uRec) {
        if (uRec.lockUntil && now < uRec.lockUntil) return true;
        if (now >= uRec.resetAt) _loginFailures.delete(`user:${String(username || '').toLowerCase()}`);
    }
    return false;
}

function recordServerLoginFailure(ip, username) {
    const now = Date.now();
    if (_loginFailures.size > 2000) _loginFailures.clear();
    const ipKey = `ip:${ip}`;
    const ipRec = _loginFailures.get(ipKey);
    if (!ipRec || now >= ipRec.resetAt) {
        _loginFailures.set(ipKey, { count: 1, lockUntil: 0, resetAt: now + SERVER_LOGIN_WINDOW_MS });
    } else {
        ipRec.count += 1;
        if (ipRec.count >= SERVER_LOGIN_MAX_FAILS) ipRec.lockUntil = now + SERVER_LOGIN_WINDOW_MS;
    }
    // Distributed password-spray guard uses high threshold (5x) so a single attacker IP cannot DoS owner login from other IPs
    const uKey = `user:${String(username || '').toLowerCase()}`;
    const uRec = _loginFailures.get(uKey);
    if (!uRec || now >= uRec.resetAt) {
        _loginFailures.set(uKey, { count: 1, lockUntil: 0, resetAt: now + SERVER_LOGIN_WINDOW_MS });
    } else {
        uRec.count += 1;
        if (uRec.count >= SERVER_LOGIN_MAX_FAILS * 5) uRec.lockUntil = now + SERVER_LOGIN_WINDOW_MS;
    }
}

function clearServerLoginFailures(ip, username) {
    _loginFailures.delete(`ip:${ip}`);
    const uKey = `user:${String(username || '').toLowerCase()}`;
    _loginFailures.delete(uKey);
}

function normalizeLoginNextPath(raw) {
    const s = String(raw || '').trim();
    if (!s || !s.startsWith('/') || s.startsWith('//') || s.startsWith('/\\') || s.startsWith('/_auth')) return '/';
    return s;
}

function renderServerLoginHtml(nextPath, domainLabel, errMsg = '') {
    const nextSafe = normalizeLoginNextPath(nextPath);
    const titleSub = domainLabel ? `Host: ${escapeHtmlText(domainLabel)}` : 'Remote Workspace Access';
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign In - Antigravity Server</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;background:#09090b;color:#f4f4f5;font:13.5px/1.5 system-ui,-apple-system,sans-serif}
  .card{width:380px;max-width:100%;background:#18181b;border:1px solid rgba(255,255,255,0.12);border-radius:14px;padding:24px;box-shadow:0 20px 50px rgba(0,0,0,0.55)}
  h1{margin:0 0 4px;font-size:18px;font-weight:700}
  .sub{margin:0 0 18px;font-size:12px;color:#a1a1aa}
  label{display:block;font-size:12px;font-weight:600;margin:10px 0 5px;color:#d4d4d8}
  input{width:100%;padding:9px 11px;border-radius:8px;border:1px solid rgba(255,255,255,0.16);background:#27272a;color:#f4f4f5;font-size:13px;outline:none}
  input:focus{border-color:#3b82f6}
  .pw-wrap{display:flex;gap:6px;align-items:center}
  .pw-wrap input{flex:1}
  .pw-toggle{width:auto;margin:0;padding:9px 11px;border-radius:8px;border:1px solid rgba(255,255,255,0.16);background:#27272a;color:#d4d4d8;font-size:12px;font-weight:600;cursor:pointer}
  .pw-toggle:hover{background:#3f3f46}
  .kb-hint{margin-top:6px;font-size:11px;color:#fbbf24;display:none}
  button{width:100%;margin-top:16px;padding:10px;border-radius:8px;border:none;background:#2563eb;color:#fff;font-size:13px;font-weight:600;cursor:pointer}
  button:hover{background:#1d4ed8}
  .err{margin-top:12px;padding:8px 10px;border-radius:8px;background:rgba(239,68,68,0.15);border:1px solid rgba(239,68,68,0.4);color:#fca5a5;font-size:12px;display:${errMsg ? 'block' : 'none'}}
  .sec{margin-top:14px;font-size:11px;color:#71717a;text-align:center}
</style></head>
<body><form class="card" id="loginForm" method="POST" action="/_auth/login">
  <h1>Antigravity Server</h1>
  <p class="sub">${titleSub}</p>
  <input type="hidden" name="next" value="${escapeHtmlText(nextSafe)}">
  <label for="u">Username</label>
  <input id="u" name="username" autocomplete="username" required autofocus>
  <label for="p">Password</label>
  <div class="pw-wrap">
    <input id="p" name="password" type="password" autocomplete="current-password" required>
    <button type="button" class="pw-toggle" id="pwToggle" aria-label="Toggle password visibility">Show</button>
  </div>
  <div class="kb-hint" id="kbHint">Non-ASCII keyboard characters detected — click Show to verify password.</div>
  <div class="err" id="errBox">${escapeHtmlText(errMsg)}</div>
  <button type="submit" id="subBtn">Sign In</button>
  <div class="sec">Protected session cookie (HttpOnly · SameSite=Lax · Rate-Limited)</div>
</form>
<script>
(function(){
  var pEl = document.getElementById('p'), tEl = document.getElementById('pwToggle'), hEl = document.getElementById('kbHint');
  tEl.addEventListener('click', function(){
    var show = pEl.type === 'password';
    pEl.type = show ? 'text' : 'password';
    tEl.textContent = show ? 'Hide' : 'Show';
  });
  pEl.addEventListener('input', function(){
    hEl.style.display = /[^\\x00-\\x7F]/.test(pEl.value || '') ? 'block' : 'none';
  });
})();
document.getElementById('loginForm').addEventListener('submit', async function(e){
  e.preventDefault();
  var err = document.getElementById('errBox'), btn = document.getElementById('subBtn');
  err.style.display='none'; btn.disabled=true;
  try {
    var r = await fetch('/_auth/login', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ username: document.getElementById('u').value, password: document.getElementById('p').value, next: ${safeJsonForScript(nextSafe)} })
    });
    var j = await r.json().catch(function(){ return {}; });
    if (r.ok && j.ok) { window.location.assign(j.redirect || '/'); return; }
    err.textContent = j.error || ('Sign-in failed (HTTP ' + r.status + ')');
    err.style.display='block';
  } catch(_) {
    err.textContent = 'Network error while signing in.'; err.style.display='block';
  } finally { btn.disabled=false; }
});
</script></body></html>`;
}

function handleGatewayShareApi(req, res, pathname, effectiveInputUrl, share, options = {}) {
    if (pathname === '/api/share/register-ls') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Forbidden route on share gateway' }));
    }
    const isServerCfgRoute = pathname.startsWith('/api/share/server/');
    if (isServerCfgRoute && !share.isServerSession) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Server configuration is restricted to Server Mode admin sessions' }));
    }
    if (!isServerCfgRoute && !share.allowShare) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Share management is disabled for this Full Access link' }));
    }
    if (!isSameOriginGatewayRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Forbidden cross-origin share request' }));
    }
    const chunks = [];
    let bytes = 0;
    let aborted = false;
    req.on('data', (c) => {
        if (aborted) return;
        bytes += c.length;
        if (bytes > 1024 * 1024) {
            aborted = true;
            if (!res.headersSent) { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end('{"error":"Payload too large"}'); }
            req.destroy();
            return;
        }
        chunks.push(c);
    });
    req.on('end', () => {
        if (aborted) return;
        try {
            const bodyStr = Buffer.concat(chunks).toString('utf8');
            if (pathname.startsWith('/api/share/server/config') && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: true, server: getServerConfig(), counts: listShares().counts }));
            }
            if (pathname.startsWith('/api/share/server/update') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = updateServerConfig(payload, options);
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            if (pathname.startsWith('/api/share/server/revoke-sessions') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = revokeAllServerSessions(options, payload.sessionKey || '');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            if (pathname.startsWith('/api/share/list') && req.method === 'GET') {
                let cid = '', activeCid = '';
                try {
                    const u = new URL(effectiveInputUrl, 'http://127.0.0.1');
                    cid = u.searchParams.get('cascadeId') || '';
                    activeCid = u.searchParams.get('activeCascadeId') || '';
                } catch (_) {}
                const out = listShares(cid, { activeCascadeId: activeCid, ...options });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    ...out,
                    ...(share.isServerSession ? { server: getServerConfig() } : {}),
                    accounts: listShareAccountsSafe(),
                }));
            }
            if (pathname.startsWith('/api/share/create') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = createShare(payload, { ...options, allowNewInstance: false });
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            if (pathname.startsWith('/api/share/update') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = updateShare(payload.token, payload);
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            if (pathname.startsWith('/api/share/revoke') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = revokeShare(payload.token);
                res.writeHead(out.ok ? 200 : 404, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            if (pathname.startsWith('/api/share/ports') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                if (!share.isServerSession && payload.server !== undefined) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ ok: false, error: 'Server port configuration requires Server Mode admin session' }));
                }
                const out = updateModePorts(payload, { ...options, allowNewInstance: false });
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
        } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'share api error' }));
        }
    });
}

function handleGatewayRequest(req, res, options = {}) {
    pruneExpiredShares();
    const modeScope = options.modeScope || 'any';
    const rawUrl = req.url || '/';
    const norm = normalizeGatewayUrl(rawUrl);
    if (!norm) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        return res.end('Bad Request');
    }
    const pathname = norm.pathname;
    const effectiveInputUrl = norm.normalizedRawUrl;
    const overHttps = isRequestOverHttps(req);

    if (pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'ok' }));
    }

    if (!isAllowedGatewayHostHeader(req, _serverConfig.enabled && (modeScope === 'server' || !pathname.startsWith('/s/')))) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden: untrusted Host header');
    }

    // 0. Server Mode Auth Endpoints (/_auth/login, /_auth/logout)
    if (pathname === '/_auth/login') {
        if (!_serverConfig.enabled || (modeScope !== 'any' && modeScope !== 'server')) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('Server Mode is not active on this port');
        }
        let nextRaw = '/';
        try { nextRaw = new URL(effectiveInputUrl, 'http://127.0.0.1').searchParams.get('next') || '/'; } catch (_) {}
        const nextPath = normalizeLoginNextPath(nextRaw);
        if (req.method === 'GET' || req.method === 'HEAD') {
            const curAuth = resolveAuthenticatedSession(req, req.socket);
            if (curAuth.ok && curAuth.isServerSession) {
                res.writeHead(302, { Location: nextPath, 'Cache-Control': 'no-store' });
                return res.end();
            }
            const hdrs = {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Frame-Options': 'DENY',
                'X-Content-Type-Options': 'nosniff',
                'Referrer-Policy': 'no-referrer',
                'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
            };
            if (overHttps) hdrs['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
            res.writeHead(200, hdrs);
            return res.end(req.method === 'HEAD' ? undefined : renderServerLoginHtml(nextPath, _serverConfig.domain));
        }
        if (req.method === 'POST') {
            if (!isSameOriginGatewayRequest(req)) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: false, error: 'Forbidden cross-origin login request' }));
            }
            const chunks = [];
            let bytes = 0;
            let aborted = false;
            req.on('data', (c) => {
                if (aborted) return;
                bytes += c.length;
                if (bytes > 16384) {
                    aborted = true;
                    if (!res.headersSent) { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"error":"Payload too large"}'); }
                    req.destroy();
                    return;
                }
                chunks.push(c);
            });
            req.on('end', () => {
                if (aborted) return;
                let username = '';
                let password = '';
                let bodyNext = nextPath;
                const rawBody = Buffer.concat(chunks).toString('utf8');
                const ct = String(req.headers['content-type'] || '').toLowerCase();
                try {
                    if (ct.includes('application/x-www-form-urlencoded')) {
                        const qs = new URLSearchParams(rawBody);
                        username = String(qs.get('username') || '').trim();
                        password = String(qs.get('password') || '');
                        bodyNext = normalizeLoginNextPath(qs.get('next') || nextPath);
                    } else {
                        const parsed = rawBody ? JSON.parse(rawBody) : {};
                        username = String(parsed.username || '').trim();
                        password = String(parsed.password || '');
                        bodyNext = normalizeLoginNextPath(parsed.next || nextPath);
                    }
                } catch (_) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ ok: false, error: 'Malformed login request' }));
                }

                const clientIp = getEffectiveClientIp(req, req.socket);
                if (checkServerLoginRateLimit(clientIp, username)) {
                    logTraffic(`[SERVER_AUTH_LOCKOUT] ip=${clientIp} user=${username.slice(0, 24)}`);
                    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '600', 'Cache-Control': 'no-store' });
                    return res.end(JSON.stringify({ ok: false, error: 'Too many failed login attempts. Try again later.' }));
                }

                const userOk = safeTimingEqual(username, _serverConfig.username);
                const passOk = verifyServerPassword(password, _serverConfig.passwordSalt, _serverConfig.passwordHash);
                if (!userOk || !passOk) {
                    recordServerLoginFailure(clientIp, username);
                    logTraffic(`[SERVER_AUTH_FAIL] ip=${clientIp}`);
                    if (ct.includes('application/x-www-form-urlencoded')) {
                        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
                        return res.end(renderServerLoginHtml(bodyNext, _serverConfig.domain, 'Invalid username or password.'));
                    }
                    res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                    return res.end(JSON.stringify({ ok: false, error: 'Invalid username or password.' }));
                }

                const uaHash = hashUserAgent(req.headers?.['user-agent'] || '');
                if (_serverConfig.lockFirstDevice && _serverSessions.size >= 1) {
                    const existing = _serverSessions.values().next().value;
                    if (existing && (existing.boundIp !== clientIp || existing.uaHash !== uaHash)) {
                        res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                        return res.end(JSON.stringify({ ok: false, error: 'Server access is currently locked to another active device.' }));
                    }
                }

                clearServerLoginFailures(clientIp, username);
                const srvSid = crypto.randomBytes(32).toString('base64url');
                const uaLabel = summarizeUserAgent(req.headers?.['user-agent'] || '');
                const now = Date.now();
                const expiresAt = _serverConfig.ttlMinutes > 0 ? now + _serverConfig.ttlMinutes * 60000 : 0;
                _serverSessions.set(srvSid, {
                    sessionId: srvSid,
                    username: _serverConfig.username,
                    boundIp: clientIp,
                    uaHash,
                    uaLabel,
                    lastIp: clientIp,
                    lastSeenAt: now,
                    httpActiveUntil: now + ACTIVE_CONN_HTTP_WINDOW_MS,
                    wsSockets: new Set(),
                    createdAt: now,
                    expiresAt,
                });
                persistServerConfigSync(options);
                recordShareHistoryEvent({
                    ts: now,
                    type: 'connected',
                    targetType: 'server',
                    scope: 'server',
                    sessionKey: sessionKeyOf(srvSid),
                    title: _serverConfig.domain ? `Server (${_serverConfig.domain})` : 'Server Mode',
                    username: _serverConfig.username,
                    ip: clientIp,
                    ua: uaLabel,
                    expiresAt,
                    details: 'Signed in via /_auth/login',
                }, options);
                logTraffic(`[SERVER_AUTH_OK] user=${_serverConfig.username} ip=${clientIp} https=${overHttps}`);

                const lsAuth = options.lsAuthOverride || getLanguageServerAuth();
                void mintLsBootstrapToken(lsAuth, options).then((bootTok) => {
                    const dest = bootTok ? `${bodyNext}#t=${encodeURIComponent(bootTok)}` : bodyNext;
                    const cookieStr = `agy_srv_sid=${encodeURIComponent(srvSid)}; Path=/; HttpOnly; SameSite=Lax${overHttps ? '; Secure' : ''}`;
                    if (ct.includes('application/x-www-form-urlencoded')) {
                        res.writeHead(302, { 'Set-Cookie': cookieStr, Location: dest, 'Cache-Control': 'no-store' });
                        return res.end();
                    }
                    res.writeHead(200, { 'Set-Cookie': cookieStr, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                    return res.end(JSON.stringify({ ok: true, redirect: dest }));
                });
            });
            return;
        }
        res.writeHead(405, { 'Content-Type': 'text/plain' });
        return res.end('Method Not Allowed');
    }

    if (pathname === '/_auth/logout' && req.method === 'POST') {
        if (modeScope !== 'any' && modeScope !== 'server') {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('Not Found');
        }
        if (!isSameOriginGatewayRequest(req)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'Forbidden cross-origin logout request' }));
        }
        const cookies = parseCookies(req.headers.cookie || '');
        const srvSid = cookies.agy_srv_sid || '';
        const removedSess = srvSid ? _serverSessions.get(srvSid) : null;
        if (srvSid && _serverSessions.delete(srvSid)) {
            if (removedSess?.wsSockets) {
                for (const wsSock of removedSess.wsSockets) { try { wsSock.destroy(); } catch (_) {} }
                removedSess.wsSockets.clear();
            }
            persistServerConfigSync(options);
            recordShareHistoryEvent({
                type: 'revoked',
                targetType: 'server',
                scope: 'server',
                sessionKey: sessionKeyOf(srvSid),
                title: _serverConfig.domain ? `Server (${_serverConfig.domain})` : 'Server Mode',
                username: removedSess?.username || _serverConfig.username,
                ip: getEffectiveClientIp(req, req.socket),
                details: 'Signed out',
            }, options);
        }
        const clearCookie = `agy_srv_sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${overHttps ? '; Secure' : ''}`;
        res.writeHead(200, { 'Set-Cookie': clearCookie, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, redirect: '/_auth/login' }));
    }

    // 1. Entry link: GET /s/<token> -> set HttpOnly bound session cookie & redirect to /c/<cascadeId>
    if (pathname.startsWith('/s/')) {
        if (modeScope === 'server') {
            res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
            return res.end(renderEntryBlockedHtml('Server Mode Port', 'Share /s/ links are disabled on the Server Mode port. Open Server Mode at /_auth/login.'));
        }
        const clientIp = getEffectiveClientIp(req, req.socket) || 'guest';
        if (isEntryRateLimited(clientIp)) {
            res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '60' });
            return res.end('Too Many Requests');
        }
        const token = (pathname.slice(3).split('/')[0] || '').trim();
        const share = _shares.get(token);
        if (!share || share.revoked || (share.expiresAt > 0 && Date.now() >= share.expiresAt)) {
            recordEntryFailure(clientIp);
            res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
            return res.end(renderEntryBlockedHtml('Share Link Expired or Revoked', 'Ask the host to generate a new Antigravity chat share link.'));
        }
        if (modeScope !== 'any' && share.scope !== modeScope) {
            res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
            return res.end(renderEntryBlockedHtml('Wrong Share Mode Port', `This port only serves ${modeScope} share links.`));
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
        const cookieName = modeScope === 'chat' ? 'agy_chat_sid' : (modeScope === 'full' ? 'agy_full_sid' : 'agy_share_sid');
        const existingSid = existingCookies[cookieName] || existingCookies.agy_share_sid || '';
        const existingSess = existingSid ? _sessions.get(existingSid) : null;
        const uaHash = hashUserAgent(req.headers?.['user-agent'] || '');
        const uaLabel = summarizeUserAgent(req.headers?.['user-agent'] || '');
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

        const now = Date.now();
        let sidToSet = isSameExistingViewer ? existingSess.sessionId : '';
        if (!sidToSet) {
            sidToSet = crypto.randomBytes(24).toString('base64url');
            const sessObj = {
                sessionId: sidToSet,
                shareToken: token,
                boundIp: clientIp,
                uaHash,
                uaLabel,
                lastIp: clientIp,
                lastSeenAt: now,
                httpActiveUntil: now + ACTIVE_CONN_HTTP_WINDOW_MS,
                createdAt: now,
            };
            _sessions.set(sidToSet, sessObj);
            share.sessions.set(sidToSet, sessObj);
        } else {
            existingSess.lastIp = clientIp;
            existingSess.uaLabel = uaLabel || existingSess.uaLabel;
            existingSess.lastSeenAt = now;
            existingSess.httpActiveUntil = now + ACTIVE_CONN_HTTP_WINDOW_MS;
        }
        share.lastIp = clientIp;
        share.lastActivityAt = now;
        if (share.oneTime) {
            share.entryConsumed = true;
            share.entryConsumedAt = now;
        }
        if (share.viewers.size < MAX_VIEWERS_PER_SHARE) {
            share.viewers.add(clientIp);
        }
        recordShareHistoryEvent({
            ts: now,
            type: 'connected',
            targetType: 'share',
            scope: share.scope,
            tokenHint: tokenHint(token),
            sessionKey: sessionKeyOf(sidToSet),
            cascadeId: share.cascadeId,
            title: resolveRealTitle(share.cascadeId, share.title, share.scope, options),
            ip: clientIp,
            ua: uaLabel,
            details: 'Opened via /s/ link',
        }, { ...options, deferPersist: true });
        persistSharesSync(options);
        const dest = share.scope === 'full'
            ? (share.cascadeId ? `/c/${encodeURIComponent(share.cascadeId)}` : '/')
            : `/c/${encodeURIComponent(share.cascadeId)}`;
        const cookieNameOut = modeScope === 'chat' ? 'agy_chat_sid' : (modeScope === 'full' ? 'agy_full_sid' : 'agy_share_sid');
        const finishRedirect = (bootTok) => {
            const loc = (share.scope === 'full' && bootTok) ? `${dest}#t=${encodeURIComponent(bootTok)}` : dest;
            res.writeHead(302, {
                'Set-Cookie': `${cookieNameOut}=${encodeURIComponent(sidToSet)}; Path=/; HttpOnly; SameSite=Lax${overHttps ? '; Secure' : ''}`,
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
    const isRpc = CONNECT_RPC_PATH_RE.test(pathname);
    const authSess = resolveAuthenticatedSession(req, req.socket, modeScope);
    if (!authSess.ok) {
        const wantsHtml = _serverConfig.enabled &&
            (modeScope === 'any' || modeScope === 'server') &&
            authSess.status === 401 &&
            req.method === 'GET' &&
            !isRpc &&
            !pathname.startsWith('/api/') &&
            !pathname.startsWith('/_suite/') &&
            !pathname.startsWith('/_auth/') &&
            String(req.headers?.accept || '').toLowerCase().includes('text/html');
        if (wantsHtml) {
            const nextSafe = normalizeLoginNextPath(effectiveInputUrl);
            const loc = nextSafe === '/' ? '/_auth/login' : `/_auth/login?next=${encodeURIComponent(nextSafe)}`;
            res.writeHead(302, { Location: loc, 'Cache-Control': 'no-store' });
            return res.end();
        }
        res.writeHead(authSess.status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: authSess.error }));
    }
    const share = authSess.share;
    if (authSess.session) {
        const clientIp = getEffectiveClientIp(req, req.socket);
        const uaLabel = summarizeUserAgent(req.headers?.['user-agent'] || '');
        const nowTs = Date.now();
        authSess.session.lastIp = clientIp;
        authSess.session.lastSeenAt = nowTs;
        authSess.session.uaLabel = uaLabel || authSess.session.uaLabel;
        if (!pathname.startsWith('/api/share/list')) {
            authSess.session.httpActiveUntil = nowTs + ACTIVE_CONN_HTTP_WINDOW_MS;
        }
        if (!authSess.isServerSession && share) {
            share.lastIp = clientIp;
            share.lastActivityAt = nowTs;
        }
    }

    // Enforce same-origin check on all state-changing requests (CSRF protection)
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
        if (!isSameOriginGatewayMutationAllowed(req)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden cross-origin request on share gateway' }));
        }
    }

    // 2b. Serve authenticated Suite patch assets (RTL for all; Multi-Account & Experiments UI for Full Access only)
    if (pathname.startsWith('/_suite/')) {
        return serveSuiteAsset(pathname, share, res, req);
    }

    // 3. Route enforcement (Full Access allows all LS routes + authenticated local router API; Single Chat locks strictly to 1 chat)
    if (share.scope === 'full') {
        if (pathname.startsWith('/auth/mint')) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden route on share gateway' }));
        }
        if (pathname.startsWith('/api/share')) {
            return handleGatewayShareApi(req, res, pathname, effectiveInputUrl, share, options);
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

                    const finishPayload = (bootTok = '') => {
                        if (isHtml) {
                            resHeaders['x-frame-options'] = 'SAMEORIGIN';
                            resHeaders['x-content-type-options'] = 'nosniff';
                            resHeaders['referrer-policy'] = 'no-referrer';
                            let html = sanitizeHtmlHeadForBrowser(payloadBuf.toString('utf8'), share);
                            const inject = buildGuestInjectScript(share, { ...options, isRemoteClient: isRemoteBrowserClient(req, req.socket), bootstrapToken: bootTok });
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
                    };

                    if (isHtml && share.scope === 'full' && req.method === 'GET') {
                        const rawHtml = payloadBuf.toString('utf8');
                        const hasCsrf = /"?csrfToken"?\s*:\s*"[^"]+"/.test(rawHtml);
                        if (!hasCsrf) {
                            void mintLsBootstrapToken(lsAuth, options).then((tok) => finishPayload(tok));
                            return;
                        }
                    }
                    finishPayload('');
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
    const modeScope = options.modeScope || 'any';
    const norm = normalizeGatewayUrl(req.url || '/');
    if (!norm) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }
    if (!isAllowedGatewayHostHeader(req, _serverConfig.enabled && (modeScope === 'any' || modeScope === 'server'))) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }
    const authSess = resolveAuthenticatedSession(req, socket, modeScope);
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
    const clientIp = getEffectiveClientIp(req, socket);
    const uaLabel = summarizeUserAgent(req.headers?.['user-agent'] || '');
    let unregisterWs = null;
    const onWsConnected = (sock) => {
        const nowTs = Date.now();
        if (authSess.session) {
            authSess.session.lastIp = clientIp;
            authSess.session.lastSeenAt = nowTs;
            authSess.session.uaLabel = uaLabel || authSess.session.uaLabel;
            authSess.session.httpActiveUntil = 0;
        }
        if (!authSess.isServerSession && share) {
            share.lastIp = clientIp;
            share.lastActivityAt = nowTs;
        }
        unregisterWs = registerLiveConnection(sock, {
            ip: clientIp,
            ua: uaLabel,
            connectedAt: nowTs,
            shareToken: authSess.isServerSession ? '' : share.token,
            sessionId: authSess.session?.sessionId || '',
            isServerSession: authSess.isServerSession,
        });
        recordShareHistoryEvent({
            ts: nowTs,
            type: 'connected',
            targetType: authSess.isServerSession ? 'server' : 'share',
            scope: authSess.isServerSession ? 'server' : share.scope,
            tokenHint: authSess.isServerSession ? '' : tokenHint(share.token),
            sessionKey: sessionKeyOf(authSess.session?.sessionId),
            cascadeId: share.cascadeId || '',
            title: authSess.isServerSession
                ? (_serverConfig.domain ? `Server (${_serverConfig.domain})` : 'Server Mode')
                : resolveRealTitle(share.cascadeId, share.title, share.scope, options),
            username: authSess.isServerSession ? (authSess.session?.username || '') : '',
            ip: clientIp,
            ua: uaLabel,
            details: 'WebSocket connected',
        }, options);
    };
    const onWsClosed = () => {
        if (unregisterWs) unregisterWs();
    };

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
            onOpen: onWsConnected,
            onClose: onWsClosed,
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
        onWsConnected(socket);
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
        onWsClosed();
        if (share.wsSockets) share.wsSockets.delete(socket);
        try { upSock.destroy(); } catch (_) {}
    };
    const onUpEnd = () => {
        onWsClosed();
        if (share.wsSockets) share.wsSockets.delete(socket);
        try { socket.destroy(); } catch (_) {}
    };
    upSock.on('error', onUpEnd);
    upSock.on('end', onUpEnd);
    socket.on('error', onSockEnd);
    socket.on('end', onSockEnd);
    socket.on('close', onSockEnd);
    upSock.on('close', onUpEnd);
}

function ensureShareGatewayRunning(port = DEFAULT_SHARE_PORT, options = {}) {
    const desiredHost = options.host || process.env.ANTIGRAVITY_SHARE_HOST || '0.0.0.0';
    if (options.allowNewInstance) {
        const srv = http.createServer((req, res) => handleGatewayRequest(req, res, options));
        _extraServers.add(srv);
        srv.once('close', () => _extraServers.delete(srv));
        srv.on('upgrade', (req, socket, head) => handleGatewayUpgrade(req, socket, head, options));
        srv.on('connection', (sock) => {
            _activeSockets.add(sock);
            sock.on('close', () => _activeSockets.delete(sock));
        });
        srv.on('error', (err) => {
            logTraffic(`[SHARE_GW] Server error: ${err && err.message ? err.message : String(err)}`);
        });
        srv.listen(port, desiredHost, () => {
            const addr = srv.address();
            const actualPort = addr && typeof addr === 'object' ? addr.port : port;
            logTraffic(`[SHARE_GW] Test Share Gateway (${options.modeScope || 'any'}) listening on ${desiredHost}:${actualPort}`);
        });
        return { server: srv, port, modeScope: options.modeScope || 'any' };
    }

    const modeScope = options.modeScope || 'chat';
    const targetPort = Number(port || _modePorts[modeScope] || defaultPortForScope(modeScope));
    const existing = _modeGateways.get(modeScope);
    if (existing) {
        if (existing.port === targetPort && existing.host === desiredHost) {
            return { server: existing.server, port: existing.port, modeScope };
        }
        stopShareGateway(modeScope);
    }

    const sockets = new Set();
    const modeOpts = { ...options, modeScope, listenerPort: targetPort };
    const srv = http.createServer((req, res) => handleGatewayRequest(req, res, modeOpts));
    srv.on('upgrade', (req, socket, head) => handleGatewayUpgrade(req, socket, head, modeOpts));
    srv.on('connection', (sock) => {
        sockets.add(sock);
        _activeSockets.add(sock);
        sock.on('close', () => { sockets.delete(sock); _activeSockets.delete(sock); });
    });
    srv.on('error', (err) => {
        logTraffic(`[SHARE_GW:${modeScope}] Server error: ${err && err.message ? err.message : String(err)}`);
    });
    const entry = { server: srv, port: targetPort, host: desiredHost, sockets, modeScope };
    _modeGateways.set(modeScope, entry);
    srv.listen(targetPort, desiredHost, () => {
        const addr = srv.address();
        const actualPort = addr && typeof addr === 'object' ? addr.port : targetPort;
        entry.port = actualPort;
        if (modeScope === 'chat') {
            _gatewayServer = srv;
            _gatewayPort = actualPort;
            _gatewayHost = desiredHost;
        }
        logTraffic(`[SHARE_GW:${modeScope}] Listening on ${desiredHost}:${actualPort}`);
    });
    if (modeScope === 'chat') {
        _gatewayServer = srv;
        _gatewayPort = targetPort;
        _gatewayHost = desiredHost;
    }
    return { server: srv, port: targetPort, modeScope };
}

function getServerConfig() {
    initPersistedServerConfig();
    const srvGw = _modeGateways.get('server');
    const port = Number(_serverConfig.port || srvGw?.port || _modePorts.server || DEFAULT_SERVER_PORT);
    const domain = _serverConfig.domain || '';
    const bindIp = _serverConfig.bindIp || '0.0.0.0';
    const allIfaces = getLanInterfaces();
    const concreteIfaces = allIfaces.filter((x) => x.ip !== '0.0.0.0' && x.ip !== '127.0.0.1');
    const primaryConcrete = (bindIp !== '0.0.0.0') ? bindIp : (concreteIfaces[0]?.ip || '127.0.0.1');
    const directUrl = `http://${primaryConcrete}:${port}`;
    const publicUrl = formatDomainPublicUrl(domain) || directUrl;
    const urls = bindIp === '0.0.0.0'
        ? concreteIfaces.map((x) => ({ ip: x.ip, iface: x.iface, label: x.label, url: `http://${x.ip}:${port}` }))
        : [{ ip: bindIp, iface: '', label: bindIp, url: `http://${bindIp}:${port}` }];
    if (!urls.length) {
        urls.push({ ip: '127.0.0.1', iface: 'lo', label: '127.0.0.1 (Localhost)', url: `http://127.0.0.1:${port}` });
    }
    if (domain) {
        urls.unshift({ ip: domain, iface: 'nginx', label: `https://${domain} (Nginx)`, url: publicUrl });
    }
    const now = Date.now();
    const activeEntries = [];
    let firstIp = '';
    for (const s of _serverSessions.values()) {
        if (!s || (s.expiresAt > 0 && now >= s.expiresAt)) continue;
        activeEntries.push(s);
        if (!firstIp && s.boundIp) firstIp = s.boundIp;
    }
    const snap = buildConnectionSnapshot(activeEntries, (m) => m.isServerSession, now);
    return {
        enabled: Boolean(_serverConfig.enabled),
        running: Boolean(srvGw),
        username: _serverConfig.username || 'admin',
        hasPassword: Boolean(_serverConfig.passwordSalt && _serverConfig.passwordHash),
        domain,
        bindIp,
        port,
        ttlMinutes: Number(_serverConfig.ttlMinutes || 720),
        trustProxy: Boolean(_serverConfig.trustProxy),
        strictDomainOnly: Boolean(_serverConfig.strictDomainOnly),
        lockFirstDevice: Boolean(_serverConfig.lockFirstDevice),
        activeSessions: activeEntries.length,
        boundIp: firstIp,
        isConnected: snap.isConnected,
        liveWsCount: snap.liveWsCount,
        connectedIps: snap.connectedIps,
        lastIp: snap.lastIp || firstIp,
        lastSeenAt: snap.lastSeenAt,
        sessions: snap.connections,
        directUrl,
        publicUrl,
        urls,
        updatedAt: _serverConfig.updatedAt || 0,
    };
}

function revokeAllServerSessions(options = {}, targetSessionKey = '') {
    initPersistedServerConfig(options);
    let count = 0;
    const sk = String(targetSessionKey || '').trim();
    if (sk) {
        for (const [sid, sess] of _serverSessions.entries()) {
            if (sessionKeyOf(sid) !== sk) continue;
            if (sess?.wsSockets) {
                for (const wsSock of sess.wsSockets) { try { wsSock.destroy(); } catch (_) {} }
                sess.wsSockets.clear();
            }
            _serverSessions.delete(sid);
            count += 1;
            recordShareHistoryEvent({
                type: 'revoked',
                targetType: 'server',
                scope: 'server',
                sessionKey: sk,
                title: _serverConfig.domain ? `Server (${_serverConfig.domain})` : 'Server Mode',
                username: sess?.username || _serverConfig.username,
                ip: sess?.lastIp || sess?.boundIp || '',
                details: 'Session manually revoked',
            }, { ...options, deferPersist: true });
        }
    } else {
        count = _serverSessions.size;
        for (const sess of _serverSessions.values()) {
            if (sess?.wsSockets) {
                for (const wsSock of sess.wsSockets) { try { wsSock.destroy(); } catch (_) {} }
                sess.wsSockets.clear();
            }
        }
        _serverSessions.clear();
        for (const sock of _activeSockets) {
            try { sock.destroy(); } catch (_) {}
        }
        _activeSockets.clear();
        recordShareHistoryEvent({
            type: 'revoked',
            targetType: 'server',
            scope: 'server',
            title: _serverConfig.domain ? `Server (${_serverConfig.domain})` : 'Server Mode',
            username: _serverConfig.username,
            details: `Terminated ${count} active session(s)`,
        }, { ...options, deferPersist: true });
    }
    persistServerConfigSync(options);
    persistSharesSync(options);
    logTraffic(`[SERVER_SESSIONS_REVOKED] count=${count} single=${Boolean(sk)}`);
    return { ok: true, revokedCount: count, server: getServerConfig() };
}

function updateServerConfig(patch = {}, options = {}) {
    initPersistedShares(options);
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : _serverConfig.enabled;
    const nextUser = typeof patch.username === 'string' ? patch.username.trim() : _serverConfig.username;
    if (!nextUser || nextUser.length < 2 || nextUser.length > 64 || !/^[A-Za-z0-9._@-]+$/.test(nextUser)) {
        return { ok: false, error: 'Username must be 2-64 safe characters (letters, digits, ., _, @, -)' };
    }
    const newPassword = typeof patch.password === 'string' ? patch.password : '';
    let nextSalt = _serverConfig.passwordSalt;
    let nextHash = _serverConfig.passwordHash;
    if (newPassword) {
        if (newPassword.length < 8) {
            return { ok: false, error: 'Server password must be at least 8 characters' };
        }
        const hashed = hashServerPassword(newPassword);
        nextSalt = hashed.salt;
        nextHash = hashed.hash;
    } else if (nextEnabled && (!nextSalt || !nextHash)) {
        return { ok: false, error: 'Please set a password (min 8 chars) before enabling Server Mode' };
    }

    let nextDomain = _serverConfig.domain;
    if (patch.domain !== undefined) {
        const rawDom = String(patch.domain || '').trim();
        if (rawDom) {
            const normDom = normalizeServerDomain(rawDom);
            if (!normDom) return { ok: false, error: 'Invalid custom domain hostname' };
            nextDomain = normDom;
        } else {
            nextDomain = '';
        }
    }

    const nextPort = patch.port !== undefined
        ? normalizeModePort(patch.port, _modePorts.server)
        : _serverConfig.port;
    if (!options.skipServerStart && (nextPort === _modePorts.chat || nextPort === _modePorts.full)) {
        return { ok: false, error: `Port ${nextPort} is already assigned to ${nextPort === _modePorts.chat ? 'Single Chat' : 'Full Access'} mode — each mode must have a separate port` };
    }

    const lanIps = getLanAddresses();
    let nextBindIp = _serverConfig.bindIp || '0.0.0.0';
    if (typeof patch.bindIp === 'string' && patch.bindIp.trim()) {
        const cand = patch.bindIp.trim();
        if (cand === '0.0.0.0' || cand === '127.0.0.1' || lanIps.includes(cand)) nextBindIp = cand;
    }

    const nextTtl = patch.ttlMinutes !== undefined
        ? Math.max(15, Math.min(43200, Math.round(Number(patch.ttlMinutes) || 720)))
        : _serverConfig.ttlMinutes;
    const nextTrustProxy = patch.trustProxy !== undefined ? Boolean(patch.trustProxy) : _serverConfig.trustProxy;
    const nextStrictDomain = patch.strictDomainOnly !== undefined ? Boolean(patch.strictDomainOnly) : _serverConfig.strictDomainOnly;
    const nextLockDevice = patch.lockFirstDevice !== undefined ? Boolean(patch.lockFirstDevice) : _serverConfig.lockFirstDevice;

    const wasEnabled = _serverConfig.enabled;
    const credsChanged = Boolean(newPassword) || nextUser !== _serverConfig.username;
    const srvGw = _modeGateways.get('server');
    const listenerChanged = !srvGw || srvGw.port !== nextPort || srvGw.host !== nextBindIp;

    _serverConfig = {
        enabled: nextEnabled,
        username: nextUser,
        passwordSalt: nextSalt,
        passwordHash: nextHash,
        domain: nextDomain,
        bindIp: nextBindIp,
        port: nextPort,
        ttlMinutes: nextTtl,
        trustProxy: nextTrustProxy,
        strictDomainOnly: nextStrictDomain,
        lockFirstDevice: nextLockDevice,
        updatedAt: Date.now(),
    };
    if (!options.skipServerStart) {
        _modePorts.server = nextPort;
    }

    if (!nextEnabled || credsChanged) {
        for (const sess of _serverSessions.values()) {
            if (sess?.wsSockets) {
                for (const wsSock of sess.wsSockets) { try { wsSock.destroy(); } catch (_) {} }
                sess.wsSockets.clear();
            }
        }
        _serverSessions.clear();
        _loginFailures.clear();
    }
    persistServerConfigSync(options);
    persistSharesSync(options);
    if (nextEnabled && (!wasEnabled || credsChanged || patch.domain !== undefined)) {
        recordShareHistoryEvent({
            type: 'created',
            targetType: 'server',
            scope: 'server',
            title: nextDomain ? `Server (${nextDomain})` : 'Server Mode',
            username: nextUser,
            ip: nextDomain || `${nextBindIp}:${nextPort}`,
            details: nextDomain ? `Configured for domain ${nextDomain}` : `Enabled on ${nextBindIp}:${nextPort}`,
        }, options);
    } else if (wasEnabled && !nextEnabled) {
        recordShareHistoryEvent({
            type: 'revoked',
            targetType: 'server',
            scope: 'server',
            title: 'Server Mode',
            username: nextUser,
            details: 'Server Mode disabled',
        }, options);
    }

    if (!options.skipServerStart) {
        if (nextEnabled) {
            if (srvGw && listenerChanged && !options.allowNewInstance) {
                stopShareGateway('server');
            }
            ensureShareGatewayRunning(nextPort, { ...options, modeScope: 'server', host: nextBindIp });
        } else if (wasEnabled || _modeGateways.has('server')) {
            stopShareGateway('server');
        }
    }
    logTraffic(`[SERVER_MODE_CONFIG] enabled=${nextEnabled} user=${nextUser} domain=${nextDomain || 'none'} bind=${nextBindIp}:${nextPort} strict=${nextStrictDomain}`);
    return { ok: true, server: getServerConfig(), ports: { ..._modePorts } };
}

function updateModePorts(patch = {}, options = {}) {
    initPersistedShares(options);
    const nextChat = patch.chat !== undefined ? normalizeModePort(patch.chat, _modePorts.chat) : _modePorts.chat;
    const nextFull = patch.full !== undefined ? normalizeModePort(patch.full, _modePorts.full) : _modePorts.full;
    const nextServer = patch.server !== undefined ? normalizeModePort(patch.server, _modePorts.server) : _modePorts.server;
    if (new Set([nextChat, nextFull, nextServer]).size !== 3) {
        return { ok: false, error: 'Single Chat, Full Access, and Server Mode must each use a unique port' };
    }
    const changed = {
        chat: nextChat !== _modePorts.chat,
        full: nextFull !== _modePorts.full,
        server: nextServer !== _modePorts.server,
    };
    _modePorts = { chat: nextChat, full: nextFull, server: nextServer };
    _serverConfig.port = nextServer;
    persistSharesSync(options);
    persistServerConfigSync(options);
    if (!options.skipServerStart) {
        if (changed.chat && _modeGateways.has('chat')) {
            ensureShareGatewayRunning(nextChat, { ...options, modeScope: 'chat' });
        }
        if (changed.full && _modeGateways.has('full')) {
            ensureShareGatewayRunning(nextFull, { ...options, modeScope: 'full' });
        }
        if (changed.server && (_serverConfig.enabled || _modeGateways.has('server'))) {
            ensureShareGatewayRunning(nextServer, { ...options, modeScope: 'server', host: _serverConfig.bindIp || '0.0.0.0' });
        }
    }
    logTraffic(`[MODE_PORTS_UPDATE] chat=${nextChat} full=${nextFull} server=${nextServer}`);
    return { ok: true, ports: { ..._modePorts }, server: getServerConfig() };
}

function stopShareGateway(targetScope = null) {
    if (targetScope) {
        const entry = _modeGateways.get(targetScope);
        if (!entry) return false;
        _modeGateways.delete(targetScope);
        if (entry.server === _gatewayServer) _gatewayServer = null;
        for (const sock of entry.sockets) {
            try { sock.destroy(); } catch (_) {}
        }
        entry.sockets.clear();
        try { entry.server.closeAllConnections?.(); } catch (_) {}
        try { entry.server.close(); } catch (_) {}
        logTraffic(`[SHARE_GW:${targetScope}] Stopped`);
        return true;
    }
    let stoppedAny = false;
    for (const [sc, entry] of Array.from(_modeGateways.entries())) {
        _modeGateways.delete(sc);
        for (const sock of entry.sockets) {
            try { sock.destroy(); } catch (_) {}
        }
        entry.sockets.clear();
        try { entry.server.closeAllConnections?.(); } catch (_) {}
        try { entry.server.close(); } catch (_) {}
        stoppedAny = true;
    }
    for (const sock of _activeSockets) {
        try { sock.destroy(); } catch (_) {}
    }
    _activeSockets.clear();
    for (const srv of Array.from(_extraServers)) {
        _extraServers.delete(srv);
        try { srv.closeAllConnections?.(); } catch (_) {}
        try { srv.close(); } catch (_) {}
        stoppedAny = true;
    }
    if (_gatewayServer) {
        const srv = _gatewayServer;
        _gatewayServer = null;
        try { srv.closeAllConnections?.(); } catch (_) {}
        try { srv.close(); } catch (_) {}
        stoppedAny = true;
    }
    if (stoppedAny) logTraffic('[SHARE_GW] All gateway listeners stopped');
    return stoppedAny;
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
    const allowShare = scope === 'full' ? (params.allowShare !== undefined ? Boolean(params.allowShare) : true) : false;
    const accountEmail = (typeof params.accountEmail === 'string' && isValidEmailIdentifier(params.accountEmail.trim()))
        ? params.accountEmail.trim()
        : '';
    const ttlMinutes = Math.max(0, Math.min(10080, Number(params.ttlMinutes ?? 60) || 0));
    const lanIps = getLanAddresses();
    const requestedIp = typeof params.lanIp === 'string' ? params.lanIp.trim() : '';
    const wantsDomain = Boolean(params.useDomain) || requestedIp === 'domain';
    const useDomain = Boolean(wantsDomain && _serverConfig.domain);
    const lanIp = (requestedIp === '0.0.0.0' || (requestedIp && lanIps.includes(requestedIp)))
        ? requestedIp
        : (wantsDomain ? '127.0.0.1' : (lanIps.find((ip) => ip !== '0.0.0.0' && ip !== '127.0.0.1') || lanIps.find((ip) => ip !== '0.0.0.0') || '127.0.0.1'));

    const rawMaxViewers = params.maxViewers !== undefined ? Number(params.maxViewers) : (params.lockFirstDevice ? 1 : 0);
    const maxViewers = Number.isFinite(rawMaxViewers) ? Math.max(0, Math.min(100, Math.round(rawMaxViewers))) : 0;
    const oneTime = Boolean(params.oneTime);

    if (params.port !== undefined && !options.skipServerStart) {
        const reqPort = normalizeModePort(params.port, _modePorts[scope]);
        for (const other of ['chat', 'full', 'server']) {
            if (other !== scope && _modePorts[other] === reqPort) {
                return { ok: false, error: `Port ${reqPort} is already assigned to ${other} mode — choose a separate port` };
            }
        }
        _modePorts[scope] = reqPort;
    }

    const token = crypto.randomBytes(24).toString('base64url');
    const now = Date.now();
    const resolvedTitle = resolveRealTitle(cascadeId, params.title, scope, options);
    const share = {
        token,
        scope,
        cascadeId,
        title: resolvedTitle,
        mode,
        allowFiles,
        allowFileWrite,
        allowCommands,
        allowShare,
        accountEmail,
        lanIp,
        useDomain,
        maxViewers,
        oneTime,
        entryConsumed: false,
        entryConsumedAt: 0,
        createdAt: now,
        expiresAt: ttlMinutes > 0 ? now + ttlMinutes * 60000 : 0,
        lastIp: '',
        lastActivityAt: 0,
        revoked: false,
        viewers: new Set(),
        sessions: new Map(),
        wsSockets: new Set(),
    };
    _shares.set(token, share);

    if (!options.skipServerStart) {
        ensureShareGatewayRunning(_modePorts[scope], { ...options, modeScope: scope });
    }
    recordShareHistoryEvent({
        ts: now,
        type: 'created',
        targetType: 'share',
        scope,
        tokenHint: tokenHint(token),
        cascadeId,
        title: resolvedTitle,
        ip: useDomain ? _serverConfig.domain : lanIp,
        expiresAt: share.expiresAt,
        details: scope === 'full' ? `Full Access (:${_modePorts.full})` : `${mode} share (:${_modePorts.chat})`,
    }, { ...options, deferPersist: true });
    persistSharesSync(options);
    logTraffic(`[SHARE_CREATE] scope=${scope} port=${_modePorts[scope]} cascade=${cascadeId || 'all'} mode=${mode} files=${allowFiles} write=${allowFileWrite} cmds=${allowCommands} allowShare=${allowShare} acct=${accountEmail || 'inherit'} ip=${lanIp} domain=${useDomain} maxV=${maxViewers} oneTime=${oneTime}`);
    return { ok: true, share: sanitizeShareForClient(share, options), ports: { ..._modePorts } };
}

function updateShare(token, patch = {}) {
    pruneExpiredShares();
    const sh = _shares.get(String(token || '').trim());
    if (!sh || sh.revoked) return { ok: false, error: 'Share not found' };
    const prevMode = sh.mode;
    const prevFiles = sh.allowFiles;
    const prevWrite = sh.allowFileWrite;
    const prevCmds = sh.allowCommands;
    const prevAllowShare = Boolean(sh.allowShare);
    if (patch.mode === 'readonly' || patch.mode === 'interactive') sh.mode = patch.mode;
    if (typeof patch.allowFiles === 'boolean') sh.allowFiles = patch.allowFiles;
    if (typeof patch.allowFileWrite === 'boolean') sh.allowFileWrite = patch.allowFileWrite;
    if (typeof patch.allowCommands === 'boolean') sh.allowCommands = patch.allowCommands;
    if (sh.scope === 'full' && typeof patch.allowShare === 'boolean') sh.allowShare = patch.allowShare;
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
        (prevCmds && !sh.allowCommands) ||
        (prevAllowShare && !sh.allowShare)
    );
    if (downgraded) {
        // Force active streaming RPCs (e.g. terminal / file watchers) to reconnect under the stricter policy
        closeShareSockets(sh);
    }
    persistSharesSync();
    logTraffic(`[SHARE_UPDATE] token=...${sh.token.slice(-6)} mode=${sh.mode} files=${sh.allowFiles} write=${sh.allowFileWrite} cmds=${sh.allowCommands} allowShare=${sh.allowShare} acct=${sh.accountEmail || 'inherit'} maxV=${sh.maxViewers} oneTime=${sh.oneTime}`);
    return { ok: true, share: sanitizeShareForClient(sh) };
}

function revokeShare(token) {
    initPersistedShares();
    const t = String(token || '').trim();
    const sh = _shares.get(t);
    if (!sh) return { ok: false, error: 'Share not found' };
    sh.revoked = true;
    closeShareSockets(sh);
    deleteShareSessions(sh);
    _shares.delete(t);
    recordShareHistoryEvent({
        type: 'revoked',
        targetType: 'share',
        scope: sh.scope,
        tokenHint: tokenHint(t),
        cascadeId: sh.cascadeId,
        title: resolveRealTitle(sh.cascadeId, sh.title, sh.scope),
        ip: sh.lastIp || sh.lanIp,
        expiresAt: sh.expiresAt,
        details: 'Manually revoked',
    }, { deferPersist: true });
    persistSharesSync();
    logTraffic(`[SHARE_REVOKE] cascade=${sh.cascadeId} token=...${t.slice(-6)}`);
    const scCounts = countSharesByScope();
    if (scCounts[sh.scope] === 0 && _modeGateways.has(sh.scope)) stopShareGateway(sh.scope);
    if (_shares.size === 0 && !_serverConfig.enabled && _gatewayServer) stopShareGateway();
    return { ok: true, revoked: true, activeCount: _shares.size };
}

function listShares(cascadeIdFilter = '', options = {}) {
    pruneExpiredShares();
    const out = [];
    let limitedCount = 0;
    let fullCount = 0;
    for (const sh of _shares.values()) {
        if (sh.scope === 'full') fullCount += 1;
        else limitedCount += 1;
        if (cascadeIdFilter && sh.cascadeId !== cascadeIdFilter) continue;
        out.push(sanitizeShareForClient(sh, options));
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    const lsAuth = getLanguageServerAuth();
    const lanInterfaces = getLanInterfaces();
    const activeCid = String(options.activeCascadeId || '').trim();
    const activeTitle = (activeCid && isValidCascadeId(activeCid)) ? resolveRealTitle(activeCid, '', 'chat', options) : '';
    return {
        ok: true,
        shares: out,
        history: getShareHistory(200),
        counts: { total: limitedCount + fullCount, limited: limitedCount, full: fullCount, server: _serverConfig.enabled ? 1 : 0 },
        lanIps: lanInterfaces.map((x) => x.ip),
        lanInterfaces,
        serverDomain: _serverConfig.domain || '',
        activeTitle,
        port: _modePorts.chat,
        ports: { ..._modePorts },
        runningModes: {
            chat: _modeGateways.has('chat'),
            full: _modeGateways.has('full'),
            server: _modeGateways.has('server'),
        },
        running: _modeGateways.size > 0 || Boolean(_gatewayServer),
        lsConnected: Boolean(lsAuth && lsAuth.port > 0),
    };
}

function clearAllSharesForTest() {
    for (const sh of _shares.values()) closeShareSockets(sh);
    _shares.clear();
    _sessions.clear();
    _serverSessions.clear();
    _loginFailures.clear();
    _liveConnMeta.clear();
    _shareHistory.length = 0;
    _failedEntryAttempts.clear();
    _sharesLoaded = false;
    _serverConfigLoaded = false;
    _activeSharesFile = '';
    _activeServerConfigFile = '';
    _modePorts = { chat: DEFAULT_CHAT_PORT, full: DEFAULT_FULL_PORT, server: DEFAULT_SERVER_PORT };
    _serverConfig = defaultServerConfig();
    _bridgeLsAuth = null;
    stopShareGateway();
}

module.exports = {
    DEFAULT_SHARE_PORT,
    DEFAULT_CHAT_PORT,
    DEFAULT_FULL_PORT,
    DEFAULT_SERVER_PORT,
    setLanguageServerAuthProvider,
    setBridgeLsAuth,
    getLanguageServerAuth,
    initPersistedShares,
    resetSharesMemoryForTest,
    getServerConfig,
    updateServerConfig,
    updateModePorts,
    revokeAllServerSessions,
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

package sharegw

import (
	"encoding/json"
	"regexp"
	"strings"
)

// RPCDecision captures the fail-closed ConnectRPC access control verdict for one request or WS frame.
type RPCDecision struct {
	Allowed           bool
	Status            int
	Reason            string
	Method            string
	FilterList        bool
	FilterSummaries   bool
	EmptySafeResponse bool
}

func toSet(items ...string) map[string]bool {
	m := make(map[string]bool, len(items))
	for _, it := range items {
		m[it] = true
	}
	return m
}

var alwaysBlockedMethods = toSet(
	"StartCascade", "DeleteCascadeTrajectory", "ForkConversation", "CreateAgentRemoteSession",
	"CreateProject", "DeleteProject", "CreateMagicProject", "CreateScratchProjectFolder",
	"CreateWorktree", "DeleteWorktree", "CreateCitcWorkspace", "AddTrackedWorkspace",
	"CloneGitHubRepo", "DeleteAllUserData", "DeleteAgent", "DeleteAgentMessage",
	"DeleteCascadeMemory", "DeleteSkill", "DeleteRemoteSkill", "DeletePlugin",
	"DeleteTrigger", "CreateTrigger", "UpdateTrigger", "InstallCascadePlugin",
	"AuthLogout", "CancelLogin", "GetHubOAuthAccessTokenHeadless",
	"StartMcpOAuthSignIn", "CompleteMcpOAuth", "DisconnectMcpOAuth", "StartPluginAuthSignIn",
	"DisconnectRemotePlugin", "UpdatePermissionSettings",
	"CreateCustomizationFile", "UpdateCustomization", "UpdateCustomizationPathsFile",
	"UpdateAgentConfig", "UpdateAgent", "EnableAgent", "DisableAgent", "ApplyUpdate",
	"CreateDebugBundle", "DumpFlightRecorder", "DumpPprof", "CreateTrajectoryShare",
	"StartBattleMode", "EndBattleMode", "EliminateBattleModeArm", "JetboxDeleteSummary",
	"JetboxWriteState", "JetboxWriteSummary", "SetUserSettings", "SetUserInfo",
	"SetMendelFlagOverrides", "SignInPluginAuthProvider", "SignOutPluginAuthProvider",
	"SubmitLoginAuthCode", "SearchConversations", "SmartFocusConversation",
	"SetBrowserOpenConversation", "Restart", "SimulateSegFault", "Exit",
	"SetCloudCodeURL", "SetWorkingDirectories", "SetWorkspaceTrust",
	"RemoveTrackedWorkspace", "SetAgentWorkspacePermissions", "SetDefaultPluginAuthAccount",
	"SetPluginAuthAccountLabel", "SetAgentTriggerPaused", "ToggleMcpServer",
	"RefreshMcpServers", "RevokePluginPermissionGrant", "SelectLicense", "SelfAssignLicense",
	"InstallCustomization", "UploadRemoteSkill", "UploadToDrive", "CreateRemoteAgent",
	"ClaimBankedQuotaReset", "ManageSidecar", "ManageConversationSidecar",
	"SwitchLoginToAuthCode", "Login",
	"SetGeminiApiKey", "SaveRemoteUserCredential", "DeleteRemoteUserCredential",
	"GetRemotePluginAccessToken", "ClearNativeMemories", "DeleteNativeMemory",
	"PutNativeMemory", "SetDefaultRemotePlugin", "SetProjectArchived",
	"LaunchMcpApp", "DownloadBuildWithGooglePlugin", "RenewTriggerCredentials",
	"CopyBuiltinWorkflowToWorkspace", "UploadAgentRemoteSessionAttachment",
	"AppendAgentRemoteSessionMessage", "CancelAgentRemoteSessionMessage", "UpdateAgentRemoteSession",
)

var interactiveChatMethods = toSet(
	"SendUserCascadeMessage", "SendAllQueuedMessages", "SendActionToChatPanel",
	"SendAgentMessage", "HandleCascadeUserInteraction", "CancelCascadeInvocation",
	"CancelCascadeSteps", "ForceStopCascadeTree", "DeleteQueuedUserInputStep",
	"RevertToCascadeStep", "AcknowledgeCascadeCodeEdit", "AcknowledgeCodeActionStep",
	"SendStepsToBackground", "UpdateConversationAnnotations", "SendAudioChunk",
	"StartNarration", "EndNarration", "SendNarrationTurn", "EndAudioSession",
)

var fileReadMethods = toSet(
	"ReadFile", "ReadDir", "ListDirectory", "ListAgentFiles", "ReadAgentFile",
	"GetTrajectoryFileDiffs", "GetTurnDiff", "GetCodeActionDiff", "GetWorktreeDiff",
	"GetBattleWorktreeDiff", "GetVersionControlFileContent", "GetArtifactSnapshots",
	"StreamSearchCode", "GetWorkspaceInfos", "GetWorkingDirectories",
	"GetWorkspaceChangelists", "GetChangelistStatus", "ListProjects", "ReadProject",
	"ReadProjects", "GetCommitDetails", "GetCodeFrequencyForRepo",
	"GetCodeValidationStates", "StatUri", "SearchFiles", "SearchCode", "SearchContext",
	"ResolveContextUri", "ResolveFolder", "ResolveWorkspaceUrlPreview", "GetRepoInfos",
	"GetDefinition", "GetHover", "GetReferences", "WatchDirectory", "WatchVersionControlState",
)

var fileWriteMethods = toSet(
	"WriteFile", "CreateDirectory", "DeleteFileOrDirectory", "DiscardFileChanges",
	"SaveMediaAsArtifact", "DeleteMediaArtifact", "CheckoutCommit", "CheckoutWorktree",
	"CogCommit", "CogSquash", "CogSync", "CogUpload", "FigAmend", "FigCommit",
	"FigSync", "FigUpload", "GitCommit", "GitDiscard", "GitPush", "GitStage",
	"GitUnstage", "JjAbandon", "JjCommit", "JjSquash", "JjSync", "JjUpload",
	"RepoAmend", "RepoCommit", "RepoSync", "RepoUpload", "UpdatePRForWorktree",
	"UpdateProject", "ImportProjectFromUrl",
)

var commandMethods = toSet(
	"RunCommand", "CreateTerminal", "CloseTerminal", "SendTerminalInput",
	"ListTerminals", "StreamTerminalOutput", "StreamTerminalShellCommand",
	"HandleStreamingCommand", "RunTrigger", "SaveAgentScriptCommandSpec", "CallMcpAppTool",
)

var filteredListMethods = toSet(
	"GetAllCascadeTrajectories", "ListAgentConversations", "ListAgentRemoteSessions",
)

var safeReadMethods = toSet(
	"HasAuthToken", "GetAuthStatus", "GetUserStatus", "GetCapabilities",
	"GetAvailableModels", "ListAvailableModels", "GetCascadeModelConfigs",
	"GetCascadeModelConfigData", "GetCommandModelConfigs", "GetModelStatuses",
	"GetServerConfiguration", "GetMendelFlags", "FetchAdminControls",
	"JetboxSubscribeToState", "WarmUpEnvironment", "RecordAnalyticsEvent",
	"RecordObservabilityData", "ListTriggers", "ListTriggerOptions", "GetStatus",
	"GetUserSettings", "GetLocalUserInfo", "GetProfileData", "GetLoginSession",
	"GetPermissionSettings", "GetUpdateStatus", "GetCascadeNuxes", "GetChapterTitles",
	"GetTrajectoryTurns", "GetCascadeTrajectory", "GetCascadeTrajectorySteps",
	"GetCascadeTrajectoryGeneratorMetadata", "GetCascadeTrajectoryExecutorMetadatas",
	"StreamAgentStateUpdates", "StreamCascadeReactiveUpdates", "ConvertTrajectoryToMarkdown",
	"GetAgentTeamMetadata", "ListContextProviders", "ListResourceProviders",
	"ListBackgroundTasks", "ListConversationSidecars", "SubscribeToMcpServerStates",
	"SubscribeToPlugins", "SubscribeToSidecars", "GetAllPlugins", "GetAllRules",
	"GetAllSkills", "GetAllWorkflows", "GetModelResponse", "SendInputCompletionFeedback",
	"GetProjectTrustStatus", "RequestAgentStatePageUpdate", "InitializeCascadePanelState",
	"LoadTrajectory", "GetConversationMetadata", "GetConversationSidecarLogs",
	"GetRevertPreview", "WaitForConversationFullyIdle", "Heartbeat", "FetchUserInfo",
	"RetrieveUserQuotaSummary", "JetboxReadAppState", "JetboxReadUserConfig",
	"JetboxSubscribeToOAuthState", "JetboxSubscribeToGcertState", "WarmUpAgentProcess",
	"ResolveSidecarConfig", "ScanSkillsConfigFile", "ListPluginAuthProviders",
	"ListPluginPermissionGrants", "ListPages", "FocusUserPage",
	"RecordInteractiveCascadeFeedback", "RecordChatFeedback", "RecordError",
	"RecordUserGrep", "RegisterInteraction", "ProvideCompletionFeedback",
	"GetSlashCommands", "GetMcpServerStates", "GetCustomizationStates",
	"GetOnboardingPersonas", "GetInputCompletion", "GetAgentScripts", "GetAgentConfig",
	"GetAllCustomAgentConfigs", "GetMatchingContextScopeItems", "GetLoadCodeAssist",
	"GetGrantedScopes", "GetChangelog", "GetOperation", "GetTokenBase",
	"ListAgentBlueprints", "ListAgentTriggers", "ListEnvironments",
	"ListAvailableResources", "ListMcpPrompts", "ListMcpResources", "ListLicenses",
	"ListProfiles", "GetAvailableCascadePlugins", "GetMarketplaceFeatured", "GetMarketplaceBundles",
	"GetUserQuotaSummary", "StreamModelResponse", "ListAgentSidecars", "GetAgent",
	"ListAgentParticipants", "GetAgentRemoteSession", "GetAgentRemoteSessionPresence",
	"GetAgentRemoteSessionUnreadStates", "WatchAgentRemoteSession", "LoadSharedTrajectory",
)

var emptyGuestSafeMethods = toSet(
	"ProjectUpdatesStream", "ListProjects", "ReadProjects",
	"ListAgentCoordinationMessages", "GetSidecars", "GetSidecarEvents",
	"GetSidecarLogs", "ListSidecarLogFiles",
)

var cascadeScopedMethods = toSet(
	"GetCascadeTrajectory", "GetCascadeTrajectorySteps", "GetCascadeTrajectoryGeneratorMetadata",
	"GetCascadeTrajectoryExecutorMetadatas", "GetTrajectoryTurns", "GetTrajectoryFileDiffs",
	"GetTurnDiff", "GetCodeActionDiff", "GetArtifactSnapshots", "GetChapterTitles",
	"ConvertTrajectoryToMarkdown", "StreamAgentStateUpdates", "StreamCascadeReactiveUpdates",
	"RequestAgentStatePageUpdate", "InitializeCascadePanelState", "LoadTrajectory",
	"GetConversationMetadata", "GetConversationSidecarLogs", "GetRevertPreview",
	"WaitForConversationFullyIdle", "SendUserCascadeMessage", "SendAllQueuedMessages",
	"SendActionToChatPanel", "SendAgentMessage", "HandleCascadeUserInteraction",
	"CancelCascadeInvocation", "CancelCascadeSteps", "ForceStopCascadeTree",
	"DeleteQueuedUserInputStep", "RevertToCascadeStep", "AcknowledgeCascadeCodeEdit",
	"AcknowledgeCodeActionStep", "SendStepsToBackground", "UpdateConversationAnnotations",
	"SendAudioChunk", "StartNarration", "EndNarration", "SendNarrationTurn", "EndAudioSession",
	"RecordChatFeedback", "GetModelResponse", "StreamModelResponse", "ListBackgroundTasks", "SubscribeToSidecars",
	"GetCascadeNuxes", "GetWorktreeDiff", "GetBattleWorktreeDiff",
)

var strictUUIDRequiredMethods = toSet(
	"SendUserCascadeMessage", "SendAllQueuedMessages", "SendActionToChatPanel",
	"SendAgentMessage", "HandleCascadeUserInteraction", "CancelCascadeInvocation",
	"CancelCascadeSteps", "ForceStopCascadeTree", "DeleteQueuedUserInputStep",
	"RevertToCascadeStep", "AcknowledgeCascadeCodeEdit", "AcknowledgeCodeActionStep",
	"SendStepsToBackground", "UpdateConversationAnnotations", "GetCascadeTrajectory",
	"GetCascadeTrajectorySteps", "GetCascadeTrajectoryGeneratorMetadata",
	"GetCascadeTrajectoryExecutorMetadatas", "GetTrajectoryTurns",
	"StreamAgentStateUpdates", "StreamCascadeReactiveUpdates", "InitializeCascadePanelState",
	"LoadTrajectory", "ConvertTrajectoryToMarkdown",
)

var reBlockedGuestSlashCmd = regexp.MustCompile(`(?im)^\s*/(?:switch|accounts|whoami)(?:\b|$)`)

var messageSlashGuardMethods = toSet(
	"SendUserCascadeMessage", "SendAllQueuedMessages", "SendActionToChatPanel",
	"SendAgentMessage", "HandleCascadeUserInteraction",
)

func hasBlockedGuestSlashCommand(raw []byte) bool {
	if len(raw) == 0 {
		return false
	}
	var candidates []string
	var parsed any
	if json.Unmarshal(raw, &parsed) == nil {
		collectJSONStrings(parsed, &candidates, 0)
	} else {
		candidates = append(candidates, string(raw))
	}
	candidates = append(candidates, ExtractProtobufStrings(raw, 6)...)
	for _, c := range candidates {
		if reBlockedGuestSlashCmd.MatchString(c) {
			return true
		}
	}
	return false
}

var safeEphemeralUUIDKeys = toSet(
	"subscriberid", "subscriber_id", "requestid", "request_id",
	"clientrequestid", "client_request_id", "traceid", "trace_id",
	"correlationid", "correlation_id", "idempotencykey", "idempotency_key",
)

// EvaluateRPCPermission enforces default-deny ConnectRPC policy for single-chat guest sessions.
func EvaluateRPCPermission(procPath string, body []byte, entry *ShareEntry) RPCDecision {
	if entry != nil && entry.Scope == "full" {
		return RPCDecision{Allowed: true}
	}
	m := reConnectRPCPath.FindStringSubmatch(procPath)
	if len(m) < 2 {
		return RPCDecision{Allowed: false, Status: 403, Reason: "unrecognized_rpc"}
	}
	method := m[1]
	if alwaysBlockedMethods[method] {
		return RPCDecision{Allowed: false, Status: 403, Reason: "blocked_method:" + method, Method: method}
	}
	if entry == nil {
		return RPCDecision{Allowed: false, Status: 403, Reason: "missing_share_entry", Method: method}
	}
	allowedCID := strings.ToLower(strings.TrimSpace(entry.CascadeID))
	if allowedCID == "" {
		allowedCID = strings.ToLower(strings.TrimSpace(entry.ConversationID))
	}
	if allowedCID == "" {
		return RPCDecision{Allowed: false, Status: 403, Reason: "missing_allowed_conversation", Method: method}
	}
	interactive := entry.Interactive || entry.Mode == "interactive"
	allowFiles := entry.AllowFiles
	allowFileWrite := entry.AllowFileWrite
	allowCommands := entry.AllowCommands

	if emptyGuestSafeMethods[method] {
		if (method == "ListProjects" || method == "ReadProjects") && allowFiles {
			return RPCDecision{Allowed: true, Method: method}
		}
		return RPCDecision{Allowed: true, EmptySafeResponse: true, Method: method}
	}

	if len(body) > 0 && HasSensitiveHostPath(body, allowFiles, allowedCID) {
		return RPCDecision{Allowed: false, Status: 403, Reason: "sensitive_path", Method: method}
	}

	if interactiveChatMethods[method] {
		if !interactive {
			return RPCDecision{Allowed: false, Status: 403, Reason: "readonly_share:" + method, Method: method}
		}
		if messageSlashGuardMethods[method] && hasBlockedGuestSlashCommand(body) {
			return RPCDecision{Allowed: false, Status: 403, Reason: "blocked_slash_command:" + method, Method: method}
		}
	} else if fileReadMethods[method] {
		if !allowFiles {
			if method == "GetWorkspaceInfos" || method == "GetWorkingDirectories" {
				return RPCDecision{Allowed: true, EmptySafeResponse: true, Method: method}
			}
			return RPCDecision{Allowed: false, Status: 403, Reason: "files_disabled:" + method, Method: method}
		}
	} else if fileWriteMethods[method] {
		if !(interactive && allowFiles && allowFileWrite) {
			return RPCDecision{Allowed: false, Status: 403, Reason: "file_write_disabled:" + method, Method: method}
		}
	} else if commandMethods[method] {
		if !(interactive && allowCommands) {
			return RPCDecision{Allowed: false, Status: 403, Reason: "commands_disabled:" + method, Method: method}
		}
	} else if filteredListMethods[method] {
		return RPCDecision{Allowed: true, FilterList: true, Method: method}
	} else if method == "JetboxSubscribeToSummaries" {
		return RPCDecision{Allowed: true, FilterSummaries: true, Method: method}
	} else if !safeReadMethods[method] {
		return RPCDecision{Allowed: false, Status: 403, Reason: "unlisted_method:" + method, Method: method}
	}

	if cascadeScopedMethods[method] || strictUUIDRequiredMethods[method] || ReferencesForeignConversation(body, allowedCID) {
		return verifyScopedRPCBody(method, body, allowedCID)
	}
	return RPCDecision{Allowed: true, Method: method}
}

func verifyScopedRPCBody(method string, body []byte, allowedCID string) RPCDecision {
	subIDs := getSubagentIDs(allowedCID)
	var parsed any
	if len(body) > 0 && json.Unmarshal(body, &parsed) == nil {
		var pairs []struct{ key, uuid string }
		collectJSONKeyUUIDs(parsed, "", &pairs, 0)
		if len(pairs) == 0 && strictUUIDRequiredMethods[method] {
			return RPCDecision{Allowed: false, Status: 403, Reason: "missing_cascade_id:" + method, Method: method}
		}
		if len(pairs) > 0 {
			hasAllowed := false
			for _, p := range pairs {
				if p.uuid == allowedCID || subIDs[p.uuid] {
					hasAllowed = true
					break
				}
			}
			if !hasAllowed {
				return RPCDecision{Allowed: false, Status: 403, Reason: "cross_chat_forbidden:" + pairs[0].uuid, Method: method}
			}
			for _, p := range pairs {
				if p.uuid == allowedCID || subIDs[p.uuid] {
					continue
				}
				if !safeEphemeralUUIDKeys[p.key] || isDiskConversationUUID(p.uuid) {
					return RPCDecision{Allowed: false, Status: 403, Reason: "cross_chat_forbidden:" + p.uuid, Method: method}
				}
			}
		}
		return RPCDecision{Allowed: true, Method: method}
	}

	rawStr := string(body)
	found := reConvUUID.FindAllString(rawStr, -1)
	for _, ps := range ExtractProtobufStrings(body, 6) {
		found = append(found, reConvUUID.FindAllString(ps, -1)...)
	}
	if len(found) == 0 && strictUUIDRequiredMethods[method] {
		return RPCDecision{Allowed: false, Status: 403, Reason: "missing_cascade_id:" + method, Method: method}
	}
	if len(found) > 0 {
		hasAllowed := false
		for _, u := range found {
			low := strings.ToLower(u)
			if low == allowedCID || subIDs[low] {
				hasAllowed = true
				break
			}
		}
		if !hasAllowed {
			return RPCDecision{Allowed: false, Status: 403, Reason: "cross_chat_forbidden:" + strings.ToLower(found[0]), Method: method}
		}
		for _, u := range found {
			low := strings.ToLower(u)
			if low != allowedCID && !subIDs[low] {
				return RPCDecision{Allowed: false, Status: 403, Reason: "cross_chat_forbidden:" + low, Method: method}
			}
		}
	}
	return RPCDecision{Allowed: true, Method: method}
}

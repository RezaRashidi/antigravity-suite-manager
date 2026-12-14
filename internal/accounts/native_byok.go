package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/shirou/gopsutil/v4/process"
)

// GeminiApiKeyStatus mirrors language_server's GetGeminiApiKeyStatusResponse.
type GeminiApiKeyStatus struct {
	Supported      bool   `json:"supported"`
	HasSavedKey    bool   `json:"hasSavedKey"`
	Active         bool   `json:"active"`
	SavedKeyLength int    `json:"savedKeyLength"`
	SavedKeySuffix string `json:"savedKeySuffix"`
	ErrorMessage   string `json:"errorMessage,omitempty"`
	RestartMessage string `json:"restartMessage,omitempty"`
	LSPort         int    `json:"lsPort,omitempty"`
}

type lsEndpoint struct {
	port       int
	httpsPort  int
	httpPort   int
	csrf       string
	preferHTTP bool
}

func discoverLanguageServerEndpoint() (lsEndpoint, error) {
	if pRaw := strings.TrimSpace(os.Getenv("ANTIGRAVITY_LS_PORT")); pRaw != "" {
		if p, convErr := strconv.Atoi(pRaw); convErr == nil && p > 0 {
			return lsEndpoint{
				port: p,
				csrf: strings.TrimSpace(os.Getenv("ANTIGRAVITY_LS_CSRF")),
			}, nil
		}
	}
	if rt, ok := paths.DiscoverLSRuntime(); ok {
		preferHTTP := rt.HTTPSPort == 0 && rt.HTTPPort > 0
		port := rt.Port
		if preferHTTP && rt.HTTPPort > 0 {
			port = rt.HTTPPort
		} else if !preferHTTP && rt.HTTPSPort > 0 {
			port = rt.HTTPSPort
		}
		return lsEndpoint{
			port:       port,
			httpsPort:  rt.HTTPSPort,
			httpPort:   rt.HTTPPort,
			csrf:       rt.CSRFToken,
			preferHTTP: preferHTTP,
		}, nil
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return lsEndpoint{}, fmt.Errorf("language_server not running in test mode")
	}
	procs, pErr := process.Processes()
	if pErr != nil {
		return lsEndpoint{}, fmt.Errorf("list processes: %w", pErr)
	}
	for _, p := range procs {
		args, aErr := p.CmdlineSlice()
		if aErr != nil || len(args) == 0 {
			continue
		}
		joined := strings.ToLower(strings.Join(args, " "))
		if !strings.Contains(joined, "language_server") {
			continue
		}
		var httpsPort, httpPort int
		var candCSRF string
		for i := 0; i < len(args); i++ {
			a := args[i]
			switch {
			case a == "--csrf_token" && i+1 < len(args):
				candCSRF = args[i+1]
			case strings.HasPrefix(a, "--csrf_token="):
				candCSRF = strings.TrimPrefix(a, "--csrf_token=")
			case a == "--https_server_port" && i+1 < len(args):
				httpsPort, _ = strconv.Atoi(args[i+1])
			case strings.HasPrefix(a, "--https_server_port="):
				httpsPort, _ = strconv.Atoi(strings.TrimPrefix(a, "--https_server_port="))
			case a == "--http_server_port" && i+1 < len(args):
				httpPort, _ = strconv.Atoi(args[i+1])
			case strings.HasPrefix(a, "--http_server_port="):
				httpPort, _ = strconv.Atoi(strings.TrimPrefix(a, "--http_server_port="))
			}
		}
		candPort := httpsPort
		if candPort <= 0 {
			candPort = httpPort
		}
		if candPort > 0 && candCSRF != "" {
			return lsEndpoint{
				port:       candPort,
				httpsPort:  httpsPort,
				httpPort:   httpPort,
				csrf:       candCSRF,
				preferHTTP: httpsPort == 0 && httpPort > 0,
			}, nil
		}
	}
	return lsEndpoint{}, fmt.Errorf("no running language_server instance found")
}

// DiscoverLanguageServer locates the active local Antigravity language_server port and CSRF token.
func DiscoverLanguageServer() (port int, csrf string, err error) {
	ep, err := discoverLanguageServerEndpoint()
	if err != nil {
		return 0, "", err
	}
	return ep.port, ep.csrf, nil
}

func lsCandidateURLs(ep lsEndpoint, method string) []string {
	httpsPort := ep.httpsPort
	if httpsPort <= 0 {
		httpsPort = ep.port
	}
	httpPort := ep.httpPort
	if httpPort <= 0 {
		httpPort = ep.port
	}
	httpsURL := fmt.Sprintf("https://127.0.0.1:%d/exa.language_server_pb.LanguageServerService/%s", httpsPort, method)
	httpURL := fmt.Sprintf("http://127.0.0.1:%d/exa.language_server_pb.LanguageServerService/%s", httpPort, method)
	if ep.preferHTTP {
		if ep.httpsPort > 0 {
			return []string{httpURL, httpsURL}
		}
		return []string{httpURL}
	}
	return []string{httpsURL, httpURL}
}

func doLanguageServerPost(ctx context.Context, targetURL, csrf string, payload []byte, dst any) (transportErr bool, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(payload))
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Connect-Protocol-Version", "1")
	if csrf != "" {
		req.Header.Set("x-codeium-csrf-token", csrf)
	}
	resp, err := loopbackTLSClient(4 * time.Second).Do(req)
	if err != nil {
		return true, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		return false, err
	}
	if resp.StatusCode >= 400 {
		return false, fmt.Errorf("language_server HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if dst != nil && len(bytes.TrimSpace(raw)) > 0 {
		return false, json.Unmarshal(raw, dst)
	}
	return false, nil
}

func callLanguageServerRPC(ctx context.Context, method string, reqBody, dst any) error {
	ep, err := discoverLanguageServerEndpoint()
	if err != nil {
		return err
	}
	payload, err := json.Marshal(reqBody)
	if err != nil {
		return err
	}
	urls := lsCandidateURLs(ep, method)
	var lastErr error
	for i, targetURL := range urls {
		transportErr, callErr := doLanguageServerPost(ctx, targetURL, ep.csrf, payload, dst)
		if callErr == nil {
			return nil
		}
		lastErr = callErr
		if !transportErr || i == len(urls)-1 {
			return callErr
		}
	}
	return lastErr
}

// GetNativeGeminiApiKeyStatus queries Antigravity language_server for native Gemini BYOK key state.
func GetNativeGeminiApiKeyStatus(ctx context.Context) (GeminiApiKeyStatus, error) {
	var st GeminiApiKeyStatus
	port, _, err := DiscoverLanguageServer()
	if err != nil {
		return st, err
	}
	st.LSPort = port
	if err := callLanguageServerRPC(ctx, "GetGeminiApiKeyStatus", map[string]any{}, &st); err != nil {
		return st, err
	}
	return st, nil
}

// SetNativeGeminiApiKey saves or clears (empty string) the native Gemini BYOK API key inside language_server.
func SetNativeGeminiApiKey(ctx context.Context, apiKey string) error {
	return callLanguageServerRPC(ctx, "SetGeminiApiKey", map[string]string{"apiKey": strings.TrimSpace(apiKey)}, nil)
}

// SaveProviderAccount stores a multi-provider account (gemini_api_key, codex_oauth, openai_api_key) to disk and syncs live router.
func SaveProviderAccount(provider, label, apiKey, baseURL string, paidMetered bool) (Account, error) {
	if strings.TrimSpace(baseURL) != "" {
		if err := netprobe.ValidateCustomEndpointURL(context.Background(), baseURL); err != nil {
			return Account{}, err
		}
	}
	if raw, online, err := postRouterJSON("/api/multi-account/add-provider", map[string]any{
		"provider":    provider,
		"label":       label,
		"apiKey":      apiKey,
		"baseUrl":     baseURL,
		"paidMetered": paidMetered,
	}, 6*time.Second); online {
		if err != nil {
			return Account{}, err
		}
		var res struct {
			Account Account `json:"account"`
		}
		if json.Unmarshal(raw, &res) == nil && res.Account.Email != "" {
			return res.Account, nil
		}
	}
	cleanLabel := strings.TrimSpace(label)
	if cleanLabel == "" {
		return Account{}, fmt.Errorf("label is required")
	}
	prefix := "gemini-key-"
	tier := "Gemini API Key"
	tierType := "Gemini API"
	switch provider {
	case "codex_oauth":
		prefix = "codex-"
		tier = "ChatGPT Codex"
		tierType = "Codex"
	case "openai_api_key":
		prefix = "openai-key-"
		tier = "OpenAI API"
		tierType = "OpenAI API"
	}
	slug := sanitizeAccountSlug(cleanLabel)
	id := prefix + slug
	fp, fpErr := safeAccountFilePath(id)
	if fpErr != nil {
		return Account{}, fpErr
	}
	trimKey := strings.TrimSpace(apiKey)
	suffix := ""
	if len(trimKey) > 4 {
		suffix = trimKey[len(trimKey)-4:]
	} else if len(trimKey) > 0 {
		suffix = "****"
	}
	doc := map[string]any{
		"email":          id,
		"provider":       provider,
		"label":          cleanLabel,
		"name":           cleanLabel,
		"auth_method":    provider,
		"tier":           tier,
		"tier_type":      tierType,
		"paid_metered":   paidMetered,
		"api_key":        trimKey,
		"key_suffix":     suffix,
		"base_url":       strings.TrimSpace(baseURL),
		"license_status": "ok",
		"updated_at":     time.Now().UTC().Format(time.RFC3339),
	}
	unlock := lockAccountPath(fp)
	err := writeJSONFileAtomic(fp, doc)
	unlock()
	if err != nil {
		return Account{}, err
	}
	return Account{
		Email:         id,
		Provider:      provider,
		Label:         cleanLabel,
		Name:          cleanLabel,
		Tier:          tier,
		TierType:      tierType,
		KeySuffix:     suffix,
		PaidMetered:   paidMetered,
		BaseURL:       strings.TrimSpace(baseURL),
		LicenseStatus: "ok",
	}, nil
}

// ImportCodexCLIAuth imports an existing ~/.codex/auth.json session into router accounts.
func ImportCodexCLIAuth() (Account, error) {
	if raw, online, err := postRouterJSON("/api/multi-account/codex-import-cli", map[string]any{}, 6*time.Second); online {
		if err != nil {
			return Account{}, err
		}
		var res struct {
			Account Account `json:"account"`
		}
		if json.Unmarshal(raw, &res) == nil && res.Account.Email != "" {
			return res.Account, nil
		}
	}
	codexHome := strings.TrimSpace(os.Getenv("CODEX_HOME"))
	if codexHome == "" {
		codexHome = filepath.Join(paths.HomeDir(), ".codex")
	}
	codexFile := filepath.Join(codexHome, "auth.json")
	raw, err := os.ReadFile(codexFile)
	if err != nil {
		return Account{}, fmt.Errorf("read %s: %w", codexFile, err)
	}
	var parsed struct {
		Tokens struct {
			AccessToken  string `json:"access_token"`
			RefreshToken string `json:"refresh_token"`
			IDToken      string `json:"id_token"`
			AccountID    string `json:"account_id"`
		} `json:"tokens"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return Account{}, fmt.Errorf("parse %s: %w", codexFile, err)
	}
	if parsed.Tokens.AccessToken == "" && parsed.Tokens.RefreshToken == "" {
		return Account{}, fmt.Errorf("no Codex tokens found in %s", codexFile)
	}
	em := extractEmailFromJWT(parsed.Tokens.IDToken)
	if em == "" {
		em = extractEmailFromJWT(parsed.Tokens.AccessToken)
	}
	acctID := strings.TrimSpace(parsed.Tokens.AccountID)
	if acctID == "" {
		acctID = extractCodexAccountIDFromJWT(parsed.Tokens.IDToken)
	}
	if acctID == "" {
		acctID = extractCodexAccountIDFromJWT(parsed.Tokens.AccessToken)
	}
	label := em
	if label == "" {
		label = "Codex CLI"
	}
	id := "codex-" + sanitizeAccountSlug(label)
	fp, fpErr := safeAccountFilePath(id)
	if fpErr != nil {
		return Account{}, fpErr
	}
	if err := mergeAccountDoc(fp, func(doc map[string]any) bool {
		doc["email"] = id
		doc["provider"] = "codex_oauth"
		doc["label"] = label
		doc["name"] = label
		doc["display_email"] = em
		doc["auth_method"] = "codex_oauth"
		doc["tier"] = "ChatGPT Codex"
		if tt, _ := doc["tier_type"].(string); strings.TrimSpace(tt) == "" {
			doc["tier_type"] = "Codex"
		}
		if _, ok := doc["paid_metered"]; !ok {
			doc["paid_metered"] = false
		}
		doc["chatgpt_account_id"] = acctID
		doc["license_status"] = "ok"
		for _, k := range []string{"refresh_error", "license_message", "error_badge", "reason_code", "verify_url", "appeal_url", "action_url", "unhealthy_source", "unhealthy_at", "unhealthy_until", "rate_limit_error"} {
			delete(doc, k)
		}
		if _, ok := doc["available_models"]; !ok {
			doc["available_models"] = append([]string(nil), defaultCodexModelIDs...)
			doc["model_count"] = len(defaultCodexModelIDs)
		}
		doc["token"] = map[string]any{
			"access_token":  parsed.Tokens.AccessToken,
			"refresh_token": parsed.Tokens.RefreshToken,
			"id_token":      parsed.Tokens.IDToken,
			"token_type":    "Bearer",
		}
		doc["updated_at"] = time.Now().UTC().Format(time.RFC3339)
		return true
	}); err != nil {
		return Account{}, err
	}
	return Account{
		Email:            id,
		Provider:         "codex_oauth",
		Label:            label,
		Name:             label,
		DisplayEmail:     em,
		Tier:             "ChatGPT Codex",
		TierType:         "Codex",
		ChatGPTAccountID: acctID,
		LicenseStatus:    "ok",
		AvailableModels:  append([]string(nil), defaultCodexModelIDs...),
		ModelCount:       len(defaultCodexModelIDs),
	}, nil
}

func sanitizeAccountSlug(s string) string {
	low := strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	for _, r := range low {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return "account"
	}
	if len(out) > 48 {
		return out[:48]
	}
	return out
}

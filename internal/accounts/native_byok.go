package accounts

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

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

func loopbackTLSClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		},
	}
}

// DiscoverLanguageServer locates the active local Antigravity language_server HTTPS port and CSRF token.
func DiscoverLanguageServer() (port int, csrf string, err error) {
	if pRaw := strings.TrimSpace(os.Getenv("ANTIGRAVITY_LS_PORT")); pRaw != "" {
		if p, convErr := strconv.Atoi(pRaw); convErr == nil && p > 0 {
			return p, strings.TrimSpace(os.Getenv("ANTIGRAVITY_LS_CSRF")), nil
		}
	}
	if raw, rErr := os.ReadFile(filepath.Join(paths.ConfigDir(), "ls_runtime.json")); rErr == nil {
		var rt struct {
			Port int    `json:"port"`
			CSRF string `json:"csrf"`
		}
		if json.Unmarshal(raw, &rt) == nil && rt.Port > 0 && strings.TrimSpace(rt.CSRF) != "" {
			return rt.Port, strings.TrimSpace(rt.CSRF), nil
		}
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return 0, "", fmt.Errorf("language_server not running in test mode")
	}
	procs, pErr := process.Processes()
	if pErr != nil {
		return 0, "", fmt.Errorf("list processes: %w", pErr)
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
		var candPort int
		var candCSRF string
		for i := 0; i < len(args); i++ {
			a := args[i]
			switch {
			case a == "--csrf_token" && i+1 < len(args):
				candCSRF = args[i+1]
			case strings.HasPrefix(a, "--csrf_token="):
				candCSRF = strings.TrimPrefix(a, "--csrf_token=")
			case (a == "--https_server_port" || a == "--http_server_port") && i+1 < len(args):
				candPort, _ = strconv.Atoi(args[i+1])
			case strings.HasPrefix(a, "--https_server_port="):
				candPort, _ = strconv.Atoi(strings.TrimPrefix(a, "--https_server_port="))
			case strings.HasPrefix(a, "--http_server_port="):
				candPort, _ = strconv.Atoi(strings.TrimPrefix(a, "--http_server_port="))
			}
		}
		if candPort > 0 && candCSRF != "" {
			return candPort, candCSRF, nil
		}
	}
	return 0, "", fmt.Errorf("no running language_server instance found")
}

func callLanguageServerRPC(ctx context.Context, method string, reqBody, dst any) error {
	port, csrf, err := DiscoverLanguageServer()
	if err != nil {
		return err
	}
	payload, err := json.Marshal(reqBody)
	if err != nil {
		return err
	}
	u := fmt.Sprintf("https://127.0.0.1:%d/exa.language_server_pb.LanguageServerService/%s", port, method)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Connect-Protocol-Version", "1")
	if csrf != "" {
		req.Header.Set("x-codeium-csrf-token", csrf)
	}
	resp, err := loopbackTLSClient(4 * time.Second).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 400 {
		return fmt.Errorf("language_server HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if dst != nil && len(bytes.TrimSpace(raw)) > 0 {
		return json.Unmarshal(raw, dst)
	}
	return nil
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
	suffix := apiKey
	if len(suffix) > 4 {
		suffix = suffix[len(suffix)-4:]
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
		"api_key":        strings.TrimSpace(apiKey),
		"key_suffix":     suffix,
		"base_url":       strings.TrimSpace(baseURL),
		"license_status": "ok",
		"updated_at":     time.Now().UTC().Format(time.RFC3339),
	}
	fp := filepath.Join(AccountsDir(), sanitizeAccountFilename(id)+".json")
	if err := writeJSONFileAtomic(fp, doc); err != nil {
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
	codexFile := filepath.Join(paths.HomeDir(), ".codex", "auth.json")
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
	doc := map[string]any{
		"email":              id,
		"provider":           "codex_oauth",
		"label":              label,
		"name":               label,
		"auth_method":        "codex_oauth",
		"tier":               "ChatGPT Codex",
		"tier_type":          "Codex",
		"paid_metered":       false,
		"chatgpt_account_id": acctID,
		"license_status":     "ok",
		"available_models":   append([]string(nil), defaultCodexModelIDs...),
		"model_count":        len(defaultCodexModelIDs),
		"token": map[string]any{
			"access_token":  parsed.Tokens.AccessToken,
			"refresh_token": parsed.Tokens.RefreshToken,
			"id_token":      parsed.Tokens.IDToken,
			"token_type":    "Bearer",
		},
		"updated_at": time.Now().UTC().Format(time.RFC3339),
	}
	fp := filepath.Join(AccountsDir(), sanitizeAccountFilename(id)+".json")
	if err := writeJSONFileAtomic(fp, doc); err != nil {
		return Account{}, err
	}
	return Account{
		Email:            id,
		Provider:         "codex_oauth",
		Label:            label,
		Name:             label,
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

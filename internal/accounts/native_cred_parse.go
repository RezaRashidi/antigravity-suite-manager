package accounts

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf16"
)

func readWindowsAppStorageEmail(appDataDir string) string {
	if strings.TrimSpace(appDataDir) == "" {
		return ""
	}
	for _, appName := range []string{"Antigravity", "Antigravity IDE"} {
		p := filepath.Join(appDataDir, appName, "app_storage.json")
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
		var obj map[string]any
		if json.Unmarshal(raw, &obj) != nil || obj == nil {
			continue
		}
		for _, k := range []string{
			"agy.onboarding.lastLoginUsername",
			"antigravity.onboarding.lastLoginUsername",
			"lastLoginUsername",
			"email",
		} {
			if v, ok := obj[k].(string); ok {
				em := strings.TrimSpace(v)
				if strings.Contains(em, "@") {
					return em
				}
			}
		}
		for _, v := range obj {
			if s, ok := v.(string); ok {
				em := strings.TrimSpace(s)
				if strings.Contains(em, "@") && !strings.ContainsAny(em, " \t\r\n/\\") {
					return em
				}
			}
		}
	}
	return ""
}

func decodeCredentialTextCandidates(blob []byte) []string {
	if len(blob) == 0 {
		return nil
	}
	var out []string
	trimUtf8 := strings.TrimSpace(strings.TrimPrefix(string(bytes.TrimRight(blob, "\x00")), "\ufeff"))
	if trimUtf8 != "" {
		out = append(out, trimUtf8)
	}
	// Try UTF-16LE decoding if blob has even byte count and NUL interleaving typical of Win32 UTF-16 blobs.
	if len(blob) >= 4 && len(blob)%2 == 0 {
		hasNul := false
		for i := 1; i < len(blob) && i < 64; i += 2 {
			if blob[i] == 0 {
				hasNul = true
				break
			}
		}
		if hasNul {
			u16 := make([]uint16, len(blob)/2)
			for i := 0; i < len(u16); i++ {
				u16[i] = uint16(blob[2*i]) | (uint16(blob[2*i+1]) << 8)
			}
			trimU16 := strings.TrimSpace(strings.TrimPrefix(strings.TrimRight(string(utf16.Decode(u16)), "\x00"), "\ufeff"))
			if trimU16 != "" && trimU16 != trimUtf8 {
				out = append(out, trimU16)
			}
		}
	}
	return out
}

func isAntigravityCredTarget(targetName string) bool {
	low := strings.ToLower(strings.TrimSpace(targetName))
	return strings.Contains(low, "antigravity") ||
		strings.Contains(low, "jetski") ||
		strings.Contains(low, "agy") ||
		strings.Contains(low, "google-oauth")
}

func parseWindowsCredBlob(targetName string, blob []byte, userHint string, fallbackEmail string) (nativeAccountCandidate, bool) {
	if len(blob) == 0 {
		return nativeAccountCandidate{}, false
	}
	texts := decodeCredentialTextCandidates(blob)
	targetMatchesApp := isAntigravityCredTarget(targetName)

	pickEmail := func(explicit string) string {
		em := strings.TrimSpace(explicit)
		if strings.Contains(em, "@") {
			return em
		}
		if strings.Contains(userHint, "@") && targetMatchesApp {
			return strings.TrimSpace(userHint)
		}
		if strings.Contains(fallbackEmail, "@") {
			return strings.TrimSpace(fallbackEmail)
		}
		return ""
	}

	for _, txt := range texts {
		if targetMatchesApp && strings.HasPrefix(txt, "{") {
			var doc map[string]any
			if json.Unmarshal([]byte(txt), &doc) == nil && doc != nil {
				tokMap, _ := doc["token"].(map[string]any)
				if tokMap == nil {
					tokMap = doc
				}
				accTok, _ := tokMap["access_token"].(string)
				if accTok == "" {
					accTok, _ = tokMap["accessToken"].(string)
				}
				refTok, _ := tokMap["refresh_token"].(string)
				if refTok == "" {
					refTok, _ = tokMap["refreshToken"].(string)
				}
				idTok, _ := doc["id_token"].(string)
				if idTok == "" {
					idTok, _ = tokMap["id_token"].(string)
				}
				if idTok == "" {
					idTok, _ = tokMap["idToken"].(string)
				}
				tokType, _ := tokMap["token_type"].(string)
				if tokType == "" {
					tokType = "Bearer"
				}
				if accTok == "" && refTok == "" {
					continue
				}
				exp := parseAnyExpiryTimestamp(tokMap["expiry_timestamp"])
				if exp == 0 {
					exp = parseAnyExpiryTimestamp(tokMap["expiry"])
				}
				if exp == 0 {
					exp = parseAnyExpiryTimestamp(tokMap["expiryTimestamp"])
				}
				em, _ := doc["email"].(string)
				if em == "" {
					em, _ = tokMap["email"].(string)
				}
				if em == "" && idTok != "" {
					em = extractEmailFromJWT(idTok)
				}
				em = pickEmail(em)
				if em == "" {
					continue
				}
				name, _ := doc["name"].(string)
				authMethod, _ := doc["auth_method"].(string)
				if authMethod == "" {
					authMethod = "native_credman"
				}
				return nativeAccountCandidate{
					Email:           em,
					Name:            strings.TrimSpace(name),
					AccessToken:     strings.TrimSpace(accTok),
					RefreshToken:    strings.TrimSpace(refTok),
					TokenType:       strings.TrimSpace(tokType),
					ExpiryTimestamp: exp,
					IDToken:         strings.TrimSpace(idTok),
					AuthMethod:      authMethod,
					SourcePath:      "wincred:" + targetName,
				}, true
			}
		}

		// Try unified OAuth protobuf base64 stored directly inside Windows Credential Manager.
		if targetMatchesApp && (strings.HasPrefix(txt, "Cg") || strings.Contains(txt, "1//")) {
			if accTok, tokType, refTok, exp := decodeUnifiedOAuthProtobuf(txt); accTok != "" || refTok != "" {
				em := pickEmail("")
				if em != "" {
					return nativeAccountCandidate{
						Email:           em,
						AccessToken:     accTok,
						RefreshToken:    refTok,
						TokenType:       tokType,
						ExpiryTimestamp: exp,
						AuthMethod:      "native_credman",
						SourcePath:      "wincred:" + targetName,
					}, true
				}
			}
		}

		if targetMatchesApp && strings.HasPrefix(txt, "ya29.") && !strings.ContainsAny(txt, " \r\n\t") {
			if em := pickEmail(""); em != "" {
				return nativeAccountCandidate{
					Email:       em,
					AccessToken: txt,
					TokenType:   "Bearer",
					AuthMethod:  "native_credman",
					SourcePath:  "wincred:" + targetName,
				}, true
			}
		}
		if targetMatchesApp && strings.HasPrefix(txt, "1//") && !strings.ContainsAny(txt, " \r\n\t") {
			if em := pickEmail(""); em != "" {
				return nativeAccountCandidate{
					Email:        em,
					RefreshToken: txt,
					TokenType:    "Bearer",
					AuthMethod:   "native_credman",
					SourcePath:   "wincred:" + targetName,
				}, true
			}
		}
	}
	return nativeAccountCandidate{}, false
}

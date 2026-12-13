package accounts

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"time"

	"google.golang.org/protobuf/encoding/protowire"
)

func parseAnyExpiryTimestamp(v any) int64 {
	switch tv := v.(type) {
	case float64:
		if tv > 1e12 {
			return int64(tv / 1000)
		}
		return int64(tv)
	case int64:
		if tv > 1e12 {
			return tv / 1000
		}
		return tv
	case string:
		s := strings.TrimSpace(tv)
		if s == "" {
			return 0
		}
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return t.Unix()
		}
		if t, err := time.Parse(time.RFC3339, s); err == nil {
			return t.Unix()
		}
	}
	return 0
}

func decodeJWTPayload(jwt string) []byte {
	parts := strings.Split(jwt, ".")
	if len(parts) < 2 {
		return nil
	}
	if dec, err := base64.RawURLEncoding.DecodeString(parts[1]); err == nil {
		return dec
	}
	if dec, err := base64.StdEncoding.DecodeString(parts[1]); err == nil {
		return dec
	}
	return nil
}

func extractEmailFromJWT(jwt string) string {
	dec := decodeJWTPayload(jwt)
	if len(dec) == 0 {
		return ""
	}
	var claims struct {
		Email string `json:"email"`
	}
	if json.Unmarshal(dec, &claims) == nil {
		return strings.TrimSpace(claims.Email)
	}
	return ""
}

func extractCodexAccountIDFromJWT(jwt string) string {
	dec := decodeJWTPayload(jwt)
	if len(dec) == 0 {
		return ""
	}
	var claims struct {
		ChatGPTAccountID string `json:"chatgpt_account_id"`
		OpenAIAuth       struct {
			ChatGPTAccountID string `json:"chatgpt_account_id"`
		} `json:"https://api.openai.com/auth"`
	}
	if json.Unmarshal(dec, &claims) == nil {
		if id := strings.TrimSpace(claims.OpenAIAuth.ChatGPTAccountID); id != "" {
			return id
		}
		return strings.TrimSpace(claims.ChatGPTAccountID)
	}
	return ""
}

// decodeUnifiedOAuthProtobuf decodes antigravityUnifiedStateSync.oauthToken base64 protobuf payload.
func decodeUnifiedOAuthProtobuf(outerB64 string) (accessToken, tokenType, refreshToken string, expiry int64) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(outerB64))
	if err != nil {
		return "", "", "", 0
	}
	for _, entry := range parseProtoFields(raw) {
		if entry.wt != 2 {
			continue
		}
		subs := parseProtoFields(entry.data)
		var key, valB64 string
		for _, sub := range subs {
			if sub.fn == 1 && sub.wt == 2 {
				key = string(sub.data)
			} else if sub.fn == 2 && sub.wt == 2 {
				for _, innerSub := range parseProtoFields(sub.data) {
					if innerSub.fn == 1 && innerSub.wt == 2 {
						valB64 = string(innerSub.data)
					}
				}
			}
		}
		if key != "oauthTokenInfoSentinelKey" || valB64 == "" {
			continue
		}
		innerRaw, err := base64.StdEncoding.DecodeString(valB64)
		if err != nil {
			innerRaw, err = base64.RawURLEncoding.DecodeString(valB64)
		}
		if err != nil {
			continue
		}
		for _, f := range parseProtoFields(innerRaw) {
			switch f.fn {
			case 1:
				if f.wt == 2 {
					accessToken = string(f.data)
				}
			case 2:
				if f.wt == 2 {
					tokenType = string(f.data)
				}
			case 3:
				if f.wt == 2 {
					refreshToken = string(f.data)
				}
			case 4:
				if f.wt == 2 {
					for _, ts := range parseProtoFields(f.data) {
						if ts.fn == 1 && ts.wt == 0 {
							expiry = int64(ts.uval)
						}
					}
				}
			}
		}
		break
	}
	return
}

type pbField struct {
	fn   uint64
	wt   protowire.Type
	uval uint64
	data []byte
}

func parseProtoFields(b []byte) []pbField {
	var out []pbField
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		switch typ {
		case protowire.VarintType:
			v, m := protowire.ConsumeVarint(b)
			if m < 0 {
				return out
			}
			out = append(out, pbField{fn: uint64(num), wt: typ, uval: v})
			b = b[m:]
		case protowire.BytesType:
			v, m := protowire.ConsumeBytes(b)
			if m < 0 {
				return out
			}
			out = append(out, pbField{fn: uint64(num), wt: typ, data: v})
			b = b[m:]
		default:
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				return out
			}
			b = b[m:]
		}
	}
	return out
}

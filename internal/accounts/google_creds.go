package accounts

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

var (
	reGoogleSecret   = regexp.MustCompile(`GOCSPX-[a-zA-Z0-9_\-]{20,40}`)
	reGoogleClientID = regexp.MustCompile(`\d{8,16}-[a-z0-9]+\.apps\.googleusercontent\.com`)

	binCredCacheMu  sync.Mutex
	binCredCacheSig string
	binCredCached   []GoogleOAuthCred
)

// GoogleOAuthCred holds dynamically discovered Google OAuth client credentials.
type GoogleOAuthCred struct {
	ClientID     string
	ClientSecret string
}

// DiscoverGoogleOAuthCreds finds Google OAuth client pairs from env, oauth_credentials.json,
// or installed Antigravity language_server binaries without hardcoding static secrets in repo code.
func DiscoverGoogleOAuthCreds(preferredClientID string) []GoogleOAuthCred {
	var out []GoogleOAuthCred
	seen := map[string]bool{}
	add := func(cid, sec string) {
		cid, sec = strings.TrimSpace(cid), strings.TrimSpace(sec)
		if cid == "" || sec == "" || seen[cid] {
			return
		}
		seen[cid] = true
		out = append(out, GoogleOAuthCred{ClientID: cid, ClientSecret: sec})
	}
	add(os.Getenv("ANTIGRAVITY_GOOGLE_CLIENT_ID"), os.Getenv("ANTIGRAVITY_GOOGLE_CLIENT_SECRET"))
	for _, root := range []string{AccountsDir(), paths.ConfigDir(), filepath.Join(paths.HomeDir(), ".gemini", "antigravity")} {
		if raw, err := os.ReadFile(filepath.Join(root, "oauth_credentials.json")); err == nil {
			var doc struct {
				ClientID     string `json:"client_id"`
				ClientSecret string `json:"client_secret"`
			}
			if json.Unmarshal(raw, &doc) == nil {
				add(doc.ClientID, doc.ClientSecret)
			}
		}
	}
	if len(out) == 0 || (preferredClientID != "" && !seen[preferredClientID]) {
		for _, binPath := range candidateLSBinaries() {
			if isTestProcess() && os.Getenv("ANTIGRAVITY_LS_BINARY") == "" {
				continue
			}
			fi, sErr := os.Stat(binPath)
			if sErr != nil {
				continue
			}
			sig := fmt.Sprintf("%s|%d|%d", binPath, fi.Size(), fi.ModTime().UnixNano())
			binCredCacheMu.Lock()
			if binCredCacheSig == sig {
				cached := append([]GoogleOAuthCred(nil), binCredCached...)
				binCredCacheMu.Unlock()
				for _, cr := range cached {
					add(cr.ClientID, cr.ClientSecret)
				}
				break
			}
			binCredCacheMu.Unlock()

			found := scanBinaryGoogleCreds(binPath)
			for _, c := range found {
				add(c.ClientID, c.ClientSecret)
			}
			binCredCacheMu.Lock()
			binCredCacheSig = sig
			binCredCached = found
			binCredCacheMu.Unlock()
			if len(found) > 0 && !isTestProcess() {
				persistDiscoveredGoogleCreds(found[0])
			}
			break
		}
	}
	if preferredClientID != "" {
		for i := range out {
			if out[i].ClientID == preferredClientID && i > 0 {
				out[0], out[i] = out[i], out[0]
				break
			}
		}
	}
	return out
}

func scanBinaryGoogleCreds(binPath string) []GoogleOAuthCred {
	f, err := os.Open(binPath)
	if err != nil {
		return nil
	}
	defer f.Close()

	const chunkSz = 4 * 1024 * 1024
	const overlap = 256
	buf := make([]byte, chunkSz+overlap)
	carry := 0
	var cids, secs []string
	seenCID, seenSec := map[string]bool{}, map[string]bool{}
	suffixMarker := []byte(".apps.googleusercontent.com")
	secMarker := []byte("GOCSPX-")

	for {
		n, rErr := f.Read(buf[carry : carry+chunkSz])
		tot := carry + n
		if tot > 0 {
			window := buf[:tot]
			for pos := 0; len(cids) < 4; {
				idx := bytes.Index(window[pos:], suffixMarker)
				if idx < 0 {
					break
				}
				end := pos + idx + len(suffixMarker)
				start := pos + idx - 1
				for start >= 0 && ((window[start] >= '0' && window[start] <= '9') || (window[start] >= 'a' && window[start] <= 'z') || window[start] == '-') {
					start--
				}
				cand := string(window[start+1 : end])
				if reGoogleClientID.MatchString(cand) && !seenCID[cand] {
					seenCID[cand] = true
					cids = append(cids, cand)
				}
				pos = end
			}
			for pos := 0; len(secs) < 4; {
				idx := bytes.Index(window[pos:], secMarker)
				if idx < 0 {
					break
				}
				start := pos + idx
				end := start + len(secMarker)
				for end < len(window) && end-start < 48 && ((window[end] >= 'a' && window[end] <= 'z') || (window[end] >= 'A' && window[end] <= 'Z') || (window[end] >= '0' && window[end] <= '9') || window[end] == '_' || window[end] == '-') {
					end++
				}
				cand := string(window[start:end])
				if reGoogleSecret.MatchString(cand) && !seenSec[cand] {
					seenSec[cand] = true
					secs = append(secs, cand)
				}
				pos = end
			}
			if len(cids) >= 4 && len(secs) >= 4 {
				break
			}
		}
		if rErr != nil {
			break
		}
		if tot > overlap {
			copy(buf[:overlap], buf[tot-overlap:tot])
			carry = overlap
		} else {
			carry = tot
		}
	}
	var out []GoogleOAuthCred
	for i := 0; i < len(cids) && i < len(secs); i++ {
		out = append(out, GoogleOAuthCred{ClientID: cids[i], ClientSecret: secs[i]})
	}
	return out
}

func persistDiscoveredGoogleCreds(cred GoogleOAuthCred) {
	if cred.ClientID == "" || cred.ClientSecret == "" {
		return
	}
	accDir := AccountsDir()
	fp := filepath.Join(accDir, "oauth_credentials.json")
	if _, err := os.Stat(fp); err == nil {
		return
	}
	if err := os.MkdirAll(accDir, 0o700); err != nil {
		return
	}
	raw, err := json.MarshalIndent(map[string]string{"client_id": cred.ClientID, "client_secret": cred.ClientSecret}, "", "  ")
	if err != nil {
		return
	}
	_ = safefs.WriteFileAtomic(fp, append(raw, '\n'), 0o600)
}

func candidateLSBinaries() []string {
	var list []string
	if custom := strings.TrimSpace(os.Getenv("ANTIGRAVITY_LS_BINARY")); custom != "" {
		list = append(list, custom)
	}
	for _, base := range []string{"/opt/Antigravity-x64", "/opt/antigravity-ide", paths.DetectApp("").Dir, paths.DetectIDE("").Dir} {
		if base == "" {
			continue
		}
		list = append(list,
			filepath.Join(base, "resources", "bin", "language_server"),
			filepath.Join(base, "resources", "app", "extensions", "antigravity", "bin", "language_server_linux_x64.bin"),
			filepath.Join(base, "resources", "app", "extensions", "antigravity", "bin", "language_server_linux_x64"),
		)
	}
	return list
}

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
	reGoogleClientID = regexp.MustCompile(`^\d{8,16}-[a-z0-9]+\.apps\.googleusercontent\.com$`)

	binCredCacheMu  sync.Mutex
	binCredCacheSig string
	binCredCached   []GoogleOAuthCred
)

const consumerGoogleClientIDPrefix = "1071006060591-"

// GoogleOAuthCred holds dynamically discovered Google OAuth client credentials.
type GoogleOAuthCred struct {
	ClientID     string
	ClientSecret string
}

// DiscoverGoogleOAuthCreds finds Google OAuth client pairs from env, oauth_credentials.json,
// or installed Antigravity language_server binaries without hardcoding static secrets in repo code.
func DiscoverGoogleOAuthCreds(preferredClientID string) []GoogleOAuthCred {
	var out []GoogleOAuthCred
	seenPair := map[string]bool{}
	seenCID := map[string]bool{}
	add := func(cid, sec string) {
		cid, sec = strings.TrimSpace(cid), strings.TrimSpace(sec)
		key := cid + "\x00" + sec
		if cid == "" || sec == "" || seenPair[key] {
			return
		}
		seenPair[key] = true
		seenCID[cid] = true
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
	if len(out) == 0 || (preferredClientID != "" && !seenCID[preferredClientID]) {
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
				if len(cached) > 0 {
					break
				}
				continue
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
			// Only persist automatically when binary yields a single unambiguous pair;
			// multi-pair .rodata tables are sorted by length independently and must not corrupt oauth_credentials.json.
			if len(found) == 1 && !isTestProcess() {
				persistDiscoveredGoogleCreds(found[0])
			}
			if len(found) > 0 {
				break
			}
		}
	}
	if preferredClientID != "" && len(out) > 1 {
		reordered := make([]GoogleOAuthCred, 0, len(out))
		for _, c := range out {
			if c.ClientID == preferredClientID {
				reordered = append(reordered, c)
			}
		}
		for _, c := range out {
			if c.ClientID != preferredClientID {
				reordered = append(reordered, c)
			}
		}
		out = reordered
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
	const maxBinaryCredScan = 12
	buf := make([]byte, chunkSz+overlap)
	carry := 0
	var cids, secs, overflowSecs []string
	seenCID, seenSec := map[string]bool{}, map[string]bool{}
	suffixMarker := []byte(".apps.googleusercontent.com")
	secMarker := []byte("GOCSPX-")

	for {
		n, rErr := f.Read(buf[carry : carry+chunkSz])
		tot := carry + n
		if tot > 0 {
			window := buf[:tot]
			for pos := 0; len(cids) < maxBinaryCredScan; {
				idx := bytes.Index(window[pos:], suffixMarker)
				if idx < 0 {
					break
				}
				end := pos + idx + len(suffixMarker)
				start := pos + idx - 1
				// Client IDs are "<8-16 digits>-<lowercase alnum>.apps.googleusercontent.com".
				// Walk [a-z0-9] up to '-', then digits only, so concatenated preceding .rodata text
				// (e.g. "at a time30060185654-..." or "divide it1071006060591-...") is never prefixed.
				for start >= 0 && ((window[start] >= '0' && window[start] <= '9') || (window[start] >= 'a' && window[start] <= 'z')) {
					start--
				}
				if start >= 0 && window[start] == '-' {
					start--
					for start >= 0 && window[start] >= '0' && window[start] <= '9' {
						start--
					}
				} else {
					start = pos + idx - 1
				}
				cand := string(window[start+1 : end])
				if reGoogleClientID.MatchString(cand) && !seenCID[cand] {
					seenCID[cand] = true
					cids = append(cids, cand)
				}
				pos = end
			}
			for pos := 0; len(secs)+len(overflowSecs) < maxBinaryCredScan; {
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
				// In Go .rodata, 35-char GOCSPX- secrets are concatenated without NUL delimiters,
				// so greedy scanning can spill into the adjacent string; prioritize canonical 35-char prefixes first.
				if len(cand) > 35 {
					shortCand := cand[:35]
					if reGoogleSecret.MatchString(shortCand) && !seenSec[shortCand] {
						seenSec[shortCand] = true
						secs = append(secs, shortCand)
					}
					if end-start < 47 && reGoogleSecret.MatchString(cand) && !seenSec[cand] {
						seenSec[cand] = true
						overflowSecs = append(overflowSecs, cand)
					}
				} else if reGoogleSecret.MatchString(cand) && !seenSec[cand] {
					seenSec[cand] = true
					secs = append(secs, cand)
				}
				pos = start + len(secMarker)
			}
			if len(cids) >= maxBinaryCredScan && len(secs) >= maxBinaryCredScan {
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
	secs = append(secs, overflowSecs...)
	if len(cids) > 1 {
		reorderedCIDs := make([]string, 0, len(cids))
		for _, cid := range cids {
			if strings.HasPrefix(cid, consumerGoogleClientIDPrefix) {
				reorderedCIDs = append(reorderedCIDs, cid)
			}
		}
		for _, cid := range cids {
			if !strings.HasPrefix(cid, consumerGoogleClientIDPrefix) {
				reorderedCIDs = append(reorderedCIDs, cid)
			}
		}
		cids = reorderedCIDs
	}
	return pairBinaryGoogleCreds(cids, secs)
}

// pairBinaryGoogleCreds pairs extracted OAuth client IDs and secrets. When multiple IDs/secrets
// exist in Go .rodata (where strings are sorted by length independently), diagonal pairs are
// emitted first followed by cross-pairs so token refresh can validate against Google's endpoint.
func pairBinaryGoogleCreds(cids, secs []string) []GoogleOAuthCred {
	if len(cids) == 0 || len(secs) == 0 {
		return nil
	}
	if len(cids) == 1 && len(secs) == 1 {
		return []GoogleOAuthCred{{ClientID: cids[0], ClientSecret: secs[0]}}
	}
	var out []GoogleOAuthCred
	seen := map[string]bool{}
	addPair := func(cid, sec string) {
		k := cid + "\x00" + sec
		if seen[k] {
			return
		}
		seen[k] = true
		out = append(out, GoogleOAuthCred{ClientID: cid, ClientSecret: sec})
	}
	for i := 0; i < len(cids) && i < len(secs); i++ {
		addPair(cids[i], secs[i])
	}
	for _, cid := range cids {
		for _, sec := range secs {
			addPair(cid, sec)
		}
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
	writeGoogleCredsFile(accDir, fp, cred)
}

func persistVerifiedGoogleCreds(cred GoogleOAuthCred) {
	if cred.ClientID == "" || cred.ClientSecret == "" || os.Getenv("ANTIGRAVITY_GOOGLE_CLIENT_ID") != "" {
		return
	}
	accDir := AccountsDir()
	fp := filepath.Join(accDir, "oauth_credentials.json")
	if raw, err := os.ReadFile(fp); err == nil {
		var cur struct {
			ClientID     string `json:"client_id"`
			ClientSecret string `json:"client_secret"`
		}
		if json.Unmarshal(raw, &cur) == nil && cur.ClientID == cred.ClientID && cur.ClientSecret == cred.ClientSecret {
			return
		}
	}
	writeGoogleCredsFile(accDir, fp, cred)
}

func writeGoogleCredsFile(accDir, fp string, cred GoogleOAuthCred) {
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
	return paths.CandidateLSBinaries()
}

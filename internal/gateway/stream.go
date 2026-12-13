package gateway

import (
	"bufio"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"strings"
	"unicode/utf8"
)

// PromptCacheKey returns a deterministic prompt-cache identifier scoped to cascadeID + provider + model.
func PromptCacheKey(cascadeID, provider, model string) string {
	cid := strings.TrimSpace(cascadeID)
	if cid == "" {
		cid = "default-session"
	}
	sum := sha256.Sum256([]byte(provider + "|" + model + "|" + cid))
	return "agy-" + hex.EncodeToString(sum[:12])
}

// OpenDecodedBody unwraps Content-Encoding (gzip) safely over a streaming io.Reader without O(N^2) buffering.
func OpenDecodedBody(resp *http.Response) (io.ReadCloser, error) {
	if resp == nil || resp.Body == nil {
		return io.NopCloser(strings.NewReader("")), nil
	}
	enc := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Encoding")))
	if strings.Contains(enc, "gzip") {
		gz, err := gzip.NewReader(resp.Body)
		if err != nil {
			_ = resp.Body.Close()
			return nil, err
		}
		return struct {
			io.Reader
			io.Closer
		}{
			Reader: gz,
			Closer: multiCloser{gz, resp.Body},
		}, nil
	}
	return resp.Body, nil
}

type multiCloser []io.Closer

func (m multiCloser) Close() error {
	var first error
	for _, c := range m {
		if c != nil {
			if err := c.Close(); err != nil && first == nil {
				first = err
			}
		}
	}
	return first
}

// StreamSSEEvents reads SSE lines cleanly across arbitrary chunk boundaries (preserving multi-byte UTF-8)
// and stops promptly when ctx is canceled or onEOF finishes flushing zlib/gzip streams.
func StreamSSEEvents(ctx context.Context, r io.Reader, onData func(eventName, data string) error) error {
	br := bufio.NewReaderSize(r, 16*1024)
	eventName := ""
	var dataLines []string

	flush := func() error {
		if len(dataLines) == 0 {
			eventName = ""
			return nil
		}
		joined := strings.Join(dataLines, "\n")
		dataLines = dataLines[:0]
		ev := eventName
		eventName = ""
		if strings.TrimSpace(joined) == "" {
			return nil
		}
		return onData(ev, joined)
	}

	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		line, readErr := br.ReadString('\n')
		if len(line) > 0 {
			if !utf8.ValidString(line) {
				line = strings.ToValidUTF8(line, "\uFFFD")
			}
			trimmed := strings.TrimRight(line, "\r\n")
			if trimmed == "" {
				if err := flush(); err != nil {
					return err
				}
			} else if strings.HasPrefix(trimmed, "event:") {
				eventName = strings.TrimSpace(strings.TrimPrefix(trimmed, "event:"))
			} else if strings.HasPrefix(trimmed, "data:") {
				dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(trimmed, "data:")))
			} else if strings.HasPrefix(trimmed, "{") {
				// Non-SSE raw JSON line fallback (NDJSON or single error object).
				dataLines = append(dataLines, trimmed)
			}
		}
		if readErr != nil {
			if readErr == io.EOF {
				return flush()
			}
			return readErr
		}
	}
}

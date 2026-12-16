package gateway

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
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

const minOutboundGzipBytes = 16 * 1024

// CompressOutboundRequestBody gzip-compresses large JSON request payloads when smaller than raw input.
func CompressOutboundRequestBody(rawReader io.Reader, rawLen int64) ([]byte, bool) {
	if rawReader == nil || rawLen < minOutboundGzipBytes {
		return nil, false
	}
	var buf bytes.Buffer
	buf.Grow(int(rawLen / 4))
	gw, err := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
	if err != nil {
		return nil, false
	}
	if _, err := io.Copy(gw, rawReader); err != nil {
		_ = gw.Close()
		return nil, false
	}
	if err := gw.Close(); err != nil {
		return nil, false
	}
	compressed := buf.Bytes()
	if int64(len(compressed)) >= rawLen {
		return nil, false
	}
	return compressed, true
}

// OpenDecodedBody unwraps Content-Encoding (gzip, deflate) safely over a streaming io.Reader without O(N^2) buffering.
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
	if strings.Contains(enc, "deflate") {
		var hdr [2]byte
		n, rErr := io.ReadFull(resp.Body, hdr[:])
		if rErr != nil && rErr != io.EOF && rErr != io.ErrUnexpectedEOF {
			_ = resp.Body.Close()
			return nil, rErr
		}
		joined := io.MultiReader(bytes.NewReader(hdr[:n]), resp.Body)
		if zr, zErr := zlib.NewReader(joined); zErr == nil {
			return struct {
				io.Reader
				io.Closer
			}{
				Reader: zr,
				Closer: multiCloser{zr, resp.Body},
			}, nil
		}
		fr := flate.NewReader(io.MultiReader(bytes.NewReader(hdr[:n]), resp.Body))
		return struct {
			io.Reader
			io.Closer
		}{
			Reader: fr,
			Closer: multiCloser{fr, resp.Body},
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

const maxSSELineBytes = 4 << 20

func readSSELine(br *bufio.Reader, maxBytes int) (string, error) {
	var sb strings.Builder
	for {
		frag, err := br.ReadSlice('\n')
		if len(frag) > 0 {
			if sb.Len()+len(frag) > maxBytes {
				return "", fmt.Errorf("SSE line exceeds %d bytes", maxBytes)
			}
			sb.Write(frag)
		}
		if err != bufio.ErrBufferFull {
			return sb.String(), err
		}
	}
}

// StreamSSEEvents reads SSE lines cleanly across arbitrary chunk boundaries (preserving multi-byte UTF-8)
// with bounded line lengths and stops promptly when ctx is canceled or onEOF finishes flushing zlib/gzip streams.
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
		line, readErr := readSSELine(br, maxSSELineBytes)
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

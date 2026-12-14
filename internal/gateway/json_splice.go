package gateway

import (
	"bytes"
	"encoding/json"
	"io"
	"sort"
)

type jsonSpan struct {
	start int
	end   int
}

type jsonObjectScan struct {
	openBrace int
	empty     bool
	valid     bool
	fields    map[string]jsonSpan
}

func (s *jsonObjectScan) slice(raw []byte, key string) ([]byte, bool) {
	if s == nil || !s.valid {
		return nil, false
	}
	sp, ok := s.fields[key]
	if !ok || sp.start < 0 || sp.end > len(raw) || sp.start > sp.end {
		return nil, false
	}
	return raw[sp.start:sp.end], true
}

func skipJSONWS(b []byte, i, limit int) int {
	for i < limit {
		switch b[i] {
		case ' ', '\t', '\r', '\n':
			i++
		default:
			return i
		}
	}
	return i
}

func scanJSONString(b []byte, i, limit int) (int, bool) {
	if i >= limit || b[i] != '"' {
		return 0, false
	}
	i++
	for i < limit {
		switch b[i] {
		case '"':
			return i + 1, true
		case '\\':
			i += 2
		default:
			i++
		}
	}
	return 0, false
}

func scanJSONValue(b []byte, i, limit int) (int, bool) {
	i = skipJSONWS(b, i, limit)
	if i >= limit {
		return 0, false
	}
	switch b[i] {
	case '"':
		return scanJSONString(b, i, limit)
	case '{', '[':
		depth := 1
		i++
		for i < limit && depth > 0 {
			switch b[i] {
			case '"':
				next, ok := scanJSONString(b, i, limit)
				if !ok {
					return 0, false
				}
				i = next
				continue
			case '{', '[':
				depth++
			case '}', ']':
				depth--
			}
			i++
		}
		if depth != 0 {
			return 0, false
		}
		return i, true
	default:
		start := i
		for i < limit {
			switch b[i] {
			case ' ', '\t', '\r', '\n', ',', '}', ']':
				return i, i > start
			}
			i++
		}
		return i, i > start
	}
}

// scanJSONObject records top-level field byte spans inside raw[base:limit] without copying any value bytes.
func scanJSONObject(raw []byte, base, limit int) (jsonObjectScan, bool) {
	if base < 0 || limit > len(raw) || base >= limit {
		return jsonObjectScan{}, false
	}
	i := skipJSONWS(raw, base, limit)
	if i >= limit || raw[i] != '{' {
		return jsonObjectScan{}, false
	}
	res := jsonObjectScan{openBrace: i, valid: true, fields: make(map[string]jsonSpan, 8)}
	i = skipJSONWS(raw, i+1, limit)
	if i < limit && raw[i] == '}' {
		res.empty = true
		return res, true
	}
	for {
		if i >= limit || raw[i] != '"' {
			return jsonObjectScan{}, false
		}
		keyStart := i
		keyEnd, ok := scanJSONString(raw, i, limit)
		if !ok {
			return jsonObjectScan{}, false
		}
		var key string
		keyInner := raw[keyStart+1 : keyEnd-1]
		if bytes.IndexByte(keyInner, '\\') < 0 {
			key = string(keyInner)
		} else if json.Unmarshal(raw[keyStart:keyEnd], &key) != nil {
			return jsonObjectScan{}, false
		}
		i = skipJSONWS(raw, keyEnd, limit)
		if i >= limit || raw[i] != ':' {
			return jsonObjectScan{}, false
		}
		valStart := skipJSONWS(raw, i+1, limit)
		valEnd, ok := scanJSONValue(raw, valStart, limit)
		if !ok {
			return jsonObjectScan{}, false
		}
		res.fields[key] = jsonSpan{start: valStart, end: valEnd}
		i = skipJSONWS(raw, valEnd, limit)
		if i >= limit {
			return jsonObjectScan{}, false
		}
		if raw[i] == '}' {
			return res, true
		}
		if raw[i] != ',' {
			return jsonObjectScan{}, false
		}
		i = skipJSONWS(raw, i+1, limit)
	}
}

// bodySegments streams a request body as zero-copy sub-slices of rawBody interleaved with small rewritten field values.
type bodySegments struct {
	parts [][]byte
	total int64
}

func newRawBodySegments(raw []byte) bodySegments {
	if len(raw) == 0 {
		return bodySegments{}
	}
	return bodySegments{parts: [][]byte{raw}, total: int64(len(raw))}
}

func (s bodySegments) Len() int64 { return s.total }

func (s bodySegments) Reader() io.Reader {
	if s.total == 0 {
		return bytes.NewReader(nil)
	}
	if len(s.parts) == 1 {
		return bytes.NewReader(s.parts[0])
	}
	return &segmentsReader{parts: s.parts}
}

func (s bodySegments) Bytes() []byte {
	if len(s.parts) == 0 {
		return nil
	}
	if len(s.parts) == 1 {
		return s.parts[0]
	}
	out := make([]byte, 0, s.total)
	for _, p := range s.parts {
		out = append(out, p...)
	}
	return out
}

type segmentsReader struct {
	parts [][]byte
	idx   int
	off   int
}

func (r *segmentsReader) Read(p []byte) (int, error) {
	for r.idx < len(r.parts) {
		cur := r.parts[r.idx]
		if r.off >= len(cur) {
			r.idx++
			r.off = 0
			continue
		}
		n := copy(p, cur[r.off:])
		r.off += n
		if r.off >= len(cur) {
			r.idx++
			r.off = 0
		}
		return n, nil
	}
	return 0, io.EOF
}

type rawBodyPatch struct {
	start int
	end   int
	repl  []byte
}

func buildSplicedBodySegments(raw []byte, patches []rawBodyPatch) bodySegments {
	if len(patches) == 0 {
		return newRawBodySegments(raw)
	}
	sort.Slice(patches, func(i, j int) bool {
		if patches[i].start != patches[j].start {
			return patches[i].start < patches[j].start
		}
		return patches[i].end < patches[j].end
	})
	parts := make([][]byte, 0, len(patches)*2+1)
	var total int64
	cursor := 0
	for _, p := range patches {
		if p.start < cursor || p.end < p.start || p.end > len(raw) {
			return newRawBodySegments(raw)
		}
		if p.start > cursor {
			seg := raw[cursor:p.start]
			parts = append(parts, seg)
			total += int64(len(seg))
		}
		if len(p.repl) > 0 {
			parts = append(parts, p.repl)
			total += int64(len(p.repl))
		}
		cursor = p.end
	}
	if cursor < len(raw) {
		seg := raw[cursor:]
		parts = append(parts, seg)
		total += int64(len(seg))
	}
	return bodySegments{parts: parts, total: total}
}

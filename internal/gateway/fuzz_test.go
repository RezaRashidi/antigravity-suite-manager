package gateway

import (
	"context"
	"strings"
	"testing"
)

func FuzzSSEStreamAndTranslate(f *testing.F) {
	f.Add("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n")
	f.Add("event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\n")
	f.Add("data: \xff\xfe\xfdbroken\n\n")

	f.Fuzz(func(t *testing.T, input string) {
		var u UsageStats
		_ = StreamSSEEvents(context.Background(), strings.NewReader(input), func(ev, data string) error {
			_ = translateOpenAIChunk(ev, map[string]any{"type": ev, "delta": data}, &u)
			return nil
		})
	})
}

package sharegw

import "testing"

func FuzzShareFirewallAndUUIDs(f *testing.F) {
	f.Add([]byte("\x0a\x0b/etc/passwd"))
	f.Add([]byte(`{"cmd":"/home/u/%2e%2e/.ssh/id_rsa"}`))
	f.Add([]byte("regular chat response text without paths"))

	f.Fuzz(func(t *testing.T, data []byte) {
		_ = HasSensitiveHostPath(data, false, "conv-fuzz")
		_ = ReferencesForeignConversation(data, "11111111-2222-3333-4444-555555555555")
	})
}

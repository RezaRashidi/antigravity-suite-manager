package gateway

import (
	"regexp"
	"strings"
	"sync"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

type codexSlotModel struct {
	ID            string
	DisplayName   string
	ContextWindow int
	MaxOutput     int
	Efforts       []string
}

var canonicalCodexModels = []codexSlotModel{
	{ID: "gpt-6.3-astra", DisplayName: "GPT-6.3-Astra", ContextWindow: 272000, MaxOutput: 128000, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "gpt-6.2-sol", DisplayName: "GPT-6.2-Sol", ContextWindow: 500000, MaxOutput: 128000, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "gpt-6.2-astra", DisplayName: "GPT-6.2-Astra", ContextWindow: 272000, MaxOutput: 128000, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "gpt-6.1-terra", DisplayName: "GPT-6.1-Terra", ContextWindow: 500000, MaxOutput: 128000, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "gpt-6.1-sol", DisplayName: "GPT-6.1-Sol", ContextWindow: 500000, MaxOutput: 128000, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "gpt-6-astra", DisplayName: "GPT-6-Astra", ContextWindow: 272000, MaxOutput: 128000, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "gpt-6-sol", DisplayName: "GPT-6-Sol", ContextWindow: 272000, MaxOutput: 128000, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "gpt-6-luna", DisplayName: "GPT-6-Luna", ContextWindow: 272000, MaxOutput: 128000, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "gpt-5.6-sol", DisplayName: "GPT-5.6-Sol", ContextWindow: 272000, MaxOutput: 128000, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "gpt-5.6-terra", DisplayName: "GPT-5.6-Terra", ContextWindow: 272000, MaxOutput: 128000, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "gpt-5.6-luna", DisplayName: "GPT-5.6-Luna", ContextWindow: 272000, MaxOutput: 128000, Efforts: []string{"low", "medium", "high", "xhigh"}},
}

var defaultOpenAIModels = []codexSlotModel{
	{ID: "gpt-5.4", DisplayName: "GPT-5.4", ContextWindow: 272000, MaxOutput: 65536, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "gpt-5.3-codex", DisplayName: "GPT-5.3 Codex", ContextWindow: 272000, MaxOutput: 65536, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "gpt-4.1", DisplayName: "GPT-4.1", ContextWindow: 1000000, MaxOutput: 32768},
	{ID: "o3", DisplayName: "OpenAI o3", ContextWindow: 200000, MaxOutput: 65536, Efforts: []string{"low", "medium", "high", "xhigh"}},
	{ID: "o4-mini", DisplayName: "OpenAI o4 Mini", ContextWindow: 200000, MaxOutput: 65536, Efforts: []string{"low", "medium", "high", "xhigh"}},
}

var defaultGeminiBYOKSlugs = []string{
	"gemini-3.5-flash",
	"gemini-2.5-pro",
	"gemini-2.5-flash",
	"gemini-2.5-flash-lite",
}

type tierDef struct {
	Key     string
	Label   string
	Level   int
	SortOrd int
}

var reasoningTiers = []tierDef{
	{Key: "low", Label: "Low", Level: 1},
	{Key: "medium", Label: "Medium", Level: 2},
	{Key: "high", Label: "High", Level: 3},
	{Key: "xhigh", Label: "Extra High", Level: 100},
}

var tierSortOrder = []string{"high", "xhigh", "medium", "low"}

var sharedMimeTypes = map[string]bool{
	"text/plain":                true,
	"text/markdown":             true,
	"text/html":                 true,
	"text/css":                  true,
	"text/xml":                  true,
	"text/csv":                  true,
	"application/json":          true,
	"application/pdf":           true,
	"application/x-javascript":  true,
	"application/x-typescript":  true,
	"application/x-python-code": true,
	"application/x-ipynb+json":  true,
	"image/png":                 true,
	"image/jpeg":                true,
	"image/webp":                true,
	"image/gif":                 true,
}

var reLegacyCodex = regexp.MustCompile(`(?i)^gpt-5\.(?:0|1|2|3)(?:-|$)|^gpt-5-codex`)
var reNonChatOpenAI = regexp.MustCompile(`(?i)(?:realtime|audio|transcribe|-tts|whisper|dall-e|embedding|moderation|sora|search)`)
var reNonChatGemini = regexp.MustCompile(`(?i)(?:-tts\b|-image\b|imagen|embedding|aqa|lyria|nano-banana|transcribe|live-translate|deep-research|robotics|computer-use|decision|learnlm|antigravity-preview)`)

func cleanStringList(raw any) []string {
	arr, ok := raw.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, v := range arr {
		if s, _ := v.(string); strings.TrimSpace(s) != "" {
			out = append(out, strings.TrimSpace(s))
		}
	}
	return out
}

func codexModelsForAccount(rec *accounts.RawAccountRecord) []codexSlotModel {
	if rec != nil && rec.Provider == "openai_api_key" {
		avail := cleanStringList(rec.RawDoc["available_models"])
		var out []codexSlotModel
		for _, id := range avail {
			if reNonChatOpenAI.MatchString(id) {
				continue
			}
			low := strings.ToLower(id)
			if strings.HasPrefix(low, "gpt-") || strings.HasPrefix(low, "o1") || strings.HasPrefix(low, "o3") || strings.HasPrefix(low, "o4") || strings.HasPrefix(low, "chatgpt-") {
				out = append(out, codexSlotModel{ID: id, DisplayName: id, ContextWindow: 128000, MaxOutput: 32768, Efforts: []string{"low", "medium", "high", "xhigh"}})
			}
		}
		if len(out) > 0 {
			return out
		}
		return defaultOpenAIModels
	}
	avail := cleanStringList(rec.RawDoc["available_models"])
	var filtered []string
	availSet := map[string]bool{}
	for _, id := range avail {
		if reLegacyCodex.MatchString(id) {
			continue
		}
		availSet[strings.ToLower(id)] = true
		filtered = append(filtered, id)
	}
	if len(filtered) > 0 {
		var matched []codexSlotModel
		for _, cm := range canonicalCodexModels {
			if availSet[strings.ToLower(cm.ID)] {
				matched = append(matched, cm)
			}
		}
		known := map[string]bool{}
		for _, cm := range canonicalCodexModels {
			known[strings.ToLower(cm.ID)] = true
		}
		for _, id := range filtered {
			if !known[strings.ToLower(id)] {
				matched = append(matched, codexSlotModel{ID: id, DisplayName: id, ContextWindow: 272000, MaxOutput: 128000, Efforts: []string{"low", "medium", "high", "xhigh"}})
			}
		}
		if len(matched) > 0 {
			return matched
		}
	}
	return canonicalCodexModels
}

var (
	codexExtraSlotMu  sync.Mutex
	codexExtraSlotMap = map[string]int{}
)

func codexSlotIndex(id string) int {
	for idx, cm := range canonicalCodexModels {
		if strings.EqualFold(cm.ID, id) {
			return idx
		}
	}
	for idx, dm := range defaultOpenAIModels {
		if strings.EqualFold(dm.ID, id) {
			return len(canonicalCodexModels) + idx
		}
	}
	low := strings.ToLower(strings.TrimSpace(id))
	codexExtraSlotMu.Lock()
	defer codexExtraSlotMu.Unlock()
	if slot, ok := codexExtraSlotMap[low]; ok {
		return slot
	}
	slot := len(canonicalCodexModels) + len(defaultOpenAIModels) + len(codexExtraSlotMap)
	codexExtraSlotMap[low] = slot
	return slot
}

func codexSlotsForList(list []codexSlotModel) map[string]int {
	slots := make(map[string]int, len(list))
	used := make(map[int]bool, len(list))
	for _, m := range list {
		for idx, cm := range canonicalCodexModels {
			if strings.EqualFold(cm.ID, m.ID) {
				slots[strings.ToLower(m.ID)] = idx
				used[idx] = true
				break
			}
		}
	}
	next := 0
	for _, m := range list {
		low := strings.ToLower(m.ID)
		if _, ok := slots[low]; ok {
			continue
		}
		for used[next] {
			next++
		}
		slots[low] = next
		used[next] = true
		next++
	}
	return slots
}

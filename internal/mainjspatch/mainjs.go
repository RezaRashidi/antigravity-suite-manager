// Package mainjspatch implements dependency-free regex and AST-safe string transforms for Antigravity main.js bundles.
package mainjspatch

import (
	"fmt"
	"regexp"
	"strings"
)

const (
	ident  = `[A-Za-z_$][\w$]*`
	callFn = ident + `(?:\.(?:createElement|jsx|jsxs))?`
)

func replaceWindowSlice(source, marker string, re *regexp.Regexp, replacer func([]string) string, beforePad, afterPad int) (string, int) {
	if !strings.Contains(source, marker) {
		return source, 0
	}
	var b strings.Builder
	cursor := 0
	count := 0
	for {
		relIdx := strings.Index(source[cursor:], marker)
		if relIdx == -1 {
			break
		}
		at := cursor + relIdx
		winStart := at - beforePad
		if winStart < cursor {
			winStart = cursor
		}
		winEnd := at + len(marker) + afterPad
		if winEnd > len(source) {
			winEnd = len(source)
		}
		slice := source[winStart:winEnd]
		matches := re.FindAllStringSubmatchIndex(slice, -1)
		b.WriteString(source[cursor:winStart])
		if len(matches) == 0 {
			b.WriteString(slice)
		} else {
			last := 0
			for _, loc := range matches {
				b.WriteString(slice[last:loc[0]])
				groups := make([]string, len(loc)/2)
				for g := 0; g < len(groups); g++ {
					s, e := loc[2*g], loc[2*g+1]
					if s >= 0 && e >= s {
						groups[g] = slice[s:e]
					}
				}
				repl := replacer(groups)
				b.WriteString(repl)
				if repl != groups[0] {
					count++
				}
				last = loc[1]
			}
			b.WriteString(slice[last:])
		}
		cursor = winEnd
	}
	b.WriteString(source[cursor:])
	return b.String(), count
}

// ReplaceCostDollarIcon swaps the circular dollar SVG with bar-chart paths in IDE bundles.
func ReplaceCostDollarIcon(source string) (string, int) {
	const marker = "M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"
	q := `["']`
	num12 := `(?:` + q + `12` + q + `|12\b)`
	num10 := `(?:` + q + `10` + q + `|10\b)`
	fnAny := `(?:` + callFn + `)`

	callCircle := `(` + callFn + `)\(\s*` + q + `circle` + q + `\s*,\s*\{[^}]*?\bcx\s*:\s*` + num12 + `[^}]*?\br\s*:\s*` + num10 + `[^}]*?\}(?:\s*,\s*[^)]*)?\)`
	callDollar := fnAny + `\(\s*` + q + `path` + q + `\s*,\s*\{[^}]*?\bd\s*:\s*` + q + marker + q + `[^}]*?\}(?:\s*,\s*[^)]*)?\)`
	callStem := fnAny + `\(\s*` + q + `path` + q + `\s*,\s*\{[^}]*?\bd\s*:\s*` + q + `M12 18V6` + q + `[^}]*?\}(?:\s*,\s*[^)]*)?\)`
	callRe := regexp.MustCompile(callCircle + `\s*,\s*` + callDollar + `\s*,\s*` + callStem)

	out, cnt := replaceWindowSlice(source, marker, callRe, func(g []string) string {
		call := g[1]
		return fmt.Sprintf(`%s("path",{d:"M4 20h16"}),%s("path",{d:"M7 16v-5"}),%s("path",{d:"M12 16V6"}),%s("path",{d:"M17 16v-8"})`, call, call, call, call)
	}, 280, 220)
	if cnt > 0 || !strings.Contains(out, marker) {
		return out, cnt
	}

	tupCircle := `\[\s*` + q + `circle` + q + `\s*,\s*\{[^}]*?\bcx\s*:\s*` + num12 + `[^}]*?\br\s*:\s*` + num10 + `[^}]*?\}\s*\]`
	tupDollar := `\[\s*` + q + `path` + q + `\s*,\s*\{[^}]*?\bd\s*:\s*` + q + marker + q + `[^}]*?\}\s*\]`
	tupStem := `\[\s*` + q + `path` + q + `\s*,\s*\{[^}]*?\bd\s*:\s*` + q + `M12 18V6` + q + `[^}]*?\}\s*\]`
	tupRe := regexp.MustCompile(tupCircle + `\s*,\s*` + tupDollar + `\s*,\s*` + tupStem)
	return replaceWindowSlice(out, marker, tupRe, func(_ []string) string {
		return `["path",{d:"M4 20h16",key:"suite-0"}],["path",{d:"M7 16v-5",key:"suite-1"}],["path",{d:"M12 16V6",key:"suite-2"}],["path",{d:"M17 16v-8",key:"suite-3"}]`
	}, 280, 220)
}

// RestoreCostDollarIcon reverts bar-chart paths back to original dollar circle SVG.
func RestoreCostDollarIcon(source string) (string, int) {
	const marker = "M4 20h16"
	q := `["']`
	callRe := regexp.MustCompile(
		`(` + callFn + `)\(\s*` + q + `path` + q + `\s*,\s*\{\s*d\s*:\s*` + q + `M4 20h16` + q + `[^}]*?\}\s*\)\s*,\s*` +
			callFn + `\(\s*` + q + `path` + q + `\s*,\s*\{\s*d\s*:\s*` + q + `M7 16v-5` + q + `[^}]*?\}\s*\)\s*,\s*` +
			callFn + `\(\s*` + q + `path` + q + `\s*,\s*\{\s*d\s*:\s*` + q + `M12 16V6` + q + `[^}]*?\}\s*\)\s*,\s*` +
			callFn + `\(\s*` + q + `path` + q + `\s*,\s*\{\s*d\s*:\s*` + q + `M17 16v-8` + q + `[^}]*?\}\s*\)`,
	)
	out, cnt := replaceWindowSlice(source, marker, callRe, func(g []string) string {
		call := g[1]
		return fmt.Sprintf(`%s("circle",{cx:"12",cy:"12",r:"10"}),%s("path",{d:"M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"}),%s("path",{d:"M12 18V6"})`, call, call, call)
	}, 280, 220)
	if cnt > 0 || !strings.Contains(out, marker) {
		return out, cnt
	}
	tupRe := regexp.MustCompile(
		`\[\s*` + q + `path` + q + `\s*,\s*\{[^}]*?d\s*:\s*` + q + `M4 20h16` + q + `[^}]*?\}\s*\]\s*,\s*` +
			`\[\s*` + q + `path` + q + `\s*,\s*\{[^}]*?d\s*:\s*` + q + `M7 16v-5` + q + `[^}]*?\}\s*\]\s*,\s*` +
			`\[\s*` + q + `path` + q + `\s*,\s*\{[^}]*?d\s*:\s*` + q + `M12 16V6` + q + `[^}]*?\}\s*\]\s*,\s*` +
			`\[\s*` + q + `path` + q + `\s*,\s*\{[^}]*?d\s*:\s*` + q + `M17 16v-8` + q + `[^}]*?\}\s*\]`,
	)
	return replaceWindowSlice(out, marker, tupRe, func(_ []string) string {
		return `["circle",{cx:"12",cy:"12",r:"10"}],["path",{d:"M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"}],["path",{d:"M12 18V6"}]`
	}, 280, 220)
}

// PatchSidebarChatLimit unlocks configurable sidebar recent chat count.
func PatchSidebarChatLimit(source string) (string, int) {
	count := 0
	wsRe := regexp.MustCompile(`(` + ident + `)\?6:30,(` + ident + `)=(` + ident + `)\.items\.length>`)
	out := wsRe.ReplaceAllStringFunc(source, func(m string) string {
		sub := wsRe.FindStringSubmatch(m)
		count++
		return fmt.Sprintf(`(%s?(globalThis.__SUITE_SIDEBAR_LIMIT===-1?9999:(globalThis.__SUITE_SIDEBAR_LIMIT>0?globalThis.__SUITE_SIDEBAR_LIMIT:6)):30),%s=%s.items.length>`, sub[1], sub[2], sub[3])
	})
	pinRe := regexp.MustCompile(`Math\.max\(0,5-(` + ident + `)\.pinnedIds\.length\)`)
	out = pinRe.ReplaceAllStringFunc(out, func(m string) string {
		sub := pinRe.FindStringSubmatch(m)
		count++
		return fmt.Sprintf(`Math.max(0,(globalThis.__SUITE_SIDEBAR_LIMIT===-1?9999:(globalThis.__SUITE_SIDEBAR_LIMIT>0?globalThis.__SUITE_SIDEBAR_LIMIT:5))-%s.pinnedIds.length)`, sub[1])
	})
	return out, count
}

// PatchContextTarget enables overriding maxTokenLimit via globalThis.__SUITE_CONTEXT_TARGET.
func PatchContextTarget(source string) (string, int) {
	count := 0
	appRe := regexp.MustCompile(`checkpointConfig:(` + ident + `)\?(` + ident + `)\((` + ident + `\.CheckpointConfigSchema),\{contextWindow:(` + ident + `)\}\):void 0`)
	out := appRe.ReplaceAllStringFunc(source, func(m string) string {
		sub := appRe.FindStringSubmatch(m)
		if sub[1] != sub[4] {
			return m
		}
		count++
		rVar, icVar, schemaRef := sub[1], sub[2], sub[3]
		return fmt.Sprintf(`checkpointConfig:(%s||globalThis.__SUITE_CONTEXT_TARGET>0)?%s(%s,{...(%s?{contextWindow:%s}:{}),...(globalThis.__SUITE_CONTEXT_TARGET>0?{maxTokenLimit:Number(globalThis.__SUITE_CONTEXT_TARGET)}:{})}):void 0`, rVar, icVar, schemaRef, rVar, rVar)
	})
	ideRe := regexp.MustCompile(`checkpointConfig:(` + ident + `)!==void 0\?(` + ident + `)\((` + ident + `),\{maxTokenLimit:(` + ident + `)\}\):void 0`)
	out = ideRe.ReplaceAllStringFunc(out, func(m string) string {
		sub := ideRe.FindStringSubmatch(m)
		if sub[1] != sub[4] {
			return m
		}
		count++
		hVar, beVar, schemaVar := sub[1], sub[2], sub[3]
		return fmt.Sprintf(`checkpointConfig:(globalThis.__SUITE_CONTEXT_TARGET>0||%s!==void 0)?%s(%s,{maxTokenLimit:globalThis.__SUITE_CONTEXT_TARGET>0?Number(globalThis.__SUITE_CONTEXT_TARGET):%s}):void 0`, hVar, beVar, schemaVar, hVar)
	})
	return out, count
}

// PatchDefaultNoProject defaults new standalone chats to "outside-of-project".
func PatchDefaultNoProject(source string) (string, int) {
	out := source
	count := 0
	const ws = `\s*`

	openNewConvoRe := regexp.MustCompile(`(openNewConversation:\(\{goToNewConversation:(` + ident + `),turnOnMagicWorkspace:` + ident + `,projectId:` + ident + `,newConversationDefault:` + ident + `\}\)=>\{)[^}]+\}`)
	var c1 int
	out, c1 = replaceWindowSlice(out, "turnOnMagicWorkspace:", openNewConvoRe, func(g []string) string {
		want := g[1] + g[2] + `("outside-of-project")}`
		if g[0] == want {
			return g[0]
		}
		return want
	}, 120, 260)
	count += c1

	lLcRe := regexp.MustCompile(`(function ` + ident + `\(\)\{return\(\{goToNewConversation:(` + ident + `),` + ws + `turnOnMagicWorkspace:` + ident + `,` + ws + `projectId:` + ident + `,` + ws + `newConversationDefault:` + ident + `\}\)=>\{)[^}]*(?:"noProject"|"lastWorkspace")[^}]*\}\}`)
	var c1b int
	out, c1b = replaceWindowSlice(out, "turnOnMagicWorkspace:", lLcRe, func(g []string) string {
		return g[1] + g[2] + `("outside-of-project")}}`
	}, 120, 280)
	count += c1b

	openNewProjRe := regexp.MustCompile(`(openNewConversation:\(\{goToNewConversation:(` + ident + `),` + ws + `projectId:(` + ident + `)\}\)=>\{)(` + ident + `)\((` + ident + `)\)\}`)
	out = openNewProjRe.ReplaceAllStringFunc(out, func(m string) string {
		g := openNewProjRe.FindStringSubmatch(m)
		if len(g) < 6 || g[2] != g[4] || g[3] != g[5] {
			return m
		}
		repl := g[1] + g[2] + `("outside-of-project")}`
		if repl != m {
			count++
		}
		return repl
	})

	nMcRe := regexp.MustCompile(`(,\s*` + ident + `=\(\{goToNewConversation:(` + ident + `),` + ws + `projectId:(` + ident + `)\}\)=>\{)(` + ident + `)\((` + ident + `)\)\}`)
	var c1d int
	out, c1d = replaceWindowSlice(out, `"outside-of-project")},`, nMcRe, func(g []string) string {
		if g[2] != g[4] || g[3] != g[5] {
			return g[0]
		}
		return g[1] + g[2] + `("outside-of-project")}`
	}, 4, 96)
	count += c1d

	iMcRe := regexp.MustCompile(`(\(\{goToNewConversation:(` + ident + `),` + ws + `projectId:(` + ident + `),` + ws + `newConversationDefault:(` + ident + `)\}\)=>\{)(` + ident + `)\((` + ident + `)==="lastWorkspace"&&(` + ident + `)\?(` + ident + `):"outside-of-project"\)\}`)
	var c1e int
	out, c1e = replaceWindowSlice(out, `==="lastWorkspace"`, iMcRe, func(g []string) string {
		if g[2] != g[5] || g[4] != g[6] || g[3] != g[7] || g[3] != g[8] {
			return g[0]
		}
		return g[1] + g[2] + `("outside-of-project")}`
	}, 140, 120)
	count += c1e

	kdrRe := regexp.MustCompile(`(\((` + ident + `),(` + ident + `),(` + ident + `),(` + ident + `),(` + ident + `),(` + ident + `)\)=>\{if\((` + ident + `)\)return (` + ident + `);if\()(` + ident + `)&&(` + ident + `)(\)return ` + ident + `\(` + ident + `\);if\((` + ident + `)\)\{let ` + ident + `=(` + ident + `)\.find\()`)
	var c2 int
	out, c2 = replaceWindowSlice(out, "conversationIds.includes(", kdrRe, func(g []string) string {
		return fmt.Sprintf(`%s(%s&&%s)||(%s&&%s)%s`, g[1], g[6], g[7], g[5], g[7], g[12])
	}, 200, 120)
	count += c2

	kdrV240Re := regexp.MustCompile(
		`(function ` + ident + `\(` + ident + `,` + ident + `,\{enableStandaloneConversations:(` + ident + `),strictWorkspaceRouting:(` + ident + `),isWorkspaceEmpty:(` + ident + `),conversationLocations:` + ident + `\},` + ident + `\)\{return ` + ident + `\?` + ident + `:)` +
			`(` + ident + `)&&(` + ident + `)` +
			`(\?"outside-of-project":\(` + ident + `=` + ident + `\(` + ident + `,` + ident + `,` + ident + `\)\)\?` + ident + `:` + ident + `\?"outside-of-project":void 0\})`,
	)
	var c2v240 int
	out, c2v240 = replaceWindowSlice(out, "enableStandaloneConversations:", kdrV240Re, func(g []string) string {
		if g[5] != g[3] || g[6] != g[4] {
			return g[0]
		}
		return fmt.Sprintf(`%s(%s&&%s)||(%s&&%s)%s`, g[1], g[2], g[4], g[3], g[4], g[7])
	}, 100, 300)
	count += c2v240

	ppcRe := regexp.MustCompile(`(function (` + ident + `)\((` + ident + `)\)\{return ` + ident + `\.includes\(` + ident + `\)\?` + ident + `:)("newWorkspace")(\}` + ws + `function ` + ident + `\(` + ident + `\)\{return ` + ident + `\}` + ws + `function ` + ident + `\(\)\{return ` + ident + `\("newConversationDefault",` + ident + `,(` + ident + `),)("newWorkspace")(\)\})`)
	var c3 int
	out, c3 = replaceWindowSlice(out, `"newConversationDefault"`, ppcRe, func(g []string) string {
		return g[1] + `"noProject"` + g[5] + `"noProject"` + g[8]
	}, 160, 100)
	count += c3

	xdcRe := regexp.MustCompile(`(else\s+switch\(` + ident + `\)\{case` + ws + `"newWorkspace":)(` + ident + `)\((` + ident + `)\(!0\)\);break;(case` + ws + `"noProject":` + ident + `\(` + ident + `\(!1\)\);(` + ident + `)\("outside-of-project"\);break;)case` + ws + `"lastWorkspace":` + ident + `\(` + ident + `\(!1\)\)`)
	var c4 int
	out, c4 = replaceWindowSlice(out, `case "noProject":`, xdcRe, func(g []string) string {
		aFn, htFn, noProjCase, dFn := g[2], g[3], g[4], g[5]
		return fmt.Sprintf(`%s%s(%s(!1));%s("outside-of-project");break;%scase "lastWorkspace":%s(%s(!1));%s("outside-of-project")`, g[1], aFn, htFn, dFn, noProjCase, aFn, htFn, dFn)
	}, 160, 160)
	count += c4

	magicSelRe := regexp.MustCompile(`(` + ident + `\.get\("new-convo-magic-workspace-selected"\)==="true"\?` + ident + `\(` + ident + `\()!0(\)\))`)
	var c5 int
	out, c5 = replaceWindowSlice(out, "new-convo-magic-workspace-selected", magicSelRe, func(g []string) string {
		return g[1] + `!1` + g[2]
	}, 80, 140)
	count += c5

	return out, count
}

// PatchNoGoogleSignIn bypasses blocking onboarding SIGN_OUT screens so Account Selector remains reachable.
func PatchNoGoogleSignIn(source string) (string, int) {
	out := source
	count := 0
	jvbRe := regexp.MustCompile(`function (` + ident + `)\(` + ident + `,` + ident + `\)\{(?:[^;{}]+;)*` + ident + `\._authActor\.send\(\{type:"AUTH_SUCCESS"`)
	jvbName := ""
	pos := strings.Index(out, `._authActor.send({type:"AUTH_SUCCESS"`)
	for pos != -1 {
		start := pos - 160
		if start < 0 {
			start = 0
		}
		end := pos + 80
		if end > len(out) {
			end = len(out)
		}
		if m := jvbRe.FindStringSubmatch(out[start:end]); len(m) >= 2 {
			jvbName = m[1]
			break
		}
		next := strings.Index(out[pos+36:], `._authActor.send({type:"AUTH_SUCCESS"`)
		if next == -1 {
			break
		}
		pos += 36 + next
	}
	if jvbName == "" {
		return out, 0
	}

	rHCand := "c"
	if valIdx := strings.Index(out, "validate_no_token"); valIdx != -1 {
		ctxStart := valIdx - 900
		if ctxStart < 0 {
			ctxStart = 0
		}
		cm := regexp.MustCompile(`(` + ident + `)\.hasToken\?"yes":"no"`).FindStringSubmatch(out[ctxStart:valIdx])
		if len(cm) >= 2 {
			rHCand = cm[1]
		}
	}

	noTokenRe := regexp.MustCompile(`(` + ident + `)!=="signedOut"&&(` + ident + `)!=="validatingLogin"&&(` + ident + `)!=="loginError"&&` + ident + `\((` + ident + `),\{trigger:"validate_no_token"\},!1\)`)
	var c1 int
	out, c1 = replaceWindowSlice(out, "validate_no_token", noTokenRe, func(g []string) string {
		qVar, aVar := g[1], g[4]
		return fmt.Sprintf(`%s!=="validatingLogin"&&%s!=="loginError"&&%s(%s,%s||{isGcpTos:!1,projectId:"",location:""})`, qVar, qVar, jvbName, aVar, rHCand)
	}, 140, 80)
	count += c1

	catchRe2 := regexp.MustCompile(`((` + ident + `)&&(` + ident + `)\?` + regexp.QuoteMeta(jvbName) + `\((` + ident + `),` + ident + `\):` + `\(` + ident + `\.startupAuth\.fallback=` + ident + `\?"transient_fallback":"error_fallback",)(` + ident + `)\._authActor\.send\(\{type:"SIGN_OUT"\}\)(\))`)
	var c2 int
	out, c2 = replaceWindowSlice(out, "transient_fallback", catchRe2, func(g []string) string {
		tVar, aVar := g[3], g[4]
		return fmt.Sprintf(`%s%s(%s,%s||%s||{isGcpTos:!1,projectId:"",location:""})%s`, g[1], jvbName, aVar, tVar, rHCand, g[6])
	}, 160, 120)
	count += c2

	kvbRe := regexp.MustCompile(`(\(?\(?(` + ident + `)=` + ident + `==="uninitialized"\)?&&(` + ident + `)!=="licenseRequired"&&` + ident + `!=="projectRequired"\?)(` + ident + `)\._authActor\.send\(\{type:"SIGN_OUT"\}\)(:` + ident + `\(await ` + ident + `\(` + ident + `\(` + ident + `,\{trigger:"validate_invalid",failureCase:` + ident + `\},` + ident + `,` + ident + `\?\{callOptions:` + ident + `,projectId:(` + ident + `)\.projectId,location:` + ident + `\.location\}:void 0\)\)\))`)
	var c3 int
	out, c3 = replaceWindowSlice(out, `"licenseRequired"`, kvbRe, func(g []string) string {
		aVar, tail, cVar := g[4], g[5], g[6]
		return fmt.Sprintf(`%s%s(%s,%s||{isGcpTos:!1,projectId:"",location:""})%s`, g[1], jvbName, aVar, cVar, tail)
	}, 160, 280)
	count += c3

	return out, count
}

// PatchUserStatusDraftSafe prevents Immer from storing a revoked child proxy on userStatus[Symbol("PENDING_PLAN_CHANGE_NUX")].
func PatchUserStatusDraftSafe(source string) (string, int) {
	if !strings.Contains(source, "PENDING_PLAN_CHANGE_NUX") {
		return source, 0
	}
	reAssign := regexp.MustCompile(`(\[` + ident + `\]:)(` + ident + `)\.pendingPlanChangeNux(\})`)
	return replaceWindowSlice(source, "PENDING_PLAN_CHANGE_NUX", reAssign, func(g []string) string {
		return fmt.Sprintf(`%s((_n=>_n?{tierId:_n.tierId,planName:_n.planName}:void 0)(%s.pendingPlanChangeNux))%s`, g[1], g[2], g[3])
	}, 200, 1800)
}

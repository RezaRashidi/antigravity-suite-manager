# Antigravity Suite Manager — Engineering Standards & Architecture Rules

These standards apply across all Go, JavaScript, Python, and Shell code in this repository (alongside the release and privacy workflow rules in `AGENTS.md`).

## 1. Architecture, Modularity & Decoupling

1. **Strict Patch & Feature Decoupling:**
   - Every patch and add-on module must install, update, and uninstall independently.
   - Missing, disabled, or removed optional add-ons must never crash the core app, router, proxy, or unrelated UI tabs. Enforce explicit dependency declarations in the patch manifest, defensive UI/backend guards, optional imports, and clean fallbacks.
2. **Non-Destructive Unpatching by Default:**
   - Removing any patch or feature that stores user configuration or data must preserve that data by default; purging user data requires an explicit opt-in action.
3. **Single Source of Truth & File Size Discipline:**
   - Keep shared logic in one canonical module rather than duplicating implementations across Go, JavaScript, or Shell.
   - Keep modules small, cohesive, and single-responsibility: every non-test `.go` file MUST remain `<= 500` lines (target `150–420` lines), and JavaScript router/UI features should be split cleanly into focused part files rather than growing monoliths.
4. **Cross-Provider Isolation:**
   - Keep model catalogs, placeholder/alias registries, context limits, credentials, utility routing rules, and active concurrent sessions isolated per provider and account. Switching or updating one provider must never corrupt or evict active models, sessions, or subagents of another provider.

## 2. Performance, Caching & Stream Reliability

1. **Non-Blocking Interactive Paths & I/O:**
   - Never block interactive HTTP endpoints (`/bind`, `/set-active`, control actions) or UI renders behind live upstream network RPCs. Prefer stale-while-revalidate caches, cached UI/DOM references, asynchronous background refreshes, and deduplicated reload requests.
2. **Linear Memory & Incremental File Processing:**
   - Avoid `O(N^2)` buffer concatenation in proxies and streams (use chunk queues or pre-sized buffers) and avoid synchronous full-file reads of large logs or transcripts on hot event-loop paths (use incremental offset-based scanning and caching).
3. **Resilient Streaming, Watchdogs & Provider Caching:**
   - Distinguish active upstream progress (live reasoning/content chunks) from true idle stalls or repetition loops before cancelling streams, accounting for concurrent stream load.
   - Guard response writers against duplicate sends on overlapping timeout/error events.
   - Preserve deterministic session identifiers, prompt cache keys, and historical tool-call IDs across turns to maximize provider prompt cache hits, with safe parameter fallbacks on upstream `400` errors.

## 3. Security & Privacy (Fail-Closed by Default)

1. **Fail-Closed Trust Boundaries:**
   - On capacity saturation, malformed payloads, or ambiguous authorization, reject or drop the request—never fall back to unauthenticated or unfiltered behavior.
   - Restrict host administration, proxy reconfiguration, account mutations, and network probing routes to verified local administrative contexts; never expose them to shared/guest links.
2. **Hardening Local Servers, Network & CLI Calls:**
   - Validate `Host`, `Origin`, and `Sec-Fetch-Site` headers against loopback origins on local control servers to block DNS rebinding/CSRF, enforce request body size limits (`http.MaxBytesReader`), and validate/allowlist schemes and hosts for outbound proxy/update URLs.
   - Always terminate CLI option parsing with `--` before passing user-supplied paths or values, and never pass command output or untrusted strings through `eval` in Shell scripts.
3. **Update Integrity & Atomic Persistence:**
   - Verify cryptographic checksums (SHA-256) and binary headers before installing downloaded executables, clean up temporary artifacts on failure, strip auth headers across external redirects, and write all config/account state atomically.
4. **Zero Real User Data in Code & Logs:**
   - Redact tokens, keys, cookies, and personal identifiers automatically before logging errors or traffic, and strictly use RFC 2606 placeholders in all tests, fixtures, docs, and examples.

## 4. Cross-Platform Parity & Environment Resilience

1. **Linux & Windows (`amd64`/`arm64`) and App/IDE Parity:**
   - Maintain feature parity across both OS targets and both App/IDE builds unless explicitly scoped in patch metadata.
   - Isolate OS-specific APIs with build tags (`*_unix.go`, `*_windows.go`), guard OS-exclusive workflows (Linux shell scripts, GNOME keyring, X11 bounds) on unsupported platforms, and avoid CGo dependencies in Go packages.
2. **Process Hygiene & Self-Contained Assets:**
   - Always check process launch errors and reap spawned children cleanly (`cmd.Wait()`) to avoid zombie processes.
   - Never rely solely on OS-installed fonts or permissive runtime defaults; provide layered fallbacks (`local`, bundled offline assets, CDN) and keep Content Security Policies (CSP) aligned across App, IDE, Share Gateway, and exported artifacts.

## 5. UX & UI Standards

1. **Inline Confirmations, Errors & Editing:**
   - Render delete/unpatch confirmations, reload errors, and item edit forms inline within the target row or card—never hijack top-of-page forms or reset user scroll position when interacting with list items.
2. **Theme Parity & Responsive Layout:**
   - Support both Dark and Light themes cleanly with accessible contrast across every modal, tab, and control panel.
   - Wrap long URLs and identifiers gracefully (`overflow-wrap: anywhere` rather than mid-word breaks) and consolidate functionally identical options with clear descriptions instead of confusing duplicates.
3. **Honest Status & Lifecycle Cleanup:**
   - Only report success states after verified backend persistence and HTTP `ok` responses; clear all timers, intervals, and window/key listeners cleanly on modal close or view teardown, and never reuse a single Gio `widget.Clickable` across two simultaneously rendered widgets.

## 6. Go Coding Standards (`cmd/` & `internal/`)

1. **Standard Library & Established Packages First:**
   - Prefer the Go standard library (`net/http`, `encoding/*`, `archive/*`, `compress/*`, `os/exec`, `io`, `sync`) and well-maintained, CGo-free packages (`gioui.org`, `github.com/spf13/cobra`, `github.com/creativeprojects/go-selfupdate`, `github.com/Masterminds/semver/v3`, `github.com/shirou/gopsutil/v4`, `golift.io/asar`, `github.com/ncruces/zenity`, `modernc.org/sqlite`, `google.golang.org/protobuf`). Never reinvent binary parsers, archives, CLI parsers, semver comparisons, or shell out to Python/Node/Bash for logic covered by Go libraries.
2. **Package Layout & Go Doc Comments:**
   - Organize `cmd/` by command domain (`main.go`, `cmd_patch.go`, `cmd_install.go`, `cmd_ops.go`) and `internal/` by clear concerns (`types.go`, `state*.go`, `view_*.go`, `events*.go`, `*_store.go`, `*_actions.go`).
   - Include a `// Package <name> ...` comment in every package and effective Go doc comments starting with the exact identifier name on every exported symbol. Keep nesting shallow via early returns and comment non-obvious invariants ("why", not "what").
3. **Error Wrapping & Concurrency Safety:**
   - Wrap errors with context (`fmt.Errorf("...: %w", err)`), apply `context.WithTimeout` to network and I/O operations, reuse shared HTTP clients, protect shared state with `sync.Mutex` / `sync.RWMutex`, and serialize background jobs through worker queues (`runAsync`).

## 7. Test Integrity & Mandatory Verification Gates

1. **Real Execution & Zero Silent Skips:**
   - Every Python test file must inherit `unittest.TestCase` so `unittest discover` executes 100% of test cases without silent skips; every JavaScript test file must use structured `node:test` suites.
   - Never rely solely on source-text assertions to validate runtime behavior—write real behavioral, security-boundary, error-path, and concurrency regression tests for critical flows.
2. **Test Isolation & Speed:**
   - Guard all tests with `ANTIGRAVITY_TEST=1` and mock browsers, OAuth, subprocesses, and external network calls; avoid unnecessary sleeps or heavy redundant scans so suites stay fast.
3. **Mandatory Verification Checklist Before Completing Work:**
   - Format, vet, and check the Go `<= 500` line limit:
     ```bash
     gofmt -s -w cmd internal
     go vet -mod=mod ./...
     awk 'FNR==1{c=0} {c++} ENDFILE{if(c>500) {print FILENAME ": " c " lines"; err=1}} END{exit err}' $(find cmd internal -name '*.go' ! -name '*_test.go')
     ```
   - Run all test suites: `go test -race -count=1 -mod=mod ./...`, `ANTIGRAVITY_TEST=1 node --test tests/test_*.js`, and `python3 -m unittest discover -s tests -p 'test_*.py'`.
   - Verify Windows cross-compilation (`GOOS=windows GOARCH=amd64` and `arm64`) and rebuild `~/.local/bin/antigravity-turbo` after modifying Go code.
   - Bump affected versions in `bin/lib/patch/patch_versions.json` and run `bash ~/.antigravity-suite-manager/bin/manage-antigravity.sh patch-all`.

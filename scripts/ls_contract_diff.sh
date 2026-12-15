#!/usr/bin/env bash
set -euo pipefail

BIN="${1:-${ANTIGRAVITY_LS_BINARY:-/opt/Antigravity-x64/resources/bin/language_server}}"
if [ ! -f "$BIN" ]; then
  echo "Usage: $0 /path/to/language_server (not found: $BIN)" >&2
  exit 1
fi

echo "== Checking language_server protobuf contract against: $BIN =="
for sym in \
  LoadCodeAssistResponse \
  OnboardUserResponse \
  FetchAvailableModelsResponse \
  FetchAdminControlsResponse \
  ListExperimentsResponse \
  FetchConfigResponse \
  paid_tier \
  current_tier \
  allowed_tiers \
  ineligible_tiers \
  g1_tier; do
  if grep -aq "$sym" "$BIN"; then
    printf "  [OK]   %s\n" "$sym"
  else
    printf "  [MISS] %s (CONTRACT DRIFT DETECTED!)\n" "$sym"
    exit 1
  fi
done

echo "== Running Go strict protobuf contract tests against $BIN =="
ANTIGRAVITY_TEST=1 ANTIGRAVITY_LS_BINARY="$BIN" go test -v ./internal/gateway -run "TestLSContract|TestInjectExperimentsOverridesProtoSchema"

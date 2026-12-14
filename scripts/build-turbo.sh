#!/usr/bin/env bash
# Single-source builder for Antigravity Turbo with compressed embedded headless antigravity-daemon.
set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_DIR"

TARGET_OS="${1:-$(go env GOOS)}"
TARGET_ARCH="${2:-$(go env GOARCH)}"
OUT_BIN="${3:-}"
if [ -z "$OUT_BIN" ]; then
    OUT_BIN="antigravity-turbo"
    [ "$TARGET_OS" = "windows" ] && OUT_BIN="antigravity-turbo.exe"
fi

mkdir -p "$(dirname "$OUT_BIN")"
TMP_DAEMON="$(mktemp "/tmp/agy-daemon-${TARGET_OS}-${TARGET_ARCH}-XXXXXX")"
[ "$TARGET_OS" = "windows" ] && mv "$TMP_DAEMON" "${TMP_DAEMON}.exe" && TMP_DAEMON="${TMP_DAEMON}.exe"
GZ_TARGET="${REPO_DIR}/internal/updater/embedded_daemon.gz"

cleanup() {
    rm -f "$TMP_DAEMON" "$GZ_TARGET" "${GZ_TARGET}.tmp"
}
trap cleanup EXIT

CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$TARGET_ARCH" \
    go build -mod=mod -tags nomsgpack -trimpath -ldflags="-s -w" -o "$TMP_DAEMON" ./cmd/antigravity-daemon
gzip -5 -c "$TMP_DAEMON" > "${GZ_TARGET}.tmp"
mv -f "${GZ_TARGET}.tmp" "$GZ_TARGET"

CGO_VAL="1"
LDFLAGS="-s -w -X 'gioui.org/app.ID=antigravity-turbo'"
if [ "$TARGET_OS" = "windows" ]; then
    CGO_VAL="0"
    LDFLAGS="-s -w -H windowsgui -X 'gioui.org/app.ID=antigravity-turbo'"
fi

CGO_ENABLED="$CGO_VAL" GOOS="$TARGET_OS" GOARCH="$TARGET_ARCH" \
    go build -mod=mod -tags "nomsgpack embed_daemon" -trimpath -ldflags="$LDFLAGS" -o "$OUT_BIN" ./cmd/antigravity-turbo

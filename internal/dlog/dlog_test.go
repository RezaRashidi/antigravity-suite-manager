package dlog

import (
	"bytes"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInitRotatesAndRedactsSecrets(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "daemon.log")

	var stderrBuf bytes.Buffer
	if err := Init(Options{
		FilePath:     logPath,
		Level:        "info",
		MaxFileBytes: 180,
		MaxArchives:  3,
		AlsoStderr:   true,
		Stderr:       &stderrBuf,
	}); err != nil {
		t.Fatalf("Init unexpected error: %v", err)
	}
	defer func() { _ = Close() }()

	if ActiveFilePath() != logPath {
		t.Fatalf("ActiveFilePath=%q want %q", ActiveFilePath(), logPath)
	}

	Debugf("hidden-debug-line")
	if strings.Contains(stderrBuf.String(), "hidden-debug-line") {
		t.Fatalf("debug line should not emit at info level")
	}

	SetLevel("debug")
	if !IsDebug() || GetLevel() != "debug" {
		t.Fatalf("expected debug level active")
	}
	Debugf("visible-debug token=ya29.super-secret-oauth-token-1234567890")
	log.Printf("repeated-entry secret=GOCSPX-abc12345678901234567890 padding-0001")
	log.Printf("repeated-entry padding-0002 to force segment rotation cleanly")
	log.Printf("repeated-entry padding-0003 more bytes to rotate")

	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read active log: %v", err)
	}
	rot1, err := os.ReadFile(logPath + ".1")
	if err != nil {
		t.Fatalf("expected rotated archive %s.1: %v", logPath, err)
	}
	combined := string(data) + "\n" + string(rot1) + "\n" + stderrBuf.String()
	if strings.Contains(combined, "ya29.super-secret-oauth-token") {
		t.Fatalf("OAuth token leaked into log: %s", combined)
	}
	if strings.Contains(combined, "GOCSPX-abc1234567890") {
		t.Fatalf("client secret leaked into log: %s", combined)
	}
	if !strings.Contains(combined, "visible-debug") {
		t.Fatalf("expected debug line after SetLevel(debug)")
	}
}

func TestInitFailOpenOnUnwritablePath(t *testing.T) {
	dir := t.TempDir()
	blocker := filepath.Join(dir, "file-as-dir")
	if err := os.WriteFile(blocker, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	var stderrBuf bytes.Buffer
	err := Init(Options{
		FilePath:   filepath.Join(blocker, "daemon.log"),
		Level:      "info",
		AlsoStderr: true,
		Stderr:     &stderrBuf,
	})
	if err == nil {
		t.Fatalf("expected Init to report open error on invalid parent dir")
	}
	defer func() { _ = Close() }()

	// Logging must remain fail-open and still write to stderr without panicking.
	Infof("still-alive-without-disk")
	if !strings.Contains(stderrBuf.String(), "still-alive-without-disk") {
		t.Fatalf("expected fail-open write to stderr, got %q", stderrBuf.String())
	}
}

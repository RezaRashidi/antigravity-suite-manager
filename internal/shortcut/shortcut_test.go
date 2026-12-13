package shortcut

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/sergeymakinen/go-ico"
)

func TestTurboIconHasDistinctLightningBolt(t *testing.T) {
	tmp := t.TempDir()
	turboPNG := filepath.Join(tmp, "turbo.png")
	plainPNG := filepath.Join(tmp, "plain.png")
	turboICO := filepath.Join(tmp, "turbo.ico")

	if err := EnsureTurboPNG(turboPNG, true); err != nil {
		t.Fatalf("EnsureTurboPNG failed: %v", err)
	}
	if err := EnsurePlainPNG(plainPNG, true); err != nil {
		t.Fatalf("EnsurePlainPNG failed: %v", err)
	}
	if err := EnsureTurboICO(turboICO, true); err != nil {
		t.Fatalf("EnsureTurboICO failed: %v", err)
	}

	bTurbo, err := os.ReadFile(turboPNG)
	if err != nil || len(bTurbo) < 1000 {
		t.Fatalf("unexpected turbo.png size: %d err=%v", len(bTurbo), err)
	}
	bPlain, err := os.ReadFile(plainPNG)
	if err != nil || len(bPlain) < 1000 {
		t.Fatalf("unexpected plain.png size: %d err=%v", len(bPlain), err)
	}
	if string(bTurbo) == string(bPlain) {
		t.Fatalf("turbo PNG must visually differ from plain Antigravity PNG")
	}

	bICO, err := os.ReadFile(turboICO)
	if err != nil || len(bICO) < 1000 {
		t.Fatalf("unexpected turbo.ico size: %d err=%v", len(bICO), err)
	}
	imgsTurbo, err := ico.DecodeAll(bytes.NewReader(bICO))
	if err != nil || len(imgsTurbo) < 2 {
		t.Fatalf("expected multi-size valid turbo.ico, got len=%d err=%v", len(imgsTurbo), err)
	}

	plainICO := filepath.Join(tmp, "plain.ico")
	if err := EnsurePlainICO(plainICO, true); err != nil {
		t.Fatalf("EnsurePlainICO failed: %v", err)
	}
	bPlainICO, err := os.ReadFile(plainICO)
	if err != nil || len(bPlainICO) < 1000 {
		t.Fatalf("unexpected plain.ico size: %d err=%v", len(bPlainICO), err)
	}
	imgsPlain, err := ico.DecodeAll(bytes.NewReader(bPlainICO))
	if err != nil || len(imgsPlain) < 2 {
		t.Fatalf("expected multi-size valid plain.ico, got len=%d err=%v", len(imgsPlain), err)
	}
}

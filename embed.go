// Package suiteassets embeds runtime JavaScript, CSS, fonts, version metadata, and master icons.
package suiteassets

import "embed"

// SuiteVersion holds the canonical repository version read from VERSION.
//
//go:embed VERSION
var SuiteVersion string

// MasterIconPNG holds the white tray/app PNG icon used to generate Desktop/ICO icons.
//
//go:embed assets/antigravity-master-white.png
var MasterIconPNG []byte

// ServerIconPNG holds the dark/black square Antigravity PNG icon used for Server Mode PWA/favicon icons.
//
//go:embed assets/antigravity-master-black.png
var ServerIconPNG []byte

// PatchRegistryJSON embeds only patch_versions.json (~20KB) so lightweight consumers like
// internal/version and antigravity-daemon do not pull the full 1.4MB PatchFS into their binaries.
//
//go:embed bin/lib/patch/patch_versions.json
var PatchRegistryJSON []byte

// PatchFS embeds all JS/CSS/font/JSON patch payloads cleanly without including compiled binaries.
//
//go:embed bin/lib/patch/patch_versions.json
//go:embed bin/lib/patch/*.js
//go:embed bin/lib/patch/ui/*
//go:embed bin/lib/patch/rtl/*
//go:embed bin/lib/patch/experiments/*
//go:embed bin/lib/patch/telemetry/*
//go:embed bin/lib/patch/response_export/*
//go:embed bin/lib/patch/stall_guard/*
//go:embed bin/lib/patch/chat_tools/*
//go:embed bin/lib/patch/context_cost/*
var PatchFS embed.FS

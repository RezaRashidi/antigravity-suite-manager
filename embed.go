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

// PatchFS embeds all JS/CSS/font/JSON patch payloads cleanly without including compiled binaries.
//
//go:embed bin/lib/patch/patch_versions.json
//go:embed bin/lib/patch/*.js
//go:embed bin/lib/patch/router/*.js
//go:embed bin/lib/patch/router/package.json
//go:embed bin/lib/patch/ui/*
//go:embed bin/lib/patch/rtl/*
//go:embed bin/lib/patch/experiments/*
//go:embed vendor/antigravity-model-proxy/package.json
//go:embed vendor/antigravity-model-proxy/dist/*.js
//go:embed vendor/antigravity-model-proxy/dist/preload_parts/*.js
//go:embed vendor/antigravity-model-proxy/dist/proxy/*.js
//go:embed vendor/antigravity-model-proxy/dist/proxy/translators/*.js
//go:embed vendor/antigravity-model-proxy/dist/services/*.js
var PatchFS embed.FS

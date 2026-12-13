'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SHIM = path.join(ROOT, 'bin', 'manage-antigravity.sh');

test('thin manage-antigravity.sh shim is < 90 lines and forwards legacy commands to antigravity-turbo', () => {
    const src = fs.readFileSync(SHIM, 'utf8');
    const lines = src.trim().split('\n').length;
    assert.ok(lines <= 90, `Expected slim thin shim <= 90 lines, got ${lines}`);
    assert.ok(!src.includes('PYTHONPATH'), 'Thin shim must not reference PYTHONPATH');
    assert.ok(!src.includes('.py'), 'Thin shim must not execute Python files');

    const turboBin = path.join(process.env.HOME || '', '.local', 'bin', 'antigravity-turbo');
    assert.ok(fs.existsSync(turboBin), `Expected compiled binary at ${turboBin}`);

    const env = { ...process.env, ANTIGRAVITY_TURBO_BIN: turboBin };
    for (const args of [
        ['--help'],
        ['patch-all', '--help'],
        ['unpatch-all', '--help'],
        ['patch-rtl', '--help'],
        ['keyring', '--help'],
        ['cloud-sync', '--help'],
        ['history', '--help'],
        ['benchmark', '--help'],
        ['backups', '--help'],
    ]) {
        const out = execFileSync('bash', [SHIM, ...args], { env, encoding: 'utf8' });
        assert.ok(out.length > 10, `Expected help output for shim ${args.join(' ')}`);
    }

    const verOut = execFileSync('bash', [SHIM, 'version', '--json'], { env, encoding: 'utf8' });
    const parsed = JSON.parse(verOut);
    assert.ok(parsed.version && parsed.patches && parsed.patches.selector, 'Shim version --json must return Go snapshot');
});

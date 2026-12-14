'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SHIM = path.join(ROOT, 'bin', 'manage-antigravity.sh');

function makeMockTurbo(dir) {
    const mockBin = path.join(dir, 'antigravity-turbo');
    const script = [
        '#!/usr/bin/env bash',
        'python3 -c \'import json, sys; print(json.dumps({"argv": sys.argv[1:]}))\' "$@" 2>/dev/null || {',
        '  printf "["',
        '  first=1',
        '  for a in "$@"; do',
        '    [ $first -eq 0 ] && printf ","',
        '    first=0',
        '    printf "\\"%s\\"" "$a"',
        '  done',
        '  printf "]\\n"',
        '}',
        '',
    ].join('\n');
    fs.writeFileSync(mockBin, script, { mode: 0o755 });
    return mockBin;
}

describe('Thin manage-antigravity.sh CLI shim', () => {
    test('remains <= 90 lines with zero Python/PYTHONPATH references', () => {
        const src = fs.readFileSync(SHIM, 'utf8');
        const lines = src.trim().split('\n').length;
        assert.ok(lines <= 90, `Expected slim thin shim <= 90 lines, got ${lines}`);
        assert.ok(!src.includes('PYTHONPATH'), 'Thin shim must not reference PYTHONPATH');
        assert.ok(!src.includes('.py'), 'Thin shim must not execute Python files');
    });

    test('strips --no-auto-update and routes all legacy and v4 subcommands cleanly', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shim-test-'));
        try {
            const mockBin = makeMockTurbo(tmpDir);
            const env = {
                ...process.env,
                ANTIGRAVITY_TEST: '1',
                ANTIGRAVITY_TURBO_BIN: mockBin,
                HOME: tmpDir,
                REAL_HOME: tmpDir,
                PATH: `${tmpDir}:${process.env.PATH || ''}`,
            };

            const runShim = (args) => {
                const raw = execFileSync('bash', [SHIM, ...args], { env, encoding: 'utf8' }).trim();
                const parsed = JSON.parse(raw);
                return Array.isArray(parsed) ? parsed : parsed.argv;
            };

            assert.deepEqual(runShim(['--no-auto-update', 'version', '--json']), ['version', '--json']);
            assert.deepEqual(runShim(['--no-auto-update', '--no-auto-update', 'status']), ['status']);
            assert.deepEqual(runShim(['patch-all', '--app']), ['patch', '--force', '--app']);
            assert.deepEqual(runShim(['unpatch-rtl']), ['unpatch', '--only', 'rtl']);
            assert.deepEqual(runShim(['downgrade', '--version', '1.2.3']), ['install', 'downgrade', '--version', '1.2.3']);
            assert.deepEqual(runShim(['all', '--force']), ['install', 'all', '--force']);
            assert.deepEqual(runShim(['app']), ['install', 'app']);
            assert.deepEqual(runShim(['ide']), ['install', 'ide']);
            assert.deepEqual(runShim(['migrate-chats', '--source', '/tmp/src']), ['history', 'migrate', '--source', '/tmp/src']);
            assert.deepEqual(runShim(['merge-history', '--force']), ['history', 'merge', '--force']);
            assert.deepEqual(runShim(['history', 'list']), ['history', 'list']);
            assert.deepEqual(runShim(['fix-checksums']), ['checksums', '--fix']);
            assert.deepEqual(runShim(['patch-checksums']), ['checksums', '--fix']);
            assert.deepEqual(runShim(['checksums']), ['checksums', '--fix']);
            assert.deepEqual(runShim(['create-instance', 'app', 'work', 'isolated']), ['instances', 'create', 'app', 'work', 'isolated']);
            assert.deepEqual(runShim(['list-instances', '--json']), ['instances', 'list', '--json']);
            assert.deepEqual(runShim(['remove-instance', 'work']), ['instances', 'remove', 'work']);
            assert.deepEqual(runShim(['set-history', 'work', 'shared']), ['instances', 'set-history', 'work', 'shared']);
            assert.deepEqual(runShim(['set-skills', 'work', 'isolated']), ['instances', 'set-skills', 'work', 'isolated']);
            assert.deepEqual(runShim(['set-accounts', 'work', 'isolated']), ['instances', 'set-accounts', 'work', 'isolated']);
            assert.deepEqual(runShim(['detect', '--json']), ['detect', '--json']);
            assert.deepEqual(runShim(['usage', '--json']), ['usage', '--json']);
            assert.deepEqual(runShim(['clean-data', 'cache', '--yes']), ['clean-data', 'cache', '--yes']);
            assert.deepEqual(runShim(['models', 'list', '--json']), ['models', 'list', '--json']);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

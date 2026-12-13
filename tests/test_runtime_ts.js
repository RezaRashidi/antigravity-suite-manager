'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const CORE_BUNDLE = path.join(ROOT, 'bin', 'lib', 'patch', 'ui', 'runtime_core.bundle.js');

test('runtime-ts passes tsc + security lint and compiles runtime_core.bundle.js', () => {
    execFileSync('node', [path.join(ROOT, 'runtime-ts', 'build.mjs')], { cwd: path.join(ROOT, 'runtime-ts'), stdio: 'pipe' });
    assert.ok(fs.existsSync(CORE_BUNDLE), 'runtime_core.bundle.js must be emitted into bin/lib/patch/ui/');
    const src = fs.readFileSync(CORE_BUNDLE, 'utf8');
    assert.ok(!src.includes('.innerHTML'), 'runtime_core must remain innerHTML-free');
});

test('DisposableScope cleans up listeners and timers cleanly without leaks', () => {
    const code = fs.readFileSync(CORE_BUNDLE, 'utf8');
    const sandbox = {
        window: {},
        globalThis: null,
        setInterval,
        clearInterval,
        setTimeout,
        clearTimeout,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox);

    const rt = sandbox.__AntigravityRuntimeTS;
    assert.ok(rt && typeof rt.DisposableScope === 'function');

    let added = 0;
    let removed = 0;
    const listeners = new Map();
    const fakeTarget = {
        addEventListener(type, fn) {
            added++;
            listeners.set(type, fn);
        },
        removeEventListener(type) {
            removed++;
            listeners.delete(type);
        },
    };

    const scope = new rt.DisposableScope();
    scope.on(fakeTarget, 'suite:rtl-fonts-updated', () => {});
    scope.interval(() => {}, 60000);
    assert.equal(scope.size, 2);
    assert.equal(added, 1);

    scope.dispose();
    assert.equal(scope.size, 0);
    assert.equal(scope.isDisposed, true);
    assert.equal(removed, 1);
    assert.equal(listeners.size, 0);

    // Post-dispose additions invoke cleanup safely without leaking.
    let lateCleaned = false;
    scope.add(() => { lateCleaned = true; });
    assert.equal(lateCleaned, true);
});

test('Pure-DOM el() builds elements without innerHTML and sanitizes hrefs', () => {
    const code = fs.readFileSync(CORE_BUNDLE, 'utf8');
    const sandbox = { globalThis: null };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox);
    const rt = sandbox.__AntigravityRuntimeTS;

    const fakeDoc = {
        createTextNode(t) { return { nodeType: 3, textContent: t }; },
        createElement(tag) {
            const attrs = {};
            const kids = [];
            return {
                tagName: tag.toUpperCase(),
                attrs,
                children: kids,
                setAttribute(k, v) { attrs[k] = v; },
                appendChild(c) { kids.push(c); },
            };
        },
    };

    const anchor = rt.el(fakeDoc, 'a', { href: 'javascript:alert(1)', text: '<script>x</script>' });
    assert.equal(anchor.attrs.href, '#', 'javascript: scheme must sanitize to #');
    assert.equal(anchor.children[0].nodeType, 3, 'Text must be appended via createTextNode, never HTML');
});

test('sidecar_supervisor.js generates 256-bit session tokens and resolves Turbo binary', () => {
    const supPath = path.join(ROOT, 'bin', 'lib', 'patch', 'router', 'sidecar_supervisor.js');
    assert.ok(fs.existsSync(supPath), 'sidecar_supervisor.js must be compiled into router/');
    const sup = require(supPath);
    const tok = sup.generateSessionToken();
    assert.match(tok, /^[0-9a-f]{64}$/, 'Session capability token must be 256-bit hex');
    const tmpBin = path.join(ROOT, 'bin', 'manage-antigravity.sh');
    assert.equal(sup.resolveTurboBinary(tmpBin), tmpBin);
});

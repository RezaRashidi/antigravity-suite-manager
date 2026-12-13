import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PATCH_DIR = path.join(ROOT, 'bin', 'lib', 'patch');
const DIST_DIR = path.join(HERE, 'dist');
const lintOnly = process.argv.includes('--lint-only');

const BANNED_PATTERNS = [
    { name: 'innerHTML assignment', re: /\.innerHTML\s*[+=]/ },
    { name: 'outerHTML assignment', re: /\.outerHTML\s*[+=]/ },
    { name: 'eval() call', re: /\beval\s*\(/ },
    { name: 'new Function()', re: /\bnew\s+Function\s*\(/ },
    { name: 'spawnSync() call', re: /\bspawnSync\s*\(/ },
];

function walkExt(dir, ext) {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) out.push(...walkExt(p, ext));
        else if (ent.name.endsWith(ext)) out.push(p);
    }
    return out;
}

function runStaticGates() {
    const uiCheckFiles = [
        ...walkExt(path.join(HERE, 'src'), '.ts'),
        ...walkExt(path.join(PATCH_DIR, 'ui'), '.js'),
        ...walkExt(path.join(PATCH_DIR, 'rtl'), '.js'),
        ...walkExt(path.join(PATCH_DIR, 'experiments', 'suite_features_parts'), '.js'),
        ...[
            path.join(PATCH_DIR, 'experiments', 'experiments_ui_app.js'),
            path.join(PATCH_DIR, 'experiments', 'experiments_ui_ide.js'),
            path.join(PATCH_DIR, 'experiments', 'response_exporter.js'),
        ].filter((p) => fs.existsSync(p)),
    ];
    for (const f of uiCheckFiles) {
        const src = fs.readFileSync(f, 'utf8');
        for (const rule of BANNED_PATTERNS) {
            if (rule.re.test(src)) {
                throw new Error(`Security lint failed (${rule.name}) in ${path.relative(ROOT, f)}`);
            }
        }
    }
    const tscBin = path.join(HERE, 'node_modules', '.bin', 'tsc');
    execFileSync(tscBin, ['--noEmit', '-p', path.join(HERE, 'tsconfig.json')], { stdio: 'inherit' });
}

async function buildBundles() {
    fs.mkdirSync(DIST_DIR, { recursive: true });
    await esbuild.build({
        entryPoints: [path.join(HERE, 'src', 'index.ts')],
        bundle: true,
        format: 'iife',
        target: ['es2022'],
        platform: 'browser',
        outfile: path.join(DIST_DIR, 'runtime_core.bundle.js'),
    });
    fs.copyFileSync(
        path.join(DIST_DIR, 'runtime_core.bundle.js'),
        path.join(PATCH_DIR, 'ui', 'runtime_core.bundle.js')
    );

    await esbuild.build({
        entryPoints: [path.join(HERE, 'src', 'electron', 'sidecar_supervisor.ts')],
        bundle: true,
        format: 'cjs',
        target: ['node22'],
        platform: 'node',
        external: ['electron'],
        outfile: path.join(DIST_DIR, 'sidecar_supervisor.js'),
    });
    fs.copyFileSync(
        path.join(DIST_DIR, 'sidecar_supervisor.js'),
        path.join(PATCH_DIR, 'router', 'sidecar_supervisor.js')
    );
}

runStaticGates();
if (!lintOnly) {
    await buildBundles();
    console.log('[runtime-ts] Typecheck + lint + esbuild bundles OK');
} else {
    console.log('[runtime-ts] Typecheck + lint OK');
}

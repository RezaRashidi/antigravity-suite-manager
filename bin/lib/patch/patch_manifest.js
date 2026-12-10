'use strict';

/**
 * Shared patch version registry & manifest manager for App and IDE targets.
 */

const fs = require('fs');
const path = require('path');

function getRawFs() {
    try {
        return require('original-fs');
    } catch (_) {
        return fs;
    }
}

const REGISTRY_PATH = path.join(__dirname, 'patch_versions.json');

function loadPatchRegistry() {
    try {
        if (fs.existsSync(REGISTRY_PATH)) {
            const parsed = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
            if (parsed && parsed.patches && typeof parsed.patches === 'object') {
                return parsed.patches;
            }
        }
    } catch (_) {}
    return {};
}

function getPatchVersion(patchId) {
    const reg = loadPatchRegistry();
    return reg[patchId]?.version || '1.0.0';
}

function resolveManifestDir(targetKind, targetDir) {
    if (!targetDir) return null;
    if (targetKind === 'app') {
        if (fs.existsSync(path.join(targetDir, 'dist'))) return path.join(targetDir, 'dist');
        if (fs.existsSync(path.join(targetDir, 'utils.js'))) return targetDir;
        if (fs.existsSync(path.join(targetDir, 'resources'))) return path.join(targetDir, 'resources');
        return targetDir;
    }
    if (fs.existsSync(path.join(targetDir, 'resources', 'app', 'out'))) return path.join(targetDir, 'resources', 'app', 'out');
    if (fs.existsSync(path.join(targetDir, 'out'))) return path.join(targetDir, 'out');
    return targetDir;
}

function getManifestPath(targetKind, targetDir) {
    const dir = resolveManifestDir(targetKind, targetDir);
    return dir ? path.join(dir, 'suite_patches.json') : null;
}

function readManifest(targetKind, targetDir) {
    const mp = getManifestPath(targetKind, targetDir);
    if (!mp || !fs.existsSync(mp)) return { schema: 1, target: targetKind, patches: {} };
    try {
        const parsed = JSON.parse(fs.readFileSync(mp, 'utf8'));
        if (parsed && typeof parsed.patches === 'object' && parsed.patches !== null) {
            return parsed;
        }
    } catch (_) {}
    return { schema: 1, target: targetKind, patches: {} };
}

function writeManifest(mp, data) {
    if (!mp) return false;
    try {
        fs.mkdirSync(path.dirname(mp), { recursive: true });
        const tmp = `${mp}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
        fs.renameSync(tmp, mp);
        return true;
    } catch (_) {
        return false;
    }
}

function recordPatchApplied(targetKind, targetDir, patchId, extra = {}) {
    const mp = getManifestPath(targetKind, targetDir);
    if (!mp) return false;
    const reg = loadPatchRegistry();
    const version = String(extra.version || reg[patchId]?.version || '1.0.0');
    const data = readManifest(targetKind, targetDir);
    data.schema = 1;
    data.target = targetKind;
    data.patches = data.patches || {};
    data.patches[patchId] = {
        version,
        label: reg[patchId]?.label || patchId,
        appliedAt: new Date().toISOString(),
        ...extra,
        version,
    };
    return writeManifest(mp, data);
}

function removePatchRecorded(targetKind, targetDir, patchId) {
    const mp = getManifestPath(targetKind, targetDir);
    if (!mp || !fs.existsSync(mp)) return true;
    const data = readManifest(targetKind, targetDir);
    if (!data.patches || !(patchId in data.patches)) return true;
    delete data.patches[patchId];
    return writeManifest(mp, data);
}

function readAsarEntryBuffer(asarPath, parts) {
    const rawFs = getRawFs();
    if (!asarPath || !rawFs.existsSync(asarPath)) return null;
    try {
        const fd = rawFs.openSync(asarPath, 'r');
        try {
            const hdrPrefix = Buffer.alloc(16);
            if (rawFs.readSync(fd, hdrPrefix, 0, 16, 0) !== 16) return null;
            const headerSize = hdrPrefix.readUInt32LE(4);
            const jsonLen = hdrPrefix.readUInt32LE(12);
            if (jsonLen <= 0 || jsonLen > 32 * 1024 * 1024) return null;
            const jsonBuf = Buffer.alloc(jsonLen);
            if (rawFs.readSync(fd, jsonBuf, 0, jsonLen, 16) !== jsonLen) return null;
            let node = JSON.parse(jsonBuf.toString('utf8'));
            for (const part of parts) {
                if (!node || !node.files || !node.files[part]) return null;
                node = node.files[part];
            }
            if (node.offset === undefined || node.size === undefined) return null;
            const size = Number(node.size);
            const offset = Number(node.offset);
            const out = Buffer.alloc(size);
            rawFs.readSync(fd, out, 0, size, 8 + headerSize + offset);
            return out;
        } finally {
            rawFs.closeSync(fd);
        }
    } catch (_) {
        try {
            const vpath = path.join(asarPath, ...parts);
            if (fs.existsSync(vpath)) return fs.readFileSync(vpath);
        } catch (__) {}
        return null;
    }
}

function inspectAppInstallPatches(appDir) {
    const reg = loadPatchRegistry();
    const result = {};
    const asarPath = path.join(appDir || '', 'resources', 'app.asar');
    let asarPatches = {};
    const buf = readAsarEntryBuffer(asarPath, ['dist', 'suite_patches.json']);
    if (buf) {
        try { asarPatches = JSON.parse(buf.toString('utf8')).patches || {}; } catch (_) {}
    }
    const extPatches = readManifest('app', path.join(appDir || '', 'resources')).patches || {};
    for (const [id, info] of Object.entries(reg)) {
        if (!Array.isArray(info.targets) || !info.targets.includes('app')) continue;
        const rec = asarPatches[id] || extPatches[id];
        const markerFile = info.appMarker && info.appMarker.startsWith('ANTIGRAVITY_SUITE_')
            ? `antigravity_${id === 'window_bounds' ? 'window_bounds' : id}_patch.marker`
            : null;
        let installed = rec?.version || null;
        if (!installed && markerFile && readAsarEntryBuffer(asarPath, ['dist', markerFile])) {
            installed = 'legacy';
        }
        result[id] = {
            id,
            label: info.label || id,
            description: info.description || '',
            platforms: Array.isArray(info.platforms) ? info.platforms : ['linux', 'windows'],
            testedVersions: info.testedVersions || {},
            latestVersion: info.version,
            installedVersion: installed,
            status: !installed ? 'inactive' : (installed === info.version ? 'active' : 'outdated'),
        };
    }
    return result;
}

function inspectIdeInstallPatches(ideDir) {
    const reg = loadPatchRegistry();
    const result = {};
    const outDir = resolveManifestDir('ide', ideDir);
    const patches = outDir ? (readManifest('ide', ideDir).patches || {}) : {};
    for (const [id, info] of Object.entries(reg)) {
        if (!Array.isArray(info.targets) || !info.targets.includes('ide')) continue;
        let installed = patches[id]?.version || null;
        if (!installed && outDir) {
            if (info.ideMarkerFile && fs.existsSync(path.join(outDir, info.ideMarkerFile))) installed = 'legacy';
            else if (info.legacyIdeFile && fs.existsSync(path.join(outDir, info.legacyIdeFile))) installed = 'legacy';
        }
        result[id] = {
            id,
            label: info.label || id,
            description: info.description || '',
            platforms: Array.isArray(info.platforms) ? info.platforms : ['linux', 'windows'],
            testedVersions: info.testedVersions || {},
            latestVersion: info.version,
            installedVersion: installed,
            status: !installed ? 'inactive' : (installed === info.version ? 'active' : 'outdated'),
        };
    }
    return result;
}

function isTargetPatchCurrent(targetKind, installDir, patchId) {
    const map = targetKind === 'ide' ? inspectIdeInstallPatches(installDir) : inspectAppInstallPatches(installDir);
    return map[patchId]?.status === 'active';
}

if (require.main === module) {
    const [cmd, kind, dir, patchId, ver] = process.argv.slice(2);
    if (cmd === 'record' && kind && dir && patchId) {
        process.exit(recordPatchApplied(kind, dir, patchId, ver ? { version: ver } : {}) ? 0 : 1);
    } else if (cmd === 'remove' && kind && dir && patchId) {
        process.exit(removePatchRecorded(kind, dir, patchId) ? 0 : 1);
    } else if (cmd === 'is-up-to-date' && kind && dir && patchId) {
        process.exit(isTargetPatchCurrent(kind, dir, patchId) ? 0 : 1);
    } else if (cmd === 'inspect' && kind && dir) {
        const data = kind === 'ide' ? inspectIdeInstallPatches(dir) : inspectAppInstallPatches(dir);
        console.log(JSON.stringify(data, null, 2));
        process.exit(0);
    } else {
        console.error('Usage: patch_manifest.js <record|remove|is-up-to-date|inspect> <app|ide> <dir> [patchId] [version]');
        process.exit(1);
    }
}

module.exports = {
    loadPatchRegistry,
    getPatchVersion,
    resolveManifestDir,
    readManifest,
    recordPatchApplied,
    removePatchRecorded,
    readAsarEntryBuffer,
    inspectAppInstallPatches,
    inspectIdeInstallPatches,
    isTargetPatchCurrent,
};

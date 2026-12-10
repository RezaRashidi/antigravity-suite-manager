'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function getRealHome() {
    return process.env.REAL_HOME || os.homedir();
}

function getTurboExeName() {
    return process.platform === 'win32' ? 'antigravity-turbo.exe' : 'antigravity-turbo';
}

function findTurboBinary() {
    const exeName = getTurboExeName();
    const rh = getRealHome();
    const cands = [
        process.env.ANTIGRAVITY_TURBO_BIN,
        path.join(rh, '.config', 'antigravity', 'bin', exeName),
        path.join(rh, '.local', 'bin', exeName),
    ];
    if (process.platform === 'win32') {
        const la = process.env.LOCALAPPDATA || path.join(rh, 'AppData', 'Local');
        cands.push(
            path.join(la, 'antigravity-turbo', exeName),
            path.join(la, 'Programs', 'antigravity-turbo', exeName),
        );
    } else {
        cands.push('/usr/local/bin/' + exeName);
    }
    for (const c of cands) {
        try {
            if (c && fs.existsSync(c)) return c;
        } catch (_) {}
    }
    return null;
}

module.exports = {
    findTurboBinary,
    getRealHome,
    getTurboExeName,
};

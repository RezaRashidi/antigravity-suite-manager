// Multi-Account Router: Authentic Installed User-Agent Resolution Helper
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

let _cachedUserAgent = null;
let _cachedVersion = null;
let _cachedChangelist = null;
let _cachedSubclient = null;
let _lastCheck = 0;

function readVersionFromProc() {
    try {
        if (!fs.existsSync('/proc')) return null;
        const pids = fs.readdirSync('/proc').filter(p => /^\d+$/.test(p));
        for (const pid of pids) {
            try {
                const cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8');
                if (!cmd.includes('language_server')) continue;
                const mVer = cmd.match(/--override_ide_version\x00([^\x00]+)/);
                const mSub = cmd.match(/--subclient_type\x00([^\x00]+)/);
                if (mSub && mSub[1] && mSub[1].trim()) {
                    _cachedSubclient = mSub[1].trim();
                }
                if (mVer && mVer[1] && mVer[1].trim()) {
                    return mVer[1].trim();
                }
            } catch (_) {}
        }
    } catch (_) {}
    return null;
}

function getInstalledVersion() {
    if (_cachedVersion && (Date.now() - _lastCheck < 60000)) {
        return _cachedVersion;
    }

    const procVer = readVersionFromProc();
    if (procVer) {
        _cachedVersion = procVer;
        _lastCheck = Date.now();
        return _cachedVersion;
    }

    try {
        const cands = [
            path.join(__dirname, '..', '..', 'package.json'),
            path.join(__dirname, '..', 'package.json'),
            '/opt/Antigravity-x64/resources/app/package.json',
            '/opt/antigravity2/resources/app/package.json',
            '/opt/antigravity/resources/app/package.json',
        ];
        for (const p of cands) {
            if (fs.existsSync(p)) {
                const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
                if (pkg.version) {
                    _cachedVersion = pkg.version;
                    _lastCheck = Date.now();
                    return _cachedVersion;
                }
            }
        }
    } catch (_) {}

    try {
        for (const asarPath of ['/opt/Antigravity-x64/resources/app.asar', '/opt/antigravity2/resources/app.asar']) {
            if (!fs.existsSync(asarPath)) continue;
            const fd = fs.openSync(asarPath, 'r');
            const buf = Buffer.alloc(16);
            fs.readSync(fd, buf, 0, 16, 0);
            const totalHeaderSize = buf.readUInt32LE(4);
            const jsonLen = buf.readUInt32LE(12);
            const jsonBuf = Buffer.alloc(jsonLen);
            fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
            const header = JSON.parse(jsonBuf.toString('utf8'));
            const pkgEntry = header.files && header.files['package.json'];
            if (pkgEntry) {
                const offset = parseInt(pkgEntry.offset, 10);
                const size = parseInt(pkgEntry.size, 10);
                const payloadStart = 8 + totalHeaderSize;
                const pkgBuf = Buffer.alloc(size);
                fs.readSync(fd, pkgBuf, 0, size, payloadStart + offset);
                fs.closeSync(fd);
                const pkg = JSON.parse(pkgBuf.toString('utf8'));
                if (pkg.version) {
                    _cachedVersion = pkg.version;
                    _lastCheck = Date.now();
                    return _cachedVersion;
                }
            } else {
                fs.closeSync(fd);
            }
        }
    } catch (_) {}

    _cachedVersion = '2.39.0';
    _lastCheck = Date.now();
    return _cachedVersion;
}

function getInstalledChangelist() {
    if (_cachedChangelist) return _cachedChangelist;
    const isTest = process.env.ANTIGRAVITY_TEST === '1' || Boolean(process.env.NODE_TEST_CONTEXT);
    if (!isTest) {
        const cands = [
            '/opt/Antigravity-x64/resources/bin/language_server',
            '/opt/antigravity-ide/resources/app/extensions/antigravity/bin/language_server_linux_x64.bin',
            '/opt/antigravity-ide/resources/app/extensions/antigravity/bin/language_server_linux_x64',
            '/opt/antigravity2/resources/bin/language_server',
        ];
        for (const bin of cands) {
            try {
                if (!fs.existsSync(bin)) continue;
                const res = spawnSync(bin, ['--stamp'], { timeout: 1500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
                const out = `${res?.stdout || ''}\n${res?.stderr || ''}`;
                const m = out.match(/Built at CL:\s*(\d{6,})|changelist\s+(\d{6,})/i);
                if (m && (m[1] || m[2])) {
                    _cachedChangelist = m[1] || m[2];
                    return _cachedChangelist;
                }
            } catch (_) {}
        }
    }
    _cachedChangelist = '1038497264';
    return _cachedChangelist;
}

function isGenuineAntigravityUserAgent(ua) {
    if (!ua || typeof ua !== 'string') return false;
    return /^antigravity\/[^\s]+\s*\([^)]*\baidev_client\b[^)]*\bcl=\d+/i.test(ua.trim());
}

function getAuthenticUserAgent() {
    if (_cachedUserAgent && (Date.now() - _lastCheck < 60000)) {
        return _cachedUserAgent;
    }

    const osMap = { win32: 'windows', darwin: 'darwin', linux: 'linux' };
    const osType = osMap[process.platform] || process.platform;
    const archMap = { x64: 'amd64', arm64: 'arm64', ia32: '386', arm: 'arm' };
    const arch = archMap[process.arch] || process.arch;
    const ver = getInstalledVersion();
    const subclient = _cachedSubclient || 'hub';
    const cl = getInstalledChangelist();

    _cachedUserAgent = `antigravity/${subclient}/${ver} (aidev_client; os_type=${osType}; arch=${arch}; cl=${cl})`;
    return _cachedUserAgent;
}

module.exports = {
    getInstalledVersion,
    getInstalledChangelist,
    isGenuineAntigravityUserAgent,
    getAuthenticUserAgent,
};

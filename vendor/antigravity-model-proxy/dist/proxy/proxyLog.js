"use strict";
/**
 * Shared proxy debug logging and safe error diagnostics helpers.
 */
const path = require("path");
let electron_1;
try {
    electron_1 = require("electron");
} catch (_) {
    electron_1 = { app: { getPath: () => process.env.REAL_HOME || require("os").homedir(), getAppPath: () => process.cwd() } };
}
const electron_log_1 = require("electron-log");
const DEBUG_PROXY_LOGS = process.env.AGY_PROXY_DEBUG === "1";

function logProxyDebug(...args) {
    if (DEBUG_PROXY_LOGS) electron_log_1.info(...args);
}

let _sharedErrLogger = undefined;
function tryLogProxyError(entry) {
    try {
        if (_sharedErrLogger === undefined) {
            _sharedErrLogger = null;
            for (const rel of ["../../router/error_logger.js", "../../../../bin/lib/patch/router/error_logger.js"]) {
                try {
                    _sharedErrLogger = require(path.join(__dirname, rel));
                    break;
                } catch (_) {}
            }
        }
        if (_sharedErrLogger && typeof _sharedErrLogger.logModelError === "function") {
            _sharedErrLogger.logModelError({ source: "model_proxy", ...entry });
        }
    } catch (_) {}
}

function extractProxyReqModel(reqBody) {
    try {
        if (!reqBody) return "unknown";
        const s = Buffer.isBuffer(reqBody)
            ? reqBody.toString("utf8", 0, Math.min(reqBody.length, 4096))
            : String(reqBody).slice(0, 4096);
        return s.match(/"(?:model|modelName|model_name)":\s*"([^"]+)"/)?.[1] || "unknown";
    } catch (_) {
        return "unknown";
    }
}

module.exports = {
    electron_1,
    log: electron_log_1,
    logProxyDebug,
    tryLogProxyError,
    extractProxyReqModel,
};

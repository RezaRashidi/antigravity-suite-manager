"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/electron/sidecar_supervisor.ts
var sidecar_supervisor_exports = {};
__export(sidecar_supervisor_exports, {
  generateSessionToken: () => generateSessionToken,
  resolveTurboBinary: () => resolveTurboBinary,
  startGoDaemonSupervisor: () => startGoDaemonSupervisor
});
module.exports = __toCommonJS(sidecar_supervisor_exports);
var crypto = __toESM(require("node:crypto"));
var fs = __toESM(require("node:fs"));
var http = __toESM(require("node:http"));
var os = __toESM(require("node:os"));
var path = __toESM(require("node:path"));
var import_node_child_process = require("node:child_process");
function generateSessionToken() {
  return crypto.randomBytes(32).toString("hex");
}
function resolveTurboBinary(explicit) {
  if (explicit && fs.existsSync(explicit)) return explicit;
  const rh = process.env["REAL_HOME"] || os.homedir();
  const ext = process.platform === "win32" ? ".exe" : "";
  const cands = [
    process.env["ANTIGRAVITY_TURBO_BIN"],
    path.join(rh, ".config", "antigravity", "bin", `antigravity-turbo${ext}`),
    path.join(rh, ".local", "bin", `antigravity-turbo${ext}`)
  ].filter((x) => Boolean(x));
  for (const c of cands) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
    }
  }
  return "";
}
function probeHealth(port, token) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/health",
        method: "GET",
        timeout: 1200,
        headers: { "X-Agy-Session-Token": token }
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}
async function startGoDaemonSupervisor(opts = {}) {
  const bin = resolveTurboBinary(opts.binaryPath);
  if (!bin) return null;
  const port = opts.port ?? 41999;
  const maxRestarts = opts.maxRestarts ?? 5;
  const token = generateSessionToken();
  let child = null;
  let stopped = false;
  let restarts = 0;
  const launch = () => {
    if (stopped) return;
    const env = {
      ...process.env,
      ...opts.env ?? {},
      AGY_SESSION_TOKEN: token,
      ANTIGRAVITY_ROUTER_PORT: String(port)
    };
    child = (0, import_node_child_process.spawn)(bin, ["daemon", "--port", String(port)], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true
    });
    child.on("exit", () => {
      child = null;
      if (stopped || restarts >= maxRestarts) return;
      const backoffMs = Math.min(8e3, 300 * Math.pow(2, restarts));
      restarts++;
      setTimeout(launch, backoffMs);
    });
  };
  launch();
  const deadline = Date.now() + 3e3;
  while (Date.now() < deadline && !stopped) {
    if (await probeHealth(port, token)) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  return {
    port,
    sessionToken: token,
    pid: () => child?.pid,
    health: () => probeHealth(port, token),
    stop: async () => {
      stopped = true;
      if (child && !child.killed) {
        child.kill("SIGTERM");
      }
    }
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  generateSessionToken,
  resolveTurboBinary,
  startGoDaemonSupervisor
});

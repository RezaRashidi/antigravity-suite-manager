"use strict";
(() => {
  // src/core/disposable.ts
  var DisposableScope = class {
    cleanups = [];
    disposed = false;
    get size() {
      return this.cleanups.length;
    }
    get isDisposed() {
      return this.disposed;
    }
    add(fn) {
      if (this.disposed) {
        try {
          fn();
        } catch {
        }
        return () => {
        };
      }
      let active = true;
      const wrapped = () => {
        if (!active) return;
        active = false;
        try {
          fn();
        } catch {
        }
      };
      this.cleanups.push(wrapped);
      return wrapped;
    }
    on(target, type, handler, options) {
      if (!target || typeof target.addEventListener !== "function") return () => {
      };
      target.addEventListener(type, handler, options);
      return this.add(() => {
        try {
          target.removeEventListener(type, handler, options);
        } catch {
        }
      });
    }
    interval(fn, ms) {
      const id = setInterval(fn, ms);
      return this.add(() => clearInterval(id));
    }
    timeout(fn, ms) {
      const id = setTimeout(fn, ms);
      return this.add(() => clearTimeout(id));
    }
    observe(target, options, cb) {
      if (!target || typeof MutationObserver === "undefined") return null;
      const obs = new MutationObserver(cb);
      obs.observe(target, options);
      this.add(() => obs.disconnect());
      return obs;
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      const list = this.cleanups.splice(0, this.cleanups.length);
      for (let i = list.length - 1; i >= 0; i--) {
        const fn = list[i];
        if (fn) fn();
      }
    }
  };

  // src/core/dom.ts
  function textNode(doc, value) {
    return doc.createTextNode(String(value));
  }
  function clearNode(node) {
    if (!node) return;
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }
  function replaceChildrenText(node, text) {
    if (!node) return;
    clearNode(node);
    const doc = node.ownerDocument;
    if (doc && text !== "") {
      node.appendChild(doc.createTextNode(text));
    }
  }
  function el(doc, tag, props, children) {
    const node = doc.createElement(tag);
    if (props) {
      if (props.className !== void 0) node.className = props.className;
      if (props.id !== void 0) node.id = props.id;
      if (props.title !== void 0) node.title = props.title;
      if (props.style !== void 0) node.setAttribute("style", props.style);
      if (props.attrs) {
        for (const [k, v] of Object.entries(props.attrs)) {
          if (v === null || v === void 0 || v === false) continue;
          node.setAttribute(k, v === true ? "" : String(v));
        }
      }
      if (props.dataset && "dataset" in node) {
        for (const [dk, dv] of Object.entries(props.dataset)) {
          if (dv !== void 0) node.dataset[dk] = dv;
        }
      }
      if ("type" in node && props.type !== void 0) node.type = props.type;
      if ("value" in node && props.value !== void 0) node.value = props.value;
      if ("placeholder" in node && props.placeholder !== void 0) node.placeholder = props.placeholder;
      if ("disabled" in node && props.disabled !== void 0) node.disabled = props.disabled;
      if ("checked" in node && props.checked !== void 0) node.checked = props.checked;
      if (props.href !== void 0) {
        const safe = sanitizeHref(props.href);
        node.setAttribute("href", safe);
        if ("href" in node) node.href = safe;
      }
      if (props.text !== void 0) node.appendChild(doc.createTextNode(props.text));
    }
    if (children) {
      for (const ch of children) {
        if (ch === null || ch === void 0 || ch === false) continue;
        if (typeof ch === "string" || typeof ch === "number") {
          node.appendChild(doc.createTextNode(String(ch)));
        } else {
          node.appendChild(ch);
        }
      }
    }
    return node;
  }
  function sanitizeHref(raw) {
    const trimmed = raw.trim();
    if (/^(https?:|mailto:|#)/i.test(trimmed)) return trimmed;
    return "#";
  }

  // src/core/api.ts
  async function fetchJson(url, opts = {}) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timeoutMs = opts.timeoutMs ?? 8e3;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const headers = {
        Accept: "application/json",
        ...opts.headers ?? {}
      };
      if (opts.body !== void 0) {
        headers["Content-Type"] = "application/json";
      }
      const tok = opts.sessionToken ?? getGlobalSessionToken();
      if (tok) {
        headers["X-Agy-Session-Token"] = tok;
      }
      const init = {
        method: opts.method ?? (opts.body !== void 0 ? "POST" : "GET"),
        headers
      };
      if (ctrl) init.signal = ctrl.signal;
      if (opts.body !== void 0) init.body = JSON.stringify(opts.body);
      const res = await fetch(url, init);
      const text = await res.text();
      let parsed = null;
      if (text.trim()) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      if (!res.ok) {
        const errMsg = extractErr(parsed) || `HTTP ${res.status}`;
        return { ok: false, status: res.status, data: parsed, error: errMsg };
      }
      return { ok: true, status: res.status, data: parsed };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, status: 0, data: null, error: msg };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  function extractErr(data) {
    if (!data || typeof data !== "object") return "";
    const rec = data;
    if (typeof rec["error"] === "string") return rec["error"];
    if (rec["error"] && typeof rec["error"] === "object") {
      const nested = rec["error"];
      if (typeof nested["message"] === "string") return nested["message"];
    }
    return "";
  }
  function isLocalDaemonUrl(url) {
    const raw = String(url || "").trim();
    if (!raw) return false;
    if (raw.startsWith("/api/") || raw.startsWith("/_auth/")) return true;
    const g = globalThis;
    const routerHost = typeof g["__AGY_ROUTER_HOST__"] === "string" ? g["__AGY_ROUTER_HOST__"].trim().replace(/\/+$/, "") : "";
    if (routerHost && (raw === routerHost || raw.startsWith(routerHost + "/"))) return true;
    try {
      const parsed = new URL(raw, "http://127.0.0.1");
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      const h = parsed.hostname.toLowerCase();
      return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
    } catch {
      return false;
    }
  }
  async function agyAuthFetch(url, init = {}) {
    const headers = new Headers(init.headers ?? void 0);
    const tok = getGlobalSessionToken();
    if (tok && isLocalDaemonUrl(url) && !headers.has("X-Agy-Session-Token")) {
      headers.set("X-Agy-Session-Token", tok);
    }
    return fetch(url, { ...init, headers });
  }
  function getGlobalSessionToken() {
    const g = globalThis;
    for (const key of ["__ANTIGRAVITY_SESSION_TOKEN", "__ANTIGRAVITY_SESSION_TOKEN__", "__AGY_SESSION_TOKEN__"]) {
      const tok = g[key];
      if (typeof tok === "string" && tok.trim()) {
        return tok.trim();
      }
    }
    return "";
  }

  // src/index.ts
  var AntigravityRuntimeTS = {
    version: "4.0.0",
    DisposableScope,
    el,
    textNode,
    clearNode,
    replaceChildrenText,
    sanitizeHref,
    fetchJson,
    agyAuthFetch
  };
  if (typeof globalThis !== "undefined") {
    const g = globalThis;
    g["__AntigravityRuntimeTS"] = AntigravityRuntimeTS;
    g["__agyAuthFetch"] = agyAuthFetch;
  }
})();

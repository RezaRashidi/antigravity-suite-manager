export interface ApiRequestOptions {
    method?: string;
    body?: unknown;
    sessionToken?: string;
    timeoutMs?: number;
    headers?: Record<string, string>;
}

export interface ApiResult<T = unknown> {
    ok: boolean;
    status: number;
    data: T | null;
    error?: string;
}

export async function fetchJson<T = unknown>(url: string, opts: ApiRequestOptions = {}): Promise<ApiResult<T>> {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutMs = opts.timeoutMs ?? 8000;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
        const headers: Record<string, string> = {
            Accept: 'application/json',
            ...(opts.headers ?? {}),
        };
        if (opts.body !== undefined) {
            headers['Content-Type'] = 'application/json';
        }
        const tok = opts.sessionToken ?? getGlobalSessionToken();
        if (tok) {
            headers['X-Agy-Session-Token'] = tok;
        }
        const init: RequestInit = {
            method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
            headers,
        };
        if (ctrl) init.signal = ctrl.signal;
        if (opts.body !== undefined) init.body = JSON.stringify(opts.body);

        const res = await fetch(url, init);
        const text = await res.text();
        let parsed: T | null = null;
        if (text.trim()) {
            try { parsed = JSON.parse(text) as T; } catch { parsed = null; }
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

function extractErr(data: unknown): string {
    if (!data || typeof data !== 'object') return '';
    const rec = data as Record<string, unknown>;
    if (typeof rec['error'] === 'string') return rec['error'];
    if (rec['error'] && typeof rec['error'] === 'object') {
        const nested = rec['error'] as Record<string, unknown>;
        if (typeof nested['message'] === 'string') return nested['message'];
    }
    return '';
}

function getGlobalSessionToken(): string {
    const g = globalThis as Record<string, unknown>;
    const tok = g['__ANTIGRAVITY_SESSION_TOKEN'];
    return typeof tok === 'string' ? tok.trim() : '';
}

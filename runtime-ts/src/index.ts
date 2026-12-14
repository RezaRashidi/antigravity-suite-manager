import { DisposableScope } from './core/disposable.js';
import { el, textNode, clearNode, replaceChildrenText, sanitizeHref } from './core/dom.js';
import { fetchJson, agyAuthFetch } from './core/api.js';

export const AntigravityRuntimeTS = {
    version: '4.0.0',
    DisposableScope,
    el,
    textNode,
    clearNode,
    replaceChildrenText,
    sanitizeHref,
    fetchJson,
    agyAuthFetch,
};

declare global {
    interface Window {
        __AntigravityRuntimeTS?: typeof AntigravityRuntimeTS;
    }
}

if (typeof globalThis !== 'undefined') {
    const g = globalThis as Record<string, unknown>;
    g['__AntigravityRuntimeTS'] = AntigravityRuntimeTS;
    g['__agyAuthFetch'] = agyAuthFetch;
}

export { DisposableScope, el, textNode, clearNode, replaceChildrenText, sanitizeHref, fetchJson, agyAuthFetch };

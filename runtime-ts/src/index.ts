import { DisposableScope } from './core/disposable.js';
import { el, textNode, clearNode, replaceChildrenText, sanitizeHref } from './core/dom.js';
import { fetchJson } from './core/api.js';

export const AntigravityRuntimeTS = {
    version: '4.0.0',
    DisposableScope,
    el,
    textNode,
    clearNode,
    replaceChildrenText,
    sanitizeHref,
    fetchJson,
};

declare global {
    interface Window {
        __AntigravityRuntimeTS?: typeof AntigravityRuntimeTS;
    }
}

if (typeof globalThis !== 'undefined') {
    (globalThis as Record<string, unknown>)['__AntigravityRuntimeTS'] = AntigravityRuntimeTS;
}

export { DisposableScope, el, textNode, clearNode, replaceChildrenText, sanitizeHref, fetchJson };

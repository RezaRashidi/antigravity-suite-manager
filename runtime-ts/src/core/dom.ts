export interface ElementProps {
    className?: string;
    id?: string;
    text?: string;
    type?: string;
    value?: string;
    placeholder?: string;
    disabled?: boolean;
    checked?: boolean;
    title?: string;
    href?: string;
    style?: string;
    attrs?: Record<string, string | number | boolean | null | undefined>;
    dataset?: Record<string, string | undefined>;
}

export type DomChild = Node | string | number | null | undefined | false;

export function textNode(doc: Document, value: string | number): Text {
    return doc.createTextNode(String(value));
}

export function clearNode(node: Element | null | undefined): void {
    if (!node) return;
    while (node.firstChild) {
        node.removeChild(node.firstChild);
    }
}

export function replaceChildrenText(node: Element | null | undefined, text: string): void {
    if (!node) return;
    clearNode(node);
    const doc = node.ownerDocument;
    if (doc && text !== '') {
        node.appendChild(doc.createTextNode(text));
    }
}

/**
 * Pure-DOM element builder compatible with strict Trusted Types CSP (never assigns HTML strings).
 */
export function el<K extends keyof HTMLElementTagNameMap>(
    doc: Document,
    tag: K,
    props?: ElementProps | null,
    children?: DomChild[]
): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    if (props) {
        if (props.className !== undefined) node.className = props.className;
        if (props.id !== undefined) node.id = props.id;
        if (props.title !== undefined) node.title = props.title;
        if (props.style !== undefined) node.setAttribute('style', props.style);
        if (props.attrs) {
            for (const [k, v] of Object.entries(props.attrs)) {
                if (v === null || v === undefined || v === false) continue;
                node.setAttribute(k, v === true ? '' : String(v));
            }
        }
        if (props.dataset && 'dataset' in node) {
            for (const [dk, dv] of Object.entries(props.dataset)) {
                if (dv !== undefined) node.dataset[dk] = dv;
            }
        }
        if ('type' in node && props.type !== undefined) (node as HTMLInputElement).type = props.type;
        if ('value' in node && props.value !== undefined) (node as HTMLInputElement).value = props.value;
        if ('placeholder' in node && props.placeholder !== undefined) (node as HTMLInputElement).placeholder = props.placeholder;
        if ('disabled' in node && props.disabled !== undefined) (node as HTMLButtonElement).disabled = props.disabled;
        if ('checked' in node && props.checked !== undefined) (node as HTMLInputElement).checked = props.checked;
        if (props.href !== undefined) {
            const safe = sanitizeHref(props.href);
            node.setAttribute('href', safe);
            if ('href' in node) (node as HTMLAnchorElement).href = safe;
        }
        if (props.text !== undefined) node.appendChild(doc.createTextNode(props.text));
    }
    if (children) {
        for (const ch of children) {
            if (ch === null || ch === undefined || ch === false) continue;
            if (typeof ch === 'string' || typeof ch === 'number') {
                node.appendChild(doc.createTextNode(String(ch)));
            } else {
                node.appendChild(ch);
            }
        }
    }
    return node;
}

export function sanitizeHref(raw: string): string {
    const trimmed = raw.trim();
    if (/^(https?:|mailto:|#)/i.test(trimmed)) return trimmed;
    return '#';
}

export type DisposeFn = () => void;

export interface ListenerTarget {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void;
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): void;
}

/**
 * Tracks DOM listeners, timers, observers, and child cleanup hooks so views/modals
 * release 100% of resources on close or re-render without listener leaks.
 */
export class DisposableScope {
    private cleanups: DisposeFn[] = [];
    private disposed = false;

    get size(): number {
        return this.cleanups.length;
    }

    get isDisposed(): boolean {
        return this.disposed;
    }

    add(fn: DisposeFn): DisposeFn {
        if (this.disposed) {
            try { fn(); } catch { /* ignore cleanup failure after disposal */ }
            return () => {};
        }
        let active = true;
        const wrapped: DisposeFn = () => {
            if (!active) return;
            active = false;
            try { fn(); } catch { /* ignore cleanup error */ }
        };
        this.cleanups.push(wrapped);
        return wrapped;
    }

    on(
        target: ListenerTarget | null | undefined,
        type: string,
        handler: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions
    ): DisposeFn {
        if (!target || typeof target.addEventListener !== 'function') return () => {};
        target.addEventListener(type, handler, options);
        return this.add(() => {
            try { target.removeEventListener(type, handler, options); } catch { /* ignore */ }
        });
    }

    interval(fn: () => void, ms: number): DisposeFn {
        const id = setInterval(fn, ms);
        return this.add(() => clearInterval(id));
    }

    timeout(fn: () => void, ms: number): DisposeFn {
        const id = setTimeout(fn, ms);
        return this.add(() => clearTimeout(id));
    }

    observe(target: Node | null | undefined, options: MutationObserverInit, cb: MutationCallback): MutationObserver | null {
        if (!target || typeof MutationObserver === 'undefined') return null;
        const obs = new MutationObserver(cb);
        obs.observe(target, options);
        this.add(() => obs.disconnect());
        return obs;
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        const list = this.cleanups.splice(0, this.cleanups.length);
        for (let i = list.length - 1; i >= 0; i--) {
            const fn = list[i];
            if (fn) fn();
        }
    }
}

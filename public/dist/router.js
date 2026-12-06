export class HashRouter {
    routes = [];
    register(pattern, handler) {
        this.routes.push({
            pattern,
            segments: pattern.split('/').filter(Boolean),
            handler,
        });
    }
    navigate(path) {
        const clean = path.startsWith('#') ? path : `#${path}`;
        if (window.location.hash === clean) {
            void this.resolve();
        }
        else {
            window.location.hash = clean;
        }
    }
    currentPath() {
        const hash = window.location.hash.replace(/^#/, '');
        return hash || '/dashboard';
    }
    async resolve() {
        const raw = this.currentPath();
        const pathname = raw.split('?')[0] ?? '/dashboard';
        const incoming = pathname.split('/').filter(Boolean);
        for (const entry of this.routes) {
            if (entry.segments.length !== incoming.length)
                continue;
            const params = {};
            let ok = true;
            for (let i = 0; i < entry.segments.length; i++) {
                const seg = entry.segments[i] ?? '';
                const val = incoming[i] ?? '';
                if (seg.startsWith(':')) {
                    params[seg.slice(1)] = decodeURIComponent(val);
                }
                else if (seg !== val) {
                    ok = false;
                    break;
                }
            }
            if (ok) {
                await entry.handler(params);
                return;
            }
        }
        const fallback = this.routes[0];
        if (fallback) {
            await fallback.handler({});
        }
    }
    start() {
        window.addEventListener('hashchange', () => {
            void this.resolve();
        });
    }
}

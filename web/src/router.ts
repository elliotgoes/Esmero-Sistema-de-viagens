export interface RouteMatch {
  path: string;
  params: Record<string, string>;
}

export type RouteHandler = (params: Record<string, string>) => Promise<void> | void;

interface RouteEntry {
  pattern: string;
  segments: string[];
  handler: RouteHandler;
}

export class HashRouter {
  private readonly routes: RouteEntry[] = [];

  register(pattern: string, handler: RouteHandler): void {
    this.routes.push({
      pattern,
      segments: pattern.split('/').filter(Boolean),
      handler,
    });
  }

  navigate(path: string): void {
    const clean = path.startsWith('#') ? path : `#${path}`;
    if (window.location.hash === clean) {
      void this.resolve();
    } else {
      window.location.hash = clean;
    }
  }

  currentPath(): string {
    const hash = window.location.hash.replace(/^#/, '');
    return hash || '/dashboard';
  }

  async resolve(): Promise<void> {
    const raw = this.currentPath();
    const pathname = raw.split('?')[0] ?? '/dashboard';
    const incoming = pathname.split('/').filter(Boolean);

    for (const entry of this.routes) {
      if (entry.segments.length !== incoming.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < entry.segments.length; i++) {
        const seg = entry.segments[i] ?? '';
        const val = incoming[i] ?? '';
        if (seg.startsWith(':')) {
          params[seg.slice(1)] = decodeURIComponent(val);
        } else if (seg !== val) {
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

  start(): void {
    window.addEventListener('hashchange', () => {
      void this.resolve();
    });
  }
}

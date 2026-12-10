// ============================================================
// AI Relay CLI — Lightweight Next.js Server Shim
// ============================================================
// Used exclusively when bundling the standalone CLI server with esbuild so
// all src/app/api/admin/* route handlers execute natively on Node 18+ without
// pulling the Next.js runtime into the zero-dependency npm package.

class RequestCookies {
  private map = new Map<string, string>();

  constructor(cookieHeader: string | null) {
    if (!cookieHeader) return;
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      if (key) {
        try {
          this.map.set(key, decodeURIComponent(val));
        } catch {
          this.map.set(key, val);
        }
      }
    }
  }

  get(name: string): { name: string; value: string } | undefined {
    const value = this.map.get(name);
    return value !== undefined ? { name, value } : undefined;
  }

  has(name: string): boolean {
    return this.map.has(name);
  }

  getAll(): Array<{ name: string; value: string }> {
    return Array.from(this.map.entries()).map(([name, value]) => ({ name, value }));
  }
}

export class NextRequest extends Request {
  readonly nextUrl: URL;
  readonly cookies: RequestCookies;

  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input, init);
    this.nextUrl = new URL(this.url);
    this.cookies = new RequestCookies(this.headers.get('cookie'));
  }
}

export class NextResponse extends Response {
  static json(body: unknown, init?: ResponseInit): NextResponse {
    const headers = new Headers(init?.headers);
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/json; charset=utf-8');
    }
    return new NextResponse(JSON.stringify(body), {
      ...init,
      headers,
    });
  }

  static redirect(url: string | URL, status = 307): NextResponse {
    const location = typeof url === 'string' ? url : url.toString();
    return new NextResponse(null, {
      status,
      headers: { Location: location },
    });
  }

  static next(init?: ResponseInit): NextResponse {
    return new NextResponse(null, init);
  }
}

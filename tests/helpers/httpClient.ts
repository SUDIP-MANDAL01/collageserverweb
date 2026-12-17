export class CookieJar {
  private cookies = new Map<string, string>();
  public csrfToken = '';

  capture(res: Response): void {
    const setCookies = res.headers.getSetCookie?.() ?? [];
    for (const line of setCookies) {
      const pair = line.split(';')[0];
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq > 0) {
        this.cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
      }
    }
  }

  header(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
}

export async function apiFetch<T = Record<string, unknown>>(
  baseUrl: string,
  jar: CookieJar,
  pathname: string,
  init: RequestInit = {},
): Promise<{ status: number; data: T }> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const cookieHeader = jar.header();
  if (cookieHeader) headers.set('Cookie', cookieHeader);
  if (jar.csrfToken && init.method && init.method.toUpperCase() !== 'GET') {
    headers.set('X-CSRF-Token', jar.csrfToken);
  }
  headers.set('Origin', baseUrl);

  const res = await fetch(`${baseUrl}${pathname}`, { ...init, headers });
  jar.capture(res);
  const data = (await res.json().catch(() => ({}))) as T & { csrfToken?: string };
  if (typeof data.csrfToken === 'string') {
    jar.csrfToken = data.csrfToken;
  }
  return { status: res.status, data };
}

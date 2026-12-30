import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Hono, Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
export interface SecurityOptions {
    token: string;
    /** Bearer token for searching only: MCP and the search API, no dashboard, settings or proxies. */
    clientToken?: string;
    origin: string;
    additionalOrigins?: string[];
    dashboardEnabled?: boolean;
}
const COOKIE = 'sr_session';
const SESSION_MS = 12 * 60 * 60 * 1000; // without "remember me": browser-session cookie, 12h hard cap
const REMEMBER_MS = 30 * 24 * 60 * 60 * 1000; // "remember me": 30 days, renewed while in use
const publicFiles = new Set(['/app.js', '/i18n.js', '/style.css', '/research-data.json']);
const clientPaths = new Set(['/mcp', '/api/v1/search', '/api/v1/fetch', '/api/v1/serp', '/api/v1/maps', '/api/v1/ai', '/api/v1/email/verify', '/api/v1/browse']);
function equal(a: string, b: string): boolean {
    const left = Buffer.from(a), right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
}
export function mountSecurity(app: Hono, options: SecurityOptions) {
    const origins = [...new Set([options.origin, ...(options.additionalOrigins ?? [])].map(o => new URL(o).origin))];
    const allowedHosts = origins.map(o => new URL(o).host);
    const tickets = new Map<string, number>();
    // Stateless signed sessions: survive restarts; rotating the server token invalidates every session.
    const sessionKey = createHmac('sha256', 'search2api-session-v1').update(options.token || randomBytes(32)).digest();
    const sign = (payload: string) => createHmac('sha256', sessionKey).update(payload).digest('base64url');
    const readSession = (value: string | undefined): { exp: number; remember: boolean } | null => {
        const parts = (value ?? '').split('.');
        if (parts.length !== 4) return null;
        const [exp, remember, nonce, mac] = parts;
        if (!equal(mac, sign(`${exp}.${remember}.${nonce}`))) return null;
        const expiry = Number(exp);
        return Number.isFinite(expiry) && expiry > Date.now() ? { exp: expiry, remember: remember === '1' } : null;
    };
    const issue = (c: Context, remember: boolean) => {
        const exp = Date.now() + (remember ? REMEMBER_MS : SESSION_MS);
        const payload = `${exp}.${remember ? 1 : 0}.${randomBytes(12).toString('base64url')}`;
        setCookie(c, COOKIE, `${payload}.${sign(payload)}`, { httpOnly: true, sameSite: 'Strict', secure: new URL(options.origin).protocol === 'https:', path: '/', ...(remember ? { maxAge: REMEMBER_MS / 1000 } : {}) });
    };
    const bearerOf = (authorization: string | null | undefined) => authorization?.match(/^Bearer\s+(.+)$/i)?.[1] ?? '';
    const isClientToken = (bearer: string) => !!options.clientToken && !equal(bearer, options.token) && equal(bearer, options.clientToken);
    const failures: number[] = [];
    const prune = (map: Map<string, number>) => { for (const [key, expiry] of map)
        if (expiry <= Date.now())
            map.delete(key); };
    const session = (c: Context, remember = false) => {
        issue(c, remember);
        return c.redirect('/', 303);
    };
    app.use('*', async (c, next) => {
        c.header('Referrer-Policy', 'same-origin'); // no-referrer makes Chrome send Origin: null on form POST
        c.header('X-Content-Type-Options', 'nosniff');
        c.header('X-Frame-Options', 'DENY');
        c.header('Cache-Control', 'no-store');
        const url = new URL(c.req.url);
        const host = c.req.header('host') ?? url.host;
        if (!allowedHosts.includes(host) || !allowedHosts.includes(url.host))
            return c.text('Host 不被允许', 403);
        const origin = c.req.header('origin');
        if (origin && !origins.includes(origin))
            return c.text('Origin 不被允许', 403);
        if (c.req.header('sec-fetch-site') === 'cross-site')
            return c.text('禁止跨站请求', 403);
        await next();
    });
    app.use('*', bodyLimit({ maxSize: 64 * 1024, onError: c => c.json({ error: '请求过大（最大 64 KiB）' }, 413) }));
    app.use('*', async (c, next) => {
        const pathname = c.req.path;
        if (options.dashboardEnabled === false && pathname !== '/healthz' && !clientPaths.has(pathname) && !pathname.startsWith('/api/v1/proxy/'))
            return c.notFound();
        if (pathname === '/login' || pathname === '/healthz' || pathname.startsWith('/engine-logos/') || publicFiles.has(pathname))
            return next();
        let bearerOk = !options.token;
        if (options.token) {
            const bearer = bearerOf(c.req.header('authorization'));
            bearerOk = equal(bearer, options.token);
            // MCP remains bearer-only; browser sessions authorize dashboard APIs.
            const sess = pathname !== '/mcp' ? readSession(getCookie(c, COOKIE)) : null;
            const validSession = !!sess;
            // sliding renewal for "remember me": refresh once less than half of the 30 days is left
            if (sess?.remember && sess.exp - Date.now() < REMEMBER_MS / 2)
                issue(c, true);
            const clientOk = clientPaths.has(pathname) && isClientToken(bearer);
            if (!bearerOk && !clientOk && !validSession) {
                if (pathname === '/')
                    return c.redirect('/login', 303);
                return c.json({ error: '需要登录', login: '/login' }, 401);
            }
        }
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method) && (pathname.startsWith('/api/') || pathname === '/mcp')) {
            const type = c.req.header('content-type')?.split(';')[0].trim().toLowerCase();
            // A bare `POST /api/v1/proxy/lease` (no body, no media type) means "defaults"; allowed only with the
            // bearer token (never on a cookie session), so it cannot be triggered cross-site.
            const len = c.req.header('content-length');
            const bareLease = c.req.method === 'POST' && pathname === '/api/v1/proxy/lease' && !type && (!len || len === '0') && bearerOk;
            // DELETE without a body does not need a media type.
            if (c.req.method !== 'DELETE' && !bareLease && type !== 'application/json')
                return c.json({ error: '需要 application/json' }, 415);
        }
        await next();
    });
    app.get('/login', c => {
        if (!options.token)
            return c.redirect('/', 303);
        const ticket = c.req.query('ticket');
        if (ticket) {
            prune(tickets);
            if (!tickets.delete(ticket))
                return c.text('登录链接已过期或已被使用', 401);
            return session(c);
        }
        return c.html('<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>search2api 登录</title><body style="font-family:system-ui,sans-serif;background:#0a0c12;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0"><main style="background:#131722;padding:28px 32px;border-radius:14px;border:1px solid #262c3d;max-width:380px;width:90%"><h1 style="margin:0 0 8px;font-size:20px">search<span style="color:#10b981">2</span>api</h1><p style="margin:0 0 16px;color:#9ca3af;font-size:14px">请输入已配置的 Server Token 登录管理后台。</p><form method="post" action="/login" style="display:flex;flex-wrap:wrap;gap:8px"><input type="password" name="token" placeholder="Server Token" required autocomplete="current-password" maxlength="4096" style="flex:1;padding:10px 12px;border-radius:8px;border:1px solid #2d3548;background:#0a0c12;color:#fff"><button style="padding:10px 16px;border-radius:8px;border:0;background:#6366f1;color:#fff;cursor:pointer">登录</button><label style="flex-basis:100%;display:flex;align-items:center;gap:6px;color:#9ca3af;font-size:13px;cursor:pointer"><input type="checkbox" name="remember" value="1" checked> 30 天内保持登录</label></form></main></body></html>');
    });
    app.get('/logout', c => {
        deleteCookie(c, COOKIE, { path: '/' });
        return c.redirect('/login', 303);
    });
    app.post('/login', async (c) => {
        if (!options.token)
            return c.redirect('/', 303);
        if (!c.req.header('origin') || !origins.includes(c.req.header('origin')!))
            return c.text('缺少 Origin', 403);
        if (c.req.header('content-type')?.split(';')[0].trim() !== 'application/x-www-form-urlencoded')
            return c.text('需要表单提交', 415);
        while (failures.length && failures[0] < Date.now() - 60000)
            failures.shift();
        if (failures.length >= 10)
            return c.text('登录尝试过多，请一分钟后再试', 429);
        const body = await c.req.parseBody();
        if (typeof body.token !== 'string' || !equal(body.token, options.token)) {
            failures.push(Date.now());
            return c.text('Token 错误', 401);
        }
        return session(c, body.remember === '1');
    });
    return {
        allowedHosts, allowedOrigins: origins,
        isClient: (request: Request) => isClientToken(bearerOf(request.headers.get('authorization'))),
        browserUrl: () => {
            if (!options.token)
                return options.origin + '/';
            prune(tickets);
            if (tickets.size >= 20)
                tickets.delete(tickets.keys().next().value!);
            const ticket = randomBytes(32).toString('base64url');
            tickets.set(ticket, Date.now() + 60000);
            return options.origin + '/login?ticket=' + ticket;
        },
    };
}

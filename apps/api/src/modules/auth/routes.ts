import { Hono, type Context, type MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Deps, Env } from "../../context.ts";
import { fail, obj, str } from "../../../../../packages/contracts/src/index.ts";
import { dummyVerify, hashToken, newToken, verifyPassword } from "./tokens.ts";
import { effective } from "../settings/service.ts";

export const SESSION_COOKIE = "inout_session";
const FAIL_WINDOW_MIN = 15;
const MAX_FAILS_PER_CLIENT = 5;
// Past this many failures from everyone, logins slow down instead of locking the owner out.
const SLOW_FAILS_GLOBAL = 30;
const SLOW_DELAY_MS = 1000;

function secure(deps: Deps) {
  return deps.config.publicOrigin.startsWith("https://");
}

function cookieName(deps: Deps) {
  // __Host- prefix pins the cookie to this exact origin when served over HTTPS.
  return secure(deps) ? `__Host-${SESSION_COOKIE}` : SESSION_COOKIE;
}

export function clientKey(c: Context<Env>): string {
  const deps = c.get("deps");
  if (deps.config.trustProxy) {
    const xff = c.req.header("x-forwarded-for");
    if (xff) return clientKeyFromForwarded(xff);
  }
  const info = (c.env as any)?.requestIP?.(c.req.raw);
  return info?.address ?? "local";
}

/** The trusted proxy appends the peer address last; earlier entries are client-controlled. */
export function clientKeyFromForwarded(xff: string): string {
  return xff.split(",").at(-1)!.trim();
}

/** Cookie-authenticated owner session. Mutations also require a same-origin Origin header. */
export const requireSession: MiddlewareHandler<Env> = async (c, next) => {
  const deps = c.get("deps");
  const token = getCookie(c, cookieName(deps));
  if (!token) throw fail("unauthorized", "Login required", 401);
  const rows = await deps.db`
    update sessions set last_seen_at = now()
    where token_hash = ${hashToken(token)} and revoked_at is null and expires_at > now()
    returning id`;
  if (!rows.length) throw fail("unauthorized", "Session expired", 401);
  if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) checkOrigin(c);
  c.set("session", { id: rows[0].id });
  await next();
};

export function checkOrigin(c: Context<Env>) {
  const deps = c.get("deps");
  const origin = c.req.header("origin");
  const allowed = [deps.config.publicOrigin, ...(deps.config.extraOrigins ?? [])];
  if (!origin || !allowed.includes(origin)) throw fail("csrf_failed", "Cross-origin request rejected", 403);
  // Sec-Fetch-Site, when present, must not be cross-site.
  const sfs = c.req.header("sec-fetch-site");
  if (sfs && sfs !== "same-origin" && sfs !== "none") throw fail("csrf_failed", "Cross-site request rejected", 403);
}

export function authRoutes() {
  const r = new Hono<Env>();

  r.post("/login", async (c) => {
    const deps = c.get("deps");
    checkOrigin(c);
    const body = obj(await c.req.json().catch(() => null));
    const username = str(body, "username", { max: 100 })!;
    const password = str(body, "password", { max: 256 })!;
    const key = clientKey(c);
    // Count and record the attempt under a per-client lock, so parallel requests cannot all pass the check.
    const attempt = await deps.db.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${"login:" + key}))`;
      const [counts] = await tx`
        select
          count(*) filter (where client_key = ${key})::int as client_fails,
          count(*)::int as global_fails
        from login_attempts
        where not succeeded and at > now() - make_interval(mins => ${FAIL_WINDOW_MIN})`;
      if (counts.client_fails >= MAX_FAILS_PER_CLIENT) return null;
      const [row] = await tx`insert into login_attempts (client_key, succeeded) values (${key}, false) returning id`;
      return { id: row.id, slow: counts.global_fails >= SLOW_FAILS_GLOBAL };
    });
    if (!attempt) throw fail("rate_limited", "Too many failed logins, try again later", 429);
    if (attempt.slow) await Bun.sleep(SLOW_DELAY_MS);
    const [owner] = await deps.db`select username, password_hash from owner where id = 1`;
    const ok = owner && owner.username === username ? await verifyPassword(password, owner.password_hash) : await dummyVerify(password);
    if (ok) await deps.db`update login_attempts set succeeded = true where id = ${attempt.id}`;
    if (!ok) throw fail("invalid_credentials", "Invalid username or password", 401);

    const token = newToken("ses");
    const { sessionTtlHours: ttl } = await effective(deps);
    await deps.db`
      insert into sessions (token_hash, expires_at, user_agent)
      values (${hashToken(token)}, now() + make_interval(hours => ${ttl}), ${(c.req.header("user-agent") ?? "").slice(0, 200)})`;
    setCookie(c, cookieName(deps), token, {
      httpOnly: true,
      secure: secure(deps),
      sameSite: "Strict",
      path: "/",
      maxAge: ttl * 3600,
    });
    return c.json({ ok: true });
  });

  r.post("/logout", requireSession, async (c) => {
    const deps = c.get("deps");
    await deps.db`update sessions set revoked_at = now() where id = ${c.get("session").id}`;
    deleteCookie(c, cookieName(deps), { path: "/", secure: secure(deps) });
    return c.json({ ok: true });
  });

  r.get("/me", requireSession, async (c) => {
    const [o] = await c.get("deps").db`select username from owner where id = 1`;
    return c.json({ username: o?.username, sessionId: c.get("session").id });
  });

  r.get("/sessions", requireSession, async (c) => {
    const rows = await c.get("deps").db`
      select id, created_at, last_seen_at, expires_at, user_agent from sessions
      where revoked_at is null and expires_at > now() order by last_seen_at desc`;
    return c.json({
      current: c.get("session").id,
      sessions: rows.map((s: any) => ({ id: s.id, createdAt: s.created_at, lastSeenAt: s.last_seen_at, expiresAt: s.expires_at, userAgent: s.user_agent })),
    });
  });

  r.post("/sessions/revoke-others", requireSession, async (c) => {
    const rows = await c.get("deps").db`
      update sessions set revoked_at = now() where revoked_at is null and id <> ${c.get("session").id} returning id`;
    return c.json({ revoked: rows.length });
  });

  return r;
}

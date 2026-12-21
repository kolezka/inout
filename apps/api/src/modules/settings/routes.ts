import { Hono } from "hono";
import type { Env } from "../../context.ts";
import { requireSession } from "../auth/routes.ts";
import { fail, obj } from "../../../../../packages/contracts/src/index.ts";
import { IOS_SHORTCUT_RE } from "../../config.ts";
import { DEFAULT_AI_LIMIT, DEFAULT_AI_TIMEOUT_MS, DEFAULT_INVOICE_TEST_MARKING, DEFAULT_RETENTION_DAYS, effective, keyUnreadable, readStored, resolve, sealSecret, type AiMode } from "./service.ts";

const MODES: AiMode[] = ["server", "custom", "off"];

function bad(field: string, message: string): never {
  throw fail("validation_failed", message, 400, { field });
}

/** undefined = leave as is, null = back to the server default. */
function int(o: Record<string, unknown>, k: string, min: number, max: number): number | null | undefined {
  const v = o[k];
  if (v === undefined || v === null) return v as undefined | null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) bad(k, `${k} must be a whole number from ${min} to ${max}`);
  return v;
}

function baseUrl(v: unknown): string {
  if (typeof v !== "string" || !v.trim() || v.length > 300) bad("baseUrl", "baseUrl is required");
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    bad("baseUrl", "baseUrl must be a URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") bad("baseUrl", "baseUrl must use http or https");
  if (u.username || u.password || u.search || u.hash) bad("baseUrl", "baseUrl must not hold credentials, a query or a fragment");
  return u.toString().replace(/\/+$/, "");
}

function model(v: unknown): string {
  if (typeof v !== "string" || !v.trim() || v.length > 200) bad("model", "model is required");
  return v.trim();
}

const hint = (key: string) => (key.length >= 8 ? `…${key.slice(-4)}` : "…");

export function settingsRoutes() {
  const r = new Hono<Env>();
  r.use("*", requireSession);

  async function view(deps: Env["Variables"]["deps"]) {
    const s = await readStored(deps.db);
    const eff = resolve(deps, s);
    const cfg = deps.config;
    const [{ n }] = await deps.db`select count(*)::int as n from ai_requests where at > date_trunc('month', now()) and outcome <> 'limited'`;
    return {
      ai: {
        mode: eff.aiMode,
        enabled: !!eff.ai,
        // Present whenever the server can serve AI; address and model are known only when they came from AI_* variables.
        server: cfg.ai ? { baseUrl: cfg.aiServer?.baseUrl ?? null, model: cfg.aiServer?.model ?? null } : null,
        custom: { baseUrl: s.aiBaseUrl, model: s.aiModel, hasKey: !!s.aiKeyEnc, keyHint: s.aiKeyHint, keyUnreadable: keyUnreadable(cfg, s) },
        canStoreKey: !!cfg.secretKey,
        monthlyLimit: eff.ai?.monthlyLimit ?? s.aiMonthlyLimit ?? cfg.ai?.monthlyLimit ?? DEFAULT_AI_LIMIT,
        timeoutMs: eff.ai?.timeoutMs ?? s.aiTimeoutMs ?? cfg.ai?.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS,
        usedThisMonth: n,
      },
      app: {
        sessionTtlHours: eff.sessionTtlHours,
        assistantRetentionDays: eff.assistantRetentionDays,
        iosShortcutUrl: eff.iosShortcutUrl,
        invoiceTestMarking: eff.invoiceTestMarking,
        defaults: { sessionTtlHours: cfg.sessionTtlHours, assistantRetentionDays: DEFAULT_RETENTION_DAYS, iosShortcutUrl: cfg.iosShortcutUrl ?? null, invoiceTestMarking: DEFAULT_INVOICE_TEST_MARKING },
      },
      server: { publicOrigin: cfg.publicOrigin, trustProxy: cfg.trustProxy, ksefEnvironment: cfg.ksefEnvironment },
      updatedAt: s.updatedAt,
    };
  }

  r.get("/", async (c) => c.json(await view(c.get("deps"))));

  r.put("/ai", async (c) => {
    const deps = c.get("deps");
    const o = obj(await c.req.json().catch(() => null));
    const mode = o.mode as AiMode;
    if (!MODES.includes(mode)) bad("mode", "mode must be server, custom or off");
    if (mode === "server" && !deps.config.ai) bad("mode", "the server has no AI connection configured");
    const limit = int(o, "monthlyLimit", 0, 10000);
    const timeout = int(o, "timeoutMs", 1000, 120000);
    const cur = await readStored(deps.db);

    let url = cur.aiBaseUrl;
    let mdl = cur.aiModel;
    let enc = cur.aiKeyEnc;
    let keyHint = cur.aiKeyHint;
    if (mode === "custom") {
      url = baseUrl(o.baseUrl);
      mdl = model(o.model);
      // A stored key belongs to the host it was entered for; a new address needs the key again.
      if (url !== cur.aiBaseUrl) {
        enc = null;
        keyHint = null;
      }
      if (o.clearKey === true) {
        enc = null;
        keyHint = null;
      }
      if (o.apiKey !== undefined) {
        if (typeof o.apiKey !== "string" || o.apiKey.length > 500 || /\s/.test(o.apiKey)) bad("apiKey", "apiKey must be up to 500 characters without spaces");
        if (o.apiKey) {
          if (!deps.config.secretKey) bad("apiKey", "set INOUT_SECRET_KEY on the server to store an API key");
          enc = sealSecret(deps.config.secretKey, o.apiKey);
          keyHint = hint(o.apiKey);
        }
      }
    }
    await deps.db`
      insert into app_settings (id, ai_mode, ai_base_url, ai_model, ai_api_key_enc, ai_api_key_hint, ai_monthly_limit, ai_timeout_ms, updated_at)
      values (1, ${mode}, ${url}, ${mdl}, ${enc}, ${keyHint}, ${limit === undefined ? cur.aiMonthlyLimit : limit}, ${timeout === undefined ? cur.aiTimeoutMs : timeout}, now())
      on conflict (id) do update set ai_mode = excluded.ai_mode, ai_base_url = excluded.ai_base_url, ai_model = excluded.ai_model,
        ai_api_key_enc = excluded.ai_api_key_enc, ai_api_key_hint = excluded.ai_api_key_hint,
        ai_monthly_limit = excluded.ai_monthly_limit, ai_timeout_ms = excluded.ai_timeout_ms, updated_at = now()`;
    return c.json(await view(deps));
  });

  // Sends one fixed request with made-up numbers; no ledger data leaves and the monthly limit is not used.
  r.post("/ai/test", async (c) => {
    const deps = c.get("deps");
    const eff = await effective(deps);
    if (!eff.ai) return c.json({ ok: false, error: "disabled" });
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), eff.ai.timeoutMs);
    const started = Date.now();
    try {
      const res = await eff.ai.provider.explain(
        {
          question: "month_overview",
          period: { from: "2000-01-01", to: "2000-01-31" },
          previousPeriod: { from: "1999-12-01", to: "1999-12-31" },
          currency: "PLN",
          hasPreviousData: true,
          metrics: [{ id: "total.expense", kind: "total", direction: "expense", categoryCode: null, currentMinor: 1000, previousMinor: 800, deltaMinor: 200, deltaPercent: 25 }],
        },
        ac.signal,
      );
      if (typeof res?.summary !== "string") return c.json({ ok: false, error: "bad_response", ms: Date.now() - started });
      return c.json({ ok: true, ms: Date.now() - started });
    } catch (e) {
      const m = /provider status (\d+)/.exec(String((e as Error)?.message));
      return c.json({ ok: false, error: ac.signal.aborted ? "timeout" : m ? `status_${m[1]}` : "unreachable", ms: Date.now() - started });
    } finally {
      clearTimeout(timer);
    }
  });

  r.put("/app", async (c) => {
    const deps = c.get("deps");
    const o = obj(await c.req.json().catch(() => null));
    const ttl = int(o, "sessionTtlHours", 1, 2160);
    const days = int(o, "assistantRetentionDays", 1, 365);
    let ios: string | null | undefined = undefined;
    if (o.iosShortcutUrl !== undefined) {
      if (o.iosShortcutUrl === null || o.iosShortcutUrl === "") ios = null;
      else if (typeof o.iosShortcutUrl !== "string" || !IOS_SHORTCUT_RE.test(o.iosShortcutUrl.trim())) bad("iosShortcutUrl", "iosShortcutUrl must be an iCloud shortcut link");
      else ios = o.iosShortcutUrl.trim();
    }
    const marking = o.invoiceTestMarking;
    if (marking !== undefined && marking !== null && typeof marking !== "boolean") bad("invoiceTestMarking", "invoiceTestMarking must be true, false or null");
    const cur = await readStored(deps.db);
    const pick = <T,>(v: T | undefined, old: T) => (v === undefined ? old : v);
    await deps.db`
      insert into app_settings (id, session_ttl_hours, assistant_retention_days, ios_shortcut_url, invoice_test_marking, updated_at)
      values (1, ${pick(ttl, cur.sessionTtlHours)}, ${pick(days, cur.assistantRetentionDays)}, ${pick(ios, cur.iosShortcutUrl)}, ${pick(marking as boolean | null | undefined, cur.invoiceTestMarking)}, now())
      on conflict (id) do update set session_ttl_hours = excluded.session_ttl_hours, assistant_retention_days = excluded.assistant_retention_days,
        ios_shortcut_url = excluded.ios_shortcut_url, invoice_test_marking = excluded.invoice_test_marking, updated_at = now()`;
    return c.json(await view(deps));
  });

  return r;
}

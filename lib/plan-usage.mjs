// Per-model plan windows for GET /usage (fork addition).
//
// OCP's plan probe reads the anthropic-ratelimit-unified-* headers of a 1-token request; those carry only the
// account-wide 5-hour and 7-day windows. The per-model weekly windows (Opus, Sonnet, the newer model caps) come from
// the account's plan-usage endpoint, the same read Claude Code's own usage screen makes: Claude Code 2.1.336 carries
// the endpoint and its window keys (seven_day_opus, seven_day_sonnet, ...) in its binary, and Hermes' built-in
// Anthropic /usage fetcher reads the same endpoint. ALIGNMENT.md flagged it as hallucinated on 2026-04-11, when no
// cli.js shipped it; that premise no longer holds.
//
// Anthropic rate-limits this endpoint hard (a 429 with Retry-After near one hour was measured on 2026-12-04), so:
// at most one call per MIN_INTERVAL_MS, Retry-After is honoured, the last good answer is kept and served with its
// age, and a failure never breaks /usage (the header-based plan block stays as it was).

const PLAN_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const MIN_INTERVAL_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 5000;

function pickWindows(payload) {
  const windows = {};
  if (!payload || typeof payload !== "object") return windows;
  for (const [key, value] of Object.entries(payload)) {
    if (!value || typeof value !== "object") continue;
    const u = value.utilization;
    if (typeof u !== "number" || !Number.isFinite(u)) continue;
    windows[key] = { utilization: u, resetsAt: value.resets_at ?? null };
  }
  return windows;
}

export function createPlanDetail({ fetchImpl = globalThis.fetch, now = () => Date.now(),
  minIntervalMs = MIN_INTERVAL_MS, timeoutMs = TIMEOUT_MS, userAgent = "claude-code" } = {}) {
  let last = null; // { payload, fetchedAt }
  let nextTryAt = 0;
  let lastError = null;
  let inflight = null;

  async function refresh(token, t) {
    nextTryAt = t + minIntervalMs;
    try {
      const r = await fetchImpl(PLAN_USAGE_URL, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json",
          "anthropic-beta": "oauth-2025-04-20", "User-Agent": userAgent },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (r.ok) {
        last = { payload: await r.json(), fetchedAt: t };
        lastError = null;
        return;
      }
      const ra = parseInt(r.headers?.get?.("retry-after") || "", 10);
      if (Number.isFinite(ra) && ra > 0) nextTryAt = Math.max(nextTryAt, t + ra * 1000);
      lastError = `plan usage endpoint answered HTTP ${r.status}`;
    } catch (err) {
      lastError = `plan usage endpoint failed: ${err?.message || err}`;
    }
  }

  async function get(token) {
    const t = now();
    if (token && t >= nextTryAt) {
      inflight ??= refresh(token, t).finally(() => { inflight = null; });
      await inflight;
    } else if (inflight) {
      await inflight;
    }
    const at = now();
    return {
      fetchedAt: last ? new Date(last.fetchedAt).toISOString() : null,
      ageSeconds: last ? Math.max(0, Math.round((at - last.fetchedAt) / 1000)) : null,
      nextTryAt: nextTryAt ? new Date(nextTryAt).toISOString() : null,
      error: lastError,
      windows: last ? pickWindows(last.payload) : null,
      extraUsage: last?.payload?.extra_usage ?? null,
    };
  }

  return { get };
}

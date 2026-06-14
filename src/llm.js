// One-line provider switch for Today's backend. Both adapters return { text, sources },
// so everything downstream (FEED/NODE parsing, clean(), Wikipedia images) is unchanged.
// Flip PROVIDER to "gemini" to go back to the free, web-grounded Gemini path.
import { callClaude } from "./claude.js";
import { callGemini } from "./gemini.js";

const PROVIDER = "gemini"; // "claude" | "gemini"

const call = PROVIDER === "gemini" ? callGemini : callClaude;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const statusOf = (e) => e?.status ?? (Number(String(e?.message || "").match(/\b(4\d\d|5\d\d)\b/)?.[1]) || 0);

// Distinguish the two flavors of Gemini 429:
//   - Daily PROJECT quota exhausted (free tier used up). Will NOT recover today, so
//     retrying just floods an already-dead quota. Fail fast → caller shows "out of quota".
//   - Transient PER-MINUTE rate limit. Worth a small bounded retry.
// Heuristic on the response body, per the phrasing Gemini returns on daily exhaustion.
function isDailyQuota(e) {
  const t = String(e?.body || e?.message || "").toLowerCase();
  return t.includes("check your plan and billing") || t.includes("exceeded your current quota");
}

// ── ONE shared serial queue ──────────────────────────────────────────────────
// EVERY grounded call — feed, node, term, suggestions, AND retries — passes through
// here. Strictly serial (no concurrency, ever) with >= MIN_SPACING_MS between call
// starts. This is the single chokepoint that actually gates quota burn.
const MIN_SPACING_MS = 6000;
let queue = Promise.resolve();
let lastStart = 0;

function enqueue(task) {
  const run = queue.then(async () => {
    const wait = MIN_SPACING_MS - (Date.now() - lastStart);
    if (wait > 0) await sleep(wait);
    lastStart = Date.now();
    return task();
  });
  queue = run.then(() => {}, () => {}); // keep the queue alive on success OR failure
  return run;
}

// Per-minute 429 backoff: 5s, then 15s — at most 2 retries. Daily quota: never retry.
const RATE_LIMIT_DELAYS = [5000, 15000];

export async function callLLMSafe(messages, opts = {}) {
  for (let attempt = 0; ; attempt++) {
    let e0;
    try {
      return await enqueue(() => call(messages, opts)); // retries re-enter the SAME queue
    } catch (e) {
      e0 = e;
    }
    const status = statusOf(e0);
    if (status && e0 && e0.status == null) e0.status = status;
    // Daily quota: surface immediately, do NOT retry.
    if (status === 429 && isDailyQuota(e0)) {
      e0.quotaExhausted = true;
      throw e0;
    }
    // Per-minute 429 (or 529): bounded retry, re-entering the queue each time.
    const perMinute = status === 429 || status === 529;
    if (perMinute && attempt < RATE_LIMIT_DELAYS.length) {
      await sleep(RATE_LIMIT_DELAYS[attempt]);
      continue;
    }
    throw e0;
  }
}

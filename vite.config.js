import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// The browser can't call the model APIs directly (the key would leak + CORS). So the
// /api/* routes are handled server-side here, with keys injected from .env (no VITE_
// prefix, so they stay in the Node process, never the browser bundle).
//
// /api/claude  -> simple passthrough proxy (single key, Origin/Referer stripped).
// /api/gemini  -> custom handler with KEY ROTATION: holds the key array + a current
//                 index, and on a daily-quota 429 rotates to the next key and retries
//                 the same request. Per-minute 429s pass straight through (the client's
//                 serial queue + 2x backoff handle those). A passthrough proxy can't do
//                 this because it can't inspect the response body to decide to rotate.

const GEMINI_MODEL = "gemini-2.5-flash";
const isDailyQuota = (s) => /exceeded your current quota|billing/i.test(String(s || ""));

function geminiRotationPlugin(env) {
  // GEMINI_API_KEYS (comma-separated, one per no-billing project). Backward compat:
  // fall back to the single GEMINI_API_KEY if the plural isn't set.
  const keys = String(env.GEMINI_API_KEYS || env.GEMINI_API_KEY || "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  let idx = 0; // in-memory current-key index, advanced only on daily-quota exhaustion

  return {
    name: "gemini-key-rotation",
    configureServer(server) {
      console.log(`[gemini] key rotation ready — ${keys.length} key(s) loaded`);
      server.middlewares.use("/api/gemini", async (req, res) => {
        const send = (status, body, type = "application/json") => {
          res.statusCode = status;
          res.setHeader("content-type", type);
          res.end(body);
        };
        if (req.method !== "POST") return send(405, "Method Not Allowed", "text/plain");
        // BYOK: no key configured -> 503 with a recognizable marker so the client shows a
        // friendly "add your key" message instead of a generic error/crash.
        if (!keys.length) return send(503, JSON.stringify({ error: { type: "no_api_key", message: "Add your Gemini API key to .env to enable the feed" } }));

        // Buffer the request body (the model prompt). Note: we forward only content-type
        // and x-goog-api-key upstream — no Origin/Referer is ever sent (Node fetch omits
        // them), so Google never sees a browser-CORS request.
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks);
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

        let last = { status: 502, text: JSON.stringify({ error: { message: "Upstream unreachable" } }) };
        // Try up to keys.length keys, starting at the current index, rotating on daily quota.
        for (let tried = 0; tried < keys.length; tried++) {
          const useIdx = idx;
          let r;
          try {
            r = await fetch(url, {
              method: "POST",
              headers: { "content-type": "application/json", "x-goog-api-key": keys[useIdx] },
              body,
            });
          } catch (e) {
            return send(502, JSON.stringify({ error: { message: "Upstream fetch failed: " + e.message } }));
          }
          const text = await r.text();

          // Daily-quota 429 → this key is spent. Log, advance index, try the next key.
          if (r.status === 429 && isDailyQuota(text)) {
            const remaining = keys.length - tried - 1;
            console.log(`[gemini] key index ${useIdx} quota-exhausted — rotating; ${remaining} key(s) left to try`);
            idx = (idx + 1) % keys.length;
            last = { status: r.status, text };
            continue;
          }

          // Success, a per-minute 429, or any other status → pass straight back (no rotation).
          return send(r.status, text);
        }

        // Every key is daily-exhausted → return the last 429 so the client shows the soft
        // "out of quota" state.
        console.log(`[gemini] all ${keys.length} keys quota-exhausted`);
        return send(last.status, last.text);
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const anthropicKey = env.ANTHROPIC_API_KEY || "";

  return {
    plugins: [react(), geminiRotationPlugin(env)],
    server: {
      proxy: {
        "/api/claude": {
          target: "https://api.anthropic.com",
          changeOrigin: true,
          rewrite: () => "/v1/messages",
          configure: (proxy) => {
            proxy.on("proxyReq", (proxyReq) => {
              // Strip the browser's Origin/Referer — otherwise Anthropic treats the
              // proxied request as a browser CORS call and 401s, demanding the
              // anthropic-dangerous-direct-browser-access header. curl has no Origin,
              // which is why direct probes passed but the browser always failed.
              proxyReq.removeHeader("origin");
              proxyReq.removeHeader("referer");
              if (anthropicKey) proxyReq.setHeader("x-api-key", anthropicKey);
              proxyReq.setHeader("anthropic-version", "2023-06-01");
            });
          },
        },
      },
    },
  };
});

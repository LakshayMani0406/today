// Free, web-grounded backend for Today. Returns { text, sources }.
// Talks to Gemini 2.5 Flash via the /api/gemini dev proxy (key injected server-side).
function toContents(messages) {
  return messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
}

// messages: [{ role: "user" | "assistant", content: string }]
export async function callGemini(messages, { useSearch = false, maxTokens = 1200 } = {}) {
  const body = {
    contents: toContents(messages),
    generationConfig: { maxOutputTokens: maxTokens, temperature: 0.9 },
  };
  if (useSearch) body.tools = [{ google_search: {} }];

  const res = await fetch("/api/gemini", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 600);
    const err = new Error("Gemini " + res.status + ": " + body.slice(0, 300));
    err.status = res.status;
    err.body = body; // full-ish body so llm.js can tell daily-quota from per-minute 429
    throw err;
  }

  const data = await res.json();
  const cand = data.candidates?.[0];
  const text = (cand?.content?.parts || []).map((p) => p.text || "").join("").trim();

  const chunks = cand?.groundingMetadata?.groundingChunks || [];
  const seen = new Set();
  const sources = chunks
    .map((c) => c.web)
    .filter(Boolean)
    .map((w) => ({ url: w.uri, title: w.title || w.uri }))
    .filter((s) => s.url && !seen.has(s.url) && seen.add(s.url));

  return { text, sources };
}

// Serialize all Gemini calls (one at a time) + exponential backoff on 429.
let chain = Promise.resolve();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function callGeminiSafe(messages, opts = {}, { retries = 4 } = {}) {
  const run = chain.then(async () => {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await callGemini(messages, opts);
      } catch (e) {
        const is429 = String(e?.message || "").includes("429");
        if (is429 && attempt < retries) {
          await sleep(2000 * 2 ** attempt + Math.random() * 500); // 2s, 4s, 8s, 16s
          continue;
        }
        throw e;
      }
    }
  });
  chain = run.catch(() => {}); // keep the queue alive even if a call fails
  return run;
}

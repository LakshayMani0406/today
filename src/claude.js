// Web-grounded backend for Today. Returns { text, sources } — same shape as gemini.js,
// so the FEED/NODE parsing, clean(), and Wikipedia images all stay unchanged.
// Talks to the Anthropic Messages API via the /api/claude dev proxy (key injected server-side).

// claude-sonnet-4-6 is the quality/cost pick for this feed workload (lots of calls).
// Bump to "claude-opus-4-8" for the sharpest copy, or "claude-haiku-4-5" for cheaper/faster.
const MODEL = "claude-sonnet-4-6";

function toMessages(messages) {
  return messages.map((m) => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: m.content,
  }));
}

// messages: [{ role: "user" | "assistant", content: string }]
export async function callClaude(messages, { useSearch = false, maxTokens = 1200 } = {}) {
  const body = {
    model: MODEL,
    max_tokens: maxTokens,
    messages: toMessages(messages),
  };
  // web_search_20260209: current tool version, dynamic filtering on Sonnet 4.6 — better grounding.
  if (useSearch) body.tools = [{ type: "web_search_20260209", name: "web_search", max_uses: 3 }];

  const post = async (b) => {
    const res = await fetch("/api/claude", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(b),
    });
    if (!res.ok) {
      const err = new Error("Claude " + res.status + ": " + (await res.text()).slice(0, 300));
      err.status = res.status;
      throw err;
    }
    return res.json();
  };

  // Server-side web search runs its own loop; if it hits the iteration cap it returns
  // stop_reason "pause_turn" with no final text. Re-send the accumulated assistant turn
  // (ending in a server_tool_use block) and the server resumes. Accumulate every block
  // across iterations so sources from a paused turn aren't lost when the text lands later.
  let data = await post(body);
  const blocks = [...(data.content || [])];
  let guard = 0;
  while (data.stop_reason === "pause_turn" && guard++ < 5) {
    data = await post({ ...body, messages: [...body.messages, { role: "assistant", content: blocks }] });
    blocks.push(...(data.content || []));
  }

  const text = blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();

  const sources = [];
  const seen = new Set();
  for (const b of blocks) {
    if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
      for (const r of b.content) {
        if (r.url && !seen.has(r.url) && seen.add(r.url)) sources.push({ url: r.url, title: r.title || r.url });
      }
    }
  }
  return { text, sources };
}

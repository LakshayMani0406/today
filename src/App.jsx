import React, { useState, useEffect, useRef, useCallback } from "react";
import { callLLMSafe } from "./llm.js";
import { loadBrief } from "./brief.js";

/* ───────────────────────── storage ───────────────────────── */
// Persistence store = localStorage. (The app was first written for the claude.ai artifact
// runtime's window.storage; in a standalone Vite app that doesn't exist, and the local
// shim lacked a delete — so the refresh's delete no-op'd. Read/write/delete all target
// localStorage now so they can't drift apart.) Helpers are sync; `await sget(...)` still works.
function sget(key, def) {
  try {
    const v = localStorage.getItem(key);
    return v == null ? def : JSON.parse(v);
  } catch {
    return def;
  }
}
function sset(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {}
}
function sdel(key) {
  try {
    localStorage.removeItem(key);
  } catch {}
}

/* ───────────────────────── parsing ───────────────────────── */
// Scan for complete top-level {...} objects, respecting strings/escapes. A truncated
// trailing object never closes its braces, so it's silently dropped. This is what makes
// a token-truncated feed array salvageable: keep every whole card, lose only the cut one.
function extractObjects(s) {
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") { if (depth === 0) start = i; depth++; }
    else if (ch === "}" && depth > 0) {
      if (--depth === 0 && start >= 0) {
        try { out.push(JSON.parse(s.slice(start, i + 1))); } catch {}
        start = -1;
      }
    }
  }
  return out;
}

// Pull the JSON out of a grounded model reply, tolerating prose/citations/fences AND
// truncation. Grounded calls prepend "Based on my search..." and append [1][2] citation
// lines, and a long feed batch can hit the token ceiling mid-array. Throws with the raw
// text on failure so the caller can console.error what the model actually returned.
function parseTagged(text, tag) {
  const src = String(text ?? "");
  // 1) Prefer the explicitly tagged block if present.
  const m = src.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  // 2) Strip ```json / ``` fences from whatever we're parsing.
  const raw = (m ? m[1] : src).replace(/```json|```/g, "").trim();
  try {
    return JSON.parse(raw);
  } catch {}
  // 3) Strip prose before the first { or [ and after the last } or ], then parse the
  //    largest JSON object/array spanning that range.
  const opens = [raw.indexOf("{"), raw.indexOf("[")].filter((i) => i >= 0);
  const closes = [raw.lastIndexOf("}"), raw.lastIndexOf("]")];
  const start = opens.length ? Math.min(...opens) : -1;
  const end = Math.max(...closes);
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {}
  }
  // 4) Truncation salvage: pull out every complete {...} object and drop the cut-off one.
  //    Array context (feed) → return all whole objects; object context (node) → the first.
  const firstBracket = raw.search(/[[{]/);
  const wantsArray = firstBracket >= 0 && raw[firstBracket] === "[";
  const objs = extractObjects(raw);
  if (objs.length) return wantsArray ? objs : objs[0];
  // 5) Give up — surface what the model actually said.
  throw new SyntaxError("No JSON in model output. Raw (first 500): " + raw.slice(0, 500));
}

// Safety net for Gemini's markdown / wrapping quotes (the prompt also forbids them).
function clean(s = "") {
  return String(s)
    .replace(/\*\*/g, "")
    .replace(/[*_`#]/g, "")
    .replace(/^\s*["'“”‘’]+|["'“”‘’]+\s*$/g, "")
    .trim();
}

const firstSentence = (s = "") => (String(s).match(/^.*?[.!?](?=\s|$)/)?.[0] || String(s)).trim();

// Inline-term rabbit hole: wrap the FIRST verbatim occurrence of each term in `text` as a
// tappable door (link-styled <button>). `claimed` is a shared Set (lowercased term keys) so
// a term is linked only once across multiple blocks (surface before detail); terms that
// never match verbatim stay unclaimed and the caller renders them as chips below the text.
function termifyText(text, terms, onTerm, claimed) {
  const s = String(text || "");
  if (!s || !Array.isArray(terms) || !terms.length) return s;
  const lower = s.toLowerCase();
  const picks = [];
  for (const raw of terms) {
    const term = String(raw || "").trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (claimed.has(key)) continue; // already linked in an earlier block
    const idx = lower.indexOf(key);
    if (idx >= 0) picks.push({ idx, len: term.length, key });
  }
  picks.sort((a, b) => a.idx - b.idx);
  const chosen = [];
  let cursor = 0;
  for (const p of picks) {
    if (p.idx < cursor) continue; // overlapping match — skip
    chosen.push(p);
    claimed.add(p.key);
    cursor = p.idx + p.len;
  }
  if (!chosen.length) return s;
  const out = [];
  let pos = 0;
  chosen.forEach((p, i) => {
    if (p.idx > pos) out.push(s.slice(pos, p.idx));
    const label = s.slice(p.idx, p.idx + p.len); // preserve original casing
    out.push(
      <button key={"tm" + i} className="td-term" onClick={(e) => { e.stopPropagation(); onTerm(label); }}>{label}</button>
    );
    pos = p.idx + p.len;
  });
  if (pos < s.length) out.push(s.slice(pos));
  return out;
}

// Split a chat answer into its body and the trailing <NEXT>[...]</NEXT> follow-up doors.
function parseNext(text = "") {
  const m = text.match(/<NEXT>([\s\S]*?)<\/NEXT>/);
  const body = text.replace(/<NEXT>[\s\S]*?<\/NEXT>/, "").trim();
  let followups = [];
  if (m) {
    try {
      const arr = JSON.parse(m[1].trim());
      if (Array.isArray(arr)) followups = arr.filter((x) => typeof x === "string").slice(0, 3);
    } catch {}
  }
  return { body, followups };
}

// Print the real cause to the console: HTTP status (from the thrown message), the raw
// model output before parsing, and the parse error. Call this in catch blocks instead
// of swallowing into a generic "couldn't load".
function logModelFailure(label, rawText, err) {
  // callClaude throws `Claude <status>: <body>`; surface .status if it set one.
  const status = err?.status ?? (String(err?.message || "").match(/\b(\d{3})\b/)?.[1] || "(no HTTP status — call returned, parse failed)");
  console.error(`[Today] ${label} failed`);
  console.error("  status:", status, "|", err?.message);
  console.error("  raw model output (before parse):", rawText === "" ? "(empty — model returned no text)" : rawText);
  console.error("  parse error:", err?.message);
}

// BYOK: detect the "no API key configured" response (503 marker from the dev proxy).
function isNoKey(err) {
  return err?.status === 503 || /no_api_key|add your gemini api key/i.test(String(err?.body || err?.message || ""));
}

/* ───────────────────────── categories / theming ───────────────────────── */
// Each category drives the card's gradient + accent so the feed feels alive as you swipe.
const CATS = {
  Science: { a: "#38BDF8", g: ["#0c2a3e", "#075985", "#0ea5e9"] },
  Space: { a: "#A78BFA", g: ["#1e1140", "#4c1d95", "#7c3aed"] },
  Tech: { a: "#22D3EE", g: ["#06303a", "#155e75", "#06b6d4"] },
  AI: { a: "#E879F9", g: ["#330838", "#701a75", "#c026d3"] },
  History: { a: "#FBBF24", g: ["#2e1503", "#78350f", "#b45309"] },
  Money: { a: "#FCD34D", g: ["#2a1604", "#713f12", "#d97706"] },
  Health: { a: "#34D399", g: ["#022a20", "#065f46", "#10b981"] },
  Art: { a: "#FB7185", g: ["#330417", "#881337", "#e11d48"] },
  Philosophy: { a: "#818CF8", g: ["#16143a", "#312e81", "#4f46e5"] },
  Music: { a: "#F472B6", g: ["#36051c", "#831843", "#db2777"] },
  Games: { a: "#A3E635", g: ["#142105", "#365314", "#65a30d"] },
  Sport: { a: "#4ADE80", g: ["#042012", "#14532d", "#16a34a"] },
  World: { a: "#FB923C", g: ["#2e0e05", "#7c2d12", "#ea580c"] },
  Internet: { a: "#2DD4BF", g: ["#03211f", "#134e4a", "#0d9488"] },
};
const DEFAULT_CAT = { a: "#94A3B8", g: ["#0b1220", "#1e293b", "#334155"] };
const INTERESTS = Object.keys(CATS);
function catStyle(c) {
  return CATS[c] || DEFAULT_CAT;
}
function bgStyle(cat) {
  const { g } = catStyle(cat);
  return {
    background:
      `radial-gradient(125% 85% at 50% -12%, ${g[2]}cc, transparent 58%),` +
      `radial-gradient(110% 70% at 100% 110%, ${g[2]}55, transparent 55%),` +
      `linear-gradient(168deg, ${g[0]}, ${g[1]} 52%, ${g[0]})`,
  };
}
const FORMAT = {
  watch: { icon: "🎬", label: "Watch" },
  read: { icon: "📄", label: "Read" },
  deep: { icon: "🧠", label: "Deep dive" },
};
function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

// Wikipedia lead image, browser-direct (origin=* enables CORS). Returns a URL or null.
const _wikiImgCache = new Map(); // per-topic image cache (query -> url|null), shared by cards + nodes
async function wikiImage(query) {
  if (!query) return null;
  if (_wikiImgCache.has(query)) return _wikiImgCache.get(query);
  try {
    const url =
      "https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*" +
      "&prop=pageimages&piprop=original|thumbnail&pithumbsize=1280" +
      "&generator=search&gsrlimit=1&gsrsearch=" +
      encodeURIComponent(query);
    const res = await fetch(url);
    if (!res.ok) return null;
    const pages = (await res.json())?.query?.pages;
    if (!pages) return null;
    const page = Object.values(pages)[0];
    const out = page?.original?.source || page?.thumbnail?.source || null;
    _wikiImgCache.set(query, out);
    return out;
  } catch {
    return null;
  }
}

// The model sometimes wraps the FEED array in a top-level object ({cards:[...]},
// {feed:[...]}, ...) instead of returning a bare array. Coerce to an array before any
// array method so a wrapped response never crashes the feed.
function asCardArray(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    for (const k of ["cards", "feed", "items", "results"]) {
      if (Array.isArray(parsed[k])) return parsed[k];
    }
    const firstArr = Object.values(parsed).find((v) => Array.isArray(v));
    if (firstArr) return firstArr;
  }
  return [];
}

// Likewise coerce a NODE result to a single object: unwrap a {node:{...}} wrapper or take
// the first element if the model returned an array.
function asNodeObject(parsed) {
  if (Array.isArray(parsed)) return parsed[0] || {};
  if (parsed && typeof parsed === "object") {
    if (!("gist" in parsed) && !("answer" in parsed) && !("title" in parsed)) {
      const inner = Object.values(parsed).find((v) => v && typeof v === "object" && !Array.isArray(v));
      if (inner) return inner;
    }
    return parsed;
  }
  return {};
}

/* ───────────────────────── prompts ───────────────────────── */
function feedPrompt({ interests, freeText, seen, liked, dismissed, count = 5, recent = [] }) {
  return `You are the engine behind "Today" — a TikTok-style discovery feed for things worth knowing. Each item is a full-screen card whose only job is to make a sharp, curious person STOP scrolling.

Their interests: ${interests.join(", ")}${freeText ? `. They also said: "${freeText}"` : ""}.
${liked.length ? `Lean toward this taste (recently liked): ${liked.slice(-10).join(", ")}.` : ""}
${dismissed.length ? `Avoid this flavor (recently dismissed): ${dismissed.slice(-10).join(", ")}.` : ""}
${seen.length ? `Do NOT repeat these already-shown topics: ${seen.slice(-40).join(", ")}.` : ""}
${recent.length ? `JUST SHOWN (the last few batches) — this is a REFRESH, so do NOT repeat or even closely overlap any of these; pick genuinely different topics, in different categories, with different angles: ${recent.join("; ")}.` : ""}

Use web search to ground everything in what is REAL and what is happening RIGHT NOW. Produce exactly ${count} cards: ~60% matched to their interests, ~40% broadly notable / trending today / wildcard so the feed stays surprising. No two cards on the same underlying event. This batch must feel DIFFERENT from the just-shown list above: rotate the categories and vary the angles each time, even for evergreen interests (e.g. a different sub-topic, era, person, or place).

HOOK-FIRST RULE (the whole game): each card splits into a HOOK and a PAYOFF.
- The HOOK ("spice") is the curiosity gap — it makes you WANT the fact. It withholds or intrigues; it never spends the surprise on the cover. The specific number, name, or punchline is the REWARD for tapping, so it belongs in the PAYOFF, not the hook.
- The PAYOFF ("gist") delivers the goods — the numbers, the surprising detail, the thing the hook promised.
- Bad hook (gives it away): "The Alzheimer's pipeline now has 158 agents in 192 trials."
- Good hook (opens the gap): "Alzheimer's drug testing just hit an all-time high, and the targets are quietly shifting." → then the gist names the 158 agents / 192 trials.

Each card object:
- "topic": short, specific title (not a category)
- "category": EXACTLY ONE of: ${INTERESTS.join(", ")}
- "tone": EXACTLY ONE of "straight" | "wait-what" | "deadpan" | "contrarian" | "hype". Pick the tone that genuinely fits the topic (don't force "hype" onto a somber topic). VARY it across the batch and NEVER use the same tone on two adjacent cards.
- "format": the card archetype, EXACTLY ONE of "hero" | "number" | "quote" | "question". (This is the CARD format — unrelated to a resource's "format" field below.) Rotate through all four across the batch; NO two adjacent cards share a format. Each shapes the copy:
    • "hero": a striking image + a pure curiosity-gap hook.
    • "number": built around one striking statistic. The hook still withholds the figure; the gist delivers it as the payoff.
    • "quote": built around one real, sourced quote. The hook teases who said it or why it lands; put the verbatim quote in the gist and its source first in "sources".
    • "question": the hook IS a provocative, REAL question the topic raises; the gist answers it with the grounded fact.
- "image_query": 1-3 word search term for the best background image — the main visual entity (e.g. "Nicolas Cage", "International Space Station", "Large Hadron Collider"). Not a sentence.
- "when_tag": timeliness label in CAPS — one of "LIVE NOW", "TODAY", "THIS WEEK", "THIS MONTH", "ON THIS DAY", or "<N> YRS AGO". Must be honestly justified by your search.
- "spice": the HOOK. ONE line, <=22 words, scroll-stopping, opening a curiosity gap — withhold the payoff number/name (see HOOK-FIRST RULE). Honor the card's "tone". Output PLAIN TEXT only — no markdown, no **bold**, no asterisks, no surrounding quotes. NO exclamation marks. NO press-release verbs ("is set to", "is poised to", "gears up to").
- "gist": the PAYOFF — exactly 2 punchy sentences that deliver what the hook promised (the numbers / the surprising detail / the answer / the quote). NOT encyclopedia voice.
- "terms": 3-6 salient entities or concepts (real, specific nouns — people, places, technical terms, organizations) that appear VERBATIM, character-for-character, as a substring of the "spice" or "gist" you wrote. These become tappable rabbit-hole doors, so each MUST exactly match text you actually wrote (e.g. if the gist says "mitochondrial dysfunction", the term is "mitochondrial dysfunction"). Pick the most door-worthy ones.
- "why_now": ONE honest line on why this is surfacing today, grounded in your search.
- "next": 3 short "where next" topic titles — the rabbit-hole exits (a mechanism, the bigger system it's part of, an adjacent surprise). Specific titles, not sentences.
- "questions": 3 short, punchy questions someone would want answered next about this.
- "sources": 1-3 objects {"title","url"} with REAL urls from your search; the first is the primary source.
- "resources": 2-4 objects {"format","title","url","minutes"} — here "format" is "watch" | "read" | "deep" (a resource type, NOT the card format above), mixed across the set. REAL working URLs only (primary source, Wikipedia, reputable outlets, YouTube for watch, arXiv/edu for deep). "minutes" is an integer estimate. NEVER invent a URL — omit a resource rather than guess.

RANGE & ARRANGEMENT (the feed must feel alive, not like a syllabus):
- Span at least 4 DIFFERENT categories across the batch.
- Deliberately interleave a surprising/fun/wildcard card between the worthy ones. NEVER place three earnest/educational cards in a row — break up heavy topics with a lighter one.
- Order the array so adjacent cards differ in BOTH tone and format.

TRUTH RULES (non-negotiable — this is the whole product):
- Every claim is literally true and grounded in a real source you found. The hook may withhold or intrigue, but it never invents drama or embellishes past the source (never "sawing into the station" when the source says "repair"). A "quote" card's quote must be verbatim and real; a "number" card's stat must be exact.
- No vague clickbait ("you won't believe", "this one thing"). If a topic can't be hooky without stretching, make the hook SPECIFIC instead — specific beats sensational.
- Never fabricate a URL.

OUTPUT FORMAT (critical): Respond with ONLY the <FEED>...</FEED> block — a JSON array of ${count} objects between the tags. NO preamble (do not start with "Based on my search" or similar), NO explanation, NO markdown, NO code fences, NO citation text or [1]/[2] markers anywhere outside the JSON. Sources go INSIDE each object's "sources"/"resources" fields. The very first character of your reply must be "<" and the last must be ">".`;
}

function chatPreamble(topic) {
  return `You are a sharp, plain-spoken guide helping someone go deeper on: "${topic}".
- Answer conversationally and tightly: a few sentences, never a wall.
- Use web search for anything factual, current, or specific, and cite as you go.
- Paraphrase in your own words; never quote more than a few words from a source.
- Dry and specific. Plain text — no markdown, no exclamation marks.
- If you don't know, say so and search.
- ALWAYS end your reply, on a NEW line, with 2-3 follow-up threads as compact JSON: <NEXT>["a sharp next question","another"]</NEXT>. These are the rabbit-hole doors — make them genuinely pull the thread forward.`;
}

// One call → a full node: content AND its "where next" links. Never a second call for suggestions.
function nodePrompt(topic, interests) {
  return `Someone pulled a thread and landed on: "${topic}" (their interests: ${interests.join(", ")}). Give them one node to chew on, grounded with web search.

Return a SINGLE JSON object wrapped between <NODE> and </NODE>:
- "title": a short, specific title (<=8 words) that names what THIS content is actually about. Derive it from the content you generate, not the seed phrase — if the thread led somewhere specific, title it that.
- "category": EXACTLY ONE of: ${INTERESTS.join(", ")}
- "when_tag": short CAPS tag — "TODAY" / "THIS WEEK" / "BACKGROUND" / "ON THIS DAY" / "<N> YRS AGO" — honest.
- "image_query": 1-3 word visual entity for a background image. Not a sentence.
- "answer": ONE plain sentence that directly answers "what is this / why does it matter" — the glanceable surface line someone reads at a glance. Dry, specific, no markdown.
- "gist": the fuller payoff — a short paragraph (2-4 sentences) that expands on the answer with the specifics. Dry, specific, plain text. No markdown, no exclamation marks, no surrounding quotes.
- "terms": 3-6 salient entities or concepts (real, specific nouns) that appear VERBATIM, character-for-character, as a substring of the "answer" or "gist" you wrote. These become tappable rabbit-hole doors, so each MUST exactly match text you actually wrote. Pick the most door-worthy ones.
- "why_now": ONE line on why it's worth caring about (or "evergreen but newly relevant because ...").
- "sources": 1-3 {"title","url"} REAL urls from your search; first is primary.
- "resources": 2-4 {"format","title","url","minutes"} — "watch" | "read" | "deep", mixed, REAL urls only, never invented.
- "next": 3 short "where next" topic titles that chain the rabbit hole forward.
- "questions": 3 short questions someone would ask next.

Every claim literally true and grounded; never invent a URL or embellish past the source.

OUTPUT FORMAT (critical): Respond with ONLY the <NODE>...</NODE> block — a single JSON object between the tags. NO preamble (do not start with "Based on my search" or similar), NO explanation, NO markdown, NO code fences, NO citation text or [1]/[2] markers anywhere outside the JSON. Sources go INSIDE the "sources"/"resources" fields. The very first character of your reply must be "<" and the last must be ">".`;
}

const BATCH = 3;

/* ───────────────────────── root ───────────────────────── */
export default function Today() {
  const [ready, setReady] = useState(false);
  const [name, setName] = useState("");
  const [interests, setInterests] = useState([]);
  const [freeText, setFreeText] = useState("");
  const [nudges, setNudges] = useState(true);
  const [view, setView] = useState("loading"); // loading | onboard | feed

  const [feed, setFeed] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [throttled, setThrottled] = useState(false); // soft 429 state: rate-limited, auto-retrying

  const [stack, setStack] = useState([]); // rabbit-hole navigation stack of Nodes
  const [brief, setBrief] = useState(null); // the "Today" brief (weather/markets/headlines)
  const [currentIndex, setCurrentIndex] = useState(0);
  const [savedOpen, setSavedOpen] = useState(false);
  const [saved, setSaved] = useState([]);
  const [signals, setSignals] = useState({ liked: [], dismissed: [], seen: [] });
  const [streak, setStreak] = useState({ count: 0, last: null });
  const [toast, setToast] = useState("");

  const engageRef = useRef([]);
  const viewedRef = useRef(new Set());
  const nudgedRef = useRef(false);
  const scrollerRef = useRef(null);
  const nodeCacheRef = useRef({}); // content-keyed node cache: topic(lowercased) -> resolved node
  const recentTitlesRef = useRef([]); // in-memory last ~20 shown card titles — anti-repeat on refresh

  /* boot */
  useEffect(() => {
    (async () => {
      const p = await sget("profile", null);
      const sv = await sget("saved", []);
      const sg = await sget("signals", { liked: [], dismissed: [], seen: [] });
      const st = await sget("streak", { count: 0, last: null });
      const eng = await sget("engagement", []);
      const fd = await sget("feed", null);
      const bd = await sget("brief", null);
      const nc = await sget("nodes", null);
      const todayBoot = new Date().toDateString();
      if (nc && nc.date === todayBoot && nc.map) nodeCacheRef.current = nc.map; // hydrate day-cached nodes
      engageRef.current = eng;
      setSaved(sv);
      setSignals(sg);
      setStreak(st);
      if (p && p.interests && p.interests.length) {
        setName(p.name || "");
        setInterests(p.interests);
        setFreeText(p.freeText || "");
        if (typeof p.nudges === "boolean") setNudges(p.nudges);
        setView("feed");
        setReady(true);
        const today = new Date().toDateString();
        if (fd && fd.date === today && Array.isArray(fd.cards) && fd.cards.length) {
          setFeed(fd.cards);
          recentTitlesRef.current = fd.cards.map((c) => c.topic).slice(-20); // seed anti-repeat from cache
        } else {
          loadFeed(p.interests, p.freeText || "", sg);
        }
        if (bd && bd.date === today && bd.data) setBrief(bd.data);
        else refreshBrief();
      } else {
        setView("onboard");
        setReady(true);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function bumpStreak() {
    const today = new Date().toDateString();
    if (streak.last === today) return;
    const yest = new Date(Date.now() - 864e5).toDateString();
    const next = { count: streak.last === yest ? streak.count + 1 : 1, last: today };
    setStreak(next);
    sset("streak", next);
  }

  // Phase-2-ready: capped engagement log (dwell is the strongest signal — capture it now).
  const logEngage = useCallback((action, card, dwell_ms = 0) => {
    const e = { action, topic: card?.topic, category: card?.category, dwell_ms, ts: Date.now() };
    engageRef.current = [...engageRef.current, e].slice(-200);
    sset("engagement", engageRef.current);
  }, []);

  const loadFeed = useCallback(async (ints, ft, sg, { append = false } = {}) => {
    setError("");
    setThrottled(false);
    setLoading(true);
    let rawText = "";
    try {
      const { text } = await callLLMSafe(
        [{ role: "user", content: feedPrompt({ interests: ints, freeText: ft, seen: sg.seen, liked: sg.liked, dismissed: sg.dismissed, count: BATCH, recent: recentTitlesRef.current }) }],
        { useSearch: true, maxTokens: 8000 } // headroom for a 3-card grounded batch so it doesn't truncate
      );
      rawText = text || "";
      const cards = asCardArray(parseTagged(rawText, "FEED"))
        .filter((c) => c && c.spice && c.topic)
        .map((c, i) => ({
          when_tag: "TODAY",
          category: "World",
          ...c,
          spice: clean(c.spice),
          gist: clean(c.gist),
          why_now: clean(c.why_now),
          resources: (c.resources || []).filter((r) => r && /^https?:\/\//.test(r.url || "")),
          sources: (c.sources || []).filter((s) => s && /^https?:\/\//.test(s.url || "")),
          id: Date.now() + "_" + i,
        }));
      // Only fail if NOTHING usable parsed. A truncated trailing card was already dropped
      // by parseTagged, so a partial batch still renders the complete cards. Empty → soft
      // error, no throw (don't fall through to the fatal "couldn't load" crash path).
      if (!cards.length) {
        setError("Couldn't pull fresh cards just now. Tap refresh to try again.");
        return;
      }
      const topics = cards.map((c) => c.topic);
      // Track recently shown titles (in-memory, last ~20) so the next regenerate excludes them.
      recentTitlesRef.current = [...recentTitlesRef.current, ...topics].slice(-20);
      const sgNext = { ...sg, seen: [...sg.seen, ...topics].slice(-120) };
      setSignals(sgNext);
      sset("signals", sgNext);
      const today = new Date().toDateString();
      setFeed((prev) => {
        const next = append ? [...prev, ...cards] : cards;
        sset("feed", { date: today, cards: next });
        return next;
      });
    } catch (e) {
      logModelFailure("feed", rawText, e);
      if (isNoKey(e)) {
        // BYOK: no Gemini key configured. Clear, non-crashy guidance (the brief still works).
        setError("Add your Gemini API key to .env to enable the feed (copy .env.example to .env). The brief above works without a key.");
      } else if (e?.quotaExhausted) {
        // Daily free-tier quota is used up — will NOT recover today. No auto-retry (that's
        // what caused the storm); soft message, manual retry only.
        setError("Out of Gemini's free quota for today. It resets at midnight Pacific — try again later.");
      } else if (e?.status === 429) {
        // Per-minute limit that survived the bounded retries in callLLMSafe. Soft state,
        // NO auto-retry — pull-to-refresh when ready.
        setThrottled(true);
      } else {
        setError("Couldn't load the feed. Check your connection and pull to refresh.");
      }
    } finally {
      setLoading(false);
    }
  }, []);

  // Brief data is keyless (weather/crypto/headlines) — never touches the Gemini quota.
  const refreshBrief = useCallback(async () => {
    try {
      const data = await loadBrief();
      setBrief(data);
      sset("brief", { date: new Date().toDateString(), data });
    } catch {}
  }, []);

  function startFeed() {
    if (!interests.length) return;
    sset("profile", { name, interests, freeText, nudges });
    setView("feed");
    if (!feed.length) loadFeed(interests, freeText, signals);
    refreshBrief();
  }

  function toggleInterest(t) {
    setInterests((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]));
  }

  function persistFeed(next) {
    sset("feed", { date: new Date().toDateString(), cards: next });
  }

  function saveCard(card) {
    if (saved.find((s) => s.topic === card.topic)) {
      setToast("Already saved");
      return;
    }
    const next = [...saved, card];
    setSaved(next);
    sset("saved", next);
    bumpStreak();
    logEngage("save", card);
    setToast("Saved ♥");
  }
  function unsave(topic) {
    const next = saved.filter((s) => s.topic !== topic);
    setSaved(next);
    sset("saved", next);
  }
  function likeMore(card) {
    const sg = { ...signals, liked: [...signals.liked, card.topic].slice(-80) };
    setSignals(sg);
    sset("signals", sg);
    logEngage("like", card);
    setToast("More like this →");
  }
  function dismiss(card) {
    const sg = { ...signals, dismissed: [...signals.dismissed, card.topic].slice(-80) };
    setSignals(sg);
    sset("signals", sg);
    logEngage("dismiss", card);
    setFeed((f) => {
      const next = f.filter((c) => c.id !== card.id);
      persistFeed(next);
      return next;
    });
  }
  const top = stack[stack.length - 1] || null;
  const newNodeId = () => "n_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
  const nodeKey = (t) => String(t || "").trim().toLowerCase();
  // Cache a resolved node by its topic so revisits within the session/day never re-generate.
  function cacheNode(n) {
    if (!n || !n.topic || !n.gist) return;
    const { id, pending, kind, ...keep } = n; // strip per-instance fields
    nodeCacheRef.current[nodeKey(n.topic)] = keep;
    sset("nodes", { date: new Date().toDateString(), map: nodeCacheRef.current });
  }
  function pushNode(node) {
    setStack((s) => [...s, node]);
  }
  function openCard(card) {
    bumpStreak();
    logEngage("tap", card);
    pushNode({ ...card, kind: "topic" });
  }
  // Open a topic/term — served from cache if seen before (pull-based, generate once).
  function openTopic(topic, category) {
    bumpStreak();
    const cached = nodeCacheRef.current[nodeKey(topic)];
    if (cached) {
      pushNode({ ...cached, kind: "topic", pending: false, id: newNodeId() }); // no regeneration
      return;
    }
    pushNode({
      kind: "topic",
      topic,
      category: category || "World",
      when_tag: "DEEPER",
      pending: true,
      id: newNodeId(),
    });
  }

  // FeedCard reports the active index (stable setter). Nudge tracking runs here.
  // No background prefetch — one batch per action keeps us under the rate limit.
  const onCardActive = useCallback((idx) => setCurrentIndex(idx), []);

  useEffect(() => {
    const card = feed[currentIndex];
    if (card?.id && !viewedRef.current.has(card.id)) {
      viewedRef.current.add(card.id);
      if (!nudgedRef.current && nudges && viewedRef.current.size >= 10) {
        nudgedRef.current = true;
        setToast("You're flying — save a few for later? ♥");
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentIndex, feed.length]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  if (!ready)
    return (
      <Shell>
        <style>{CSS}</style>
        <div className="td-boot">Today</div>
      </Shell>
    );

  if (view === "onboard")
    return (
      <Shell>
        <style>{CSS}</style>
        <Onboard
          {...{ name, setName, interests, toggle: toggleInterest, freeText, setFreeText, nudges, setNudges }}
          start={startFeed}
        />
      </Shell>
    );

  return (
    <Shell>
      <style>{CSS}</style>

      <TopBar
        streak={streak.count}
        savedCount={saved.length}
        onSaved={() => setSavedOpen(true)}
        onRefresh={() => {
          if (scrollerRef.current) scrollerRef.current.scrollTo({ top: 0 });
          viewedRef.current = new Set();
          nudgedRef.current = false;
          // Explicitly DELETE the cached feed so a fresh set is generated (passive reloads
          // still hit the cache — only this manual refresh busts it). recentTitlesRef keeps
          // excluding the just-shown topics so the new batch is genuinely different.
          sdel("feed");
          sdel("brief");
          console.log("feed cache cleared");
          loadFeed(interests, freeText, signals);
          refreshBrief();
        }}
        onEdit={() => setView("onboard")}
        loading={loading}
      />

      <div className="td-feed" ref={scrollerRef}>
        <Brief brief={brief} onOpenTopic={openTopic} />
        {feed.length === 0 && loading && <CardSkeleton />}
        {feed.length === 0 && throttled && !error && !loading && (
          <div className="td-card" style={bgStyle("World")}>
            <div className="td-vignette" />
            <div className="td-card-body td-center-msg">
              <p>Catching up, one sec…</p>
            </div>
          </div>
        )}
        {feed.length === 0 && error && (
          <div className="td-card" style={bgStyle("World")}>
            <div className="td-vignette" />
            <div className="td-card-body td-center-msg">
              <p>{error}</p>
              <button className="td-btn" onClick={() => loadFeed(interests, freeText, signals)}>
                Try again
              </button>
            </div>
          </div>
        )}

        {feed.map((c, i) => (
          <FeedCard
            key={c.id}
            index={i}
            card={c}
            saved={!!saved.find((s) => s.topic === c.topic)}
            onActive={onCardActive}
            onOpen={openCard}
            onTerm={openTopic}
            onSave={saveCard}
            onLike={likeMore}
            onDismiss={dismiss}
            onDwell={(card, ms) => logEngage("view", card, ms)}
          />
        ))}

        {feed.length > 0 && (
          <div className="td-tail">{loading ? "Loading…" : "That's your set — tap ↻ up top for a fresh batch"}</div>
        )}
      </div>

      {toast && <div className="td-toast">{toast}</div>}

      {savedOpen && (
        <SavedSheet
          saved={saved}
          onClose={() => setSavedOpen(false)}
          onOpen={(c) => {
            setSavedOpen(false);
            openCard(c);
          }}
          onRemove={unsave}
        />
      )}

      {top && (
        <NodeSheet
          key={top.id}
          node={top}
          depth={stack.length}
          interests={interests}
          isSaved={!!saved.find((s) => s.topic === top.topic)}
          onClose={() => setStack([])}
          onBack={() => setStack((s) => s.slice(0, -1))}
          onSave={saveCard}
          onPush={(topic) => openTopic(topic, top.category)}
          onResolve={(id, patch) =>
            setStack((s) => {
              const next = s.map((n) => (n.id === id ? { ...n, ...patch, pending: false } : n));
              const resolved = next.find((n) => n.id === id);
              if (resolved) cacheNode(resolved); // content-key cache for revisits
              return next;
            })
          }
        />
      )}
    </Shell>
  );
}

/* ───────────────────────── shell + chrome ───────────────────────── */
function Shell({ children }) {
  return <div className="td-root">{children}</div>;
}

function TopBar({ streak, savedCount, onSaved, onRefresh, onEdit, loading }) {
  return (
    <div className="td-top">
      <div className="td-brand">
        Today
        {streak > 0 && <span className="td-streak">{streak}🔥</span>}
      </div>
      <div className="td-top-actions">
        <button className="td-top-btn" onClick={onRefresh} aria-label="Refresh feed" title="Refresh" disabled={loading}>
          ↻
        </button>
        <button className="td-top-btn" onClick={onSaved} aria-label="Saved" title="Saved">
          ♥{savedCount > 0 ? <span className="td-badge">{savedCount}</span> : null}
        </button>
        <button className="td-top-btn" onClick={onEdit} aria-label="Edit interests" title="Edit interests">
          ⚙
        </button>
      </div>
    </div>
  );
}

/* ───────────────────────── the "Today" brief ───────────────────────── */
function fmtPrice(n) {
  if (n == null) return "—";
  if (n >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(4);
}

// The landing zone above the feed. Every tile taps into the same rabbit hole (openTopic).
function Brief({ brief, onOpenTopic }) {
  const date = new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
  const w = brief?.weather;
  const crypto = brief?.crypto || [];
  const headlines = brief?.headlines || [];

  return (
    <section className="td-brief">
      <div className="td-brief-inner">
        <div className="td-brief-head">
          <div className="td-brief-hi">Today</div>
          <div className="td-brief-date">{date}</div>
        </div>

        <div className="td-brief-label">Weather</div>
        {!brief ? (
          <div className="td-tile td-tile-empty">Loading…</div>
        ) : w ? (
          <button className="td-tile" onClick={() => onOpenTopic(`${w.label} weather and what drives it`, "Science")}>
            <span className="td-w-icon">{w.icon}</span>
            <span className="td-w-main">
              <span className="td-w-temp">{w.temp}°</span>
              <span className="td-w-sub">{w.label} · H {w.hi}° L {w.lo}°{w.fallback ? " · approx location" : ""}</span>
            </span>
            <span className="td-tile-go" aria-hidden>↗</span>
          </button>
        ) : (
          <div className="td-tile td-tile-empty">Weather unavailable</div>
        )}

        <div className="td-brief-label">Markets</div>
        <div className="td-tile-row">
          {crypto.map((c) => (
            <button
              key={c.sym}
              className="td-chip-tile"
              onClick={() => onOpenTopic(`${c.name} (${c.sym}) price and what's moving it today`, "Money")}
            >
              <span className="td-ct-name">{c.sym}</span>
              <span className="td-ct-price">${fmtPrice(c.price)}</span>
              <span className={"td-ct-chg " + ((c.change ?? 0) >= 0 ? "up" : "down")}>
                {(c.change ?? 0) >= 0 ? "▲" : "▼"} {Math.abs(c.change ?? 0).toFixed(1)}%
              </span>
            </button>
          ))}
          {brief && crypto.length === 0 && <div className="td-tile td-tile-empty">Markets unavailable</div>}
        </div>
        <div className="td-brief-note">Crypto shown (keyless). Stocks + IPOs light up with a Finnhub key.</div>

        <div className="td-brief-label">Headlines</div>
        {headlines.map((h, i) => (
          <button key={i} className="td-tile td-tile-head" onClick={() => onOpenTopic(h.title, "Tech")}>
            <span className="td-h-title">{h.title}</span>
            <span className="td-h-sub">{hostOf(h.url)}{h.points ? ` · ${h.points} pts` : ""}</span>
          </button>
        ))}
        {brief && headlines.length === 0 && <div className="td-tile td-tile-empty">Headlines unavailable</div>}

        <div className="td-brief-scroll">Swipe up for your feed ↑</div>
      </div>
    </section>
  );
}

/* ───────────────────────── feed card ───────────────────────── */
function FeedCard({ index, card, saved, onActive, onOpen, onSave, onLike, onDismiss, onDwell, onTerm }) {
  const ref = useRef(null);
  const [live, setLive] = useState(false);
  const [img, setImg] = useState(null);
  const enteredAt = useRef(0);
  const accent = catStyle(card.category).a;
  const isLive = (card.when_tag || "").toUpperCase().includes("LIVE");

  // Inline-term doors on the hook. Tapping a term opens a fresh node, not the card.
  const claimed = new Set();
  const spiceNodes = termifyText(card.spice, card.terms, (t) => onTerm(t, card.category), claimed);
  const spiceChips = (card.terms || []).filter((t) => t && !claimed.has(String(t).trim().toLowerCase()));

  // Gradient shows instantly; upgrade to a Wikipedia photo when it resolves. Never blocks.
  useEffect(() => {
    let alive = true;
    wikiImage(card.image_query || card.topic).then((u) => alive && setImg(u));
    return () => {
      alive = false;
    };
  }, [card.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      ([e]) => {
        const on = e.isIntersecting && e.intersectionRatio >= 0.6;
        setLive(on);
        if (on) {
          enteredAt.current = Date.now();
          onActive(index);
        } else if (enteredAt.current) {
          const ms = Date.now() - enteredAt.current;
          enteredAt.current = 0;
          if (ms > 400) onDwell(card, ms);
        }
      },
      { threshold: [0, 0.6, 1] }
    );
    io.observe(el);
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, card]);

  const stop = (fn) => (e) => {
    e.stopPropagation();
    fn();
  };

  return (
    <article
      ref={ref}
      className={"td-card" + (live ? " live" : "")}
      style={{ ...bgStyle(card.category), "--accent": accent }}
      onClick={() => onOpen(card)}
    >
      <div className="td-bg" />
      {img && <img className="td-photo" src={img} alt="" loading="lazy" />}
      {img && <div className="td-scrim" />}
      <div className="td-vignette" />

      <div className="td-card-top">
        <span className={"td-when" + (isLive ? " is-live" : "")}>
          {isLive && <span className="td-livedot" />}
          {card.when_tag}
        </span>
        <span className="td-cat" style={{ color: accent }}>
          {card.category}
        </span>
      </div>

      <div className="td-rail">
        <button
          className={"td-rail-btn" + (saved ? " on" : "")}
          onClick={stop(() => onSave(card))}
          aria-label={saved ? "Saved" : "Save"}
          title="Save"
        >
          {saved ? "♥" : "♡"}
        </button>
        <button className="td-rail-btn" onClick={stop(() => onLike(card))} aria-label="More like this" title="More like this">
          ↻
        </button>
        <button className="td-rail-btn" onClick={stop(() => onDismiss(card))} aria-label="Not interested" title="Not interested">
          ✕
        </button>
      </div>

      <div className="td-card-body">
        <h2 className="td-spice">{spiceNodes}</h2>
        {spiceChips.length > 0 && (
          <div className="td-term-chips">
            {spiceChips.map((t, i) => (
              <button key={i} className="td-term-chip" onClick={stop(() => onTerm(t, card.category))}>{t}</button>
            ))}
          </div>
        )}
        <button
          className="td-explore"
          onClick={stop(() => onOpen(card))}
          aria-label={`Explore: ${card.topic}`}
        >
          Explore <span aria-hidden>↗</span>
          {card.sources?.length ? <span className="td-src-count">{card.sources.length} source{card.sources.length > 1 ? "s" : ""}</span> : null}
        </button>
      </div>
    </article>
  );
}

function CardSkeleton() {
  return (
    <div className="td-card" style={bgStyle("Science")}>
      <div className="td-vignette" />
      <div className="td-card-body">
        <div className="td-skel w70" />
        <div className="td-skel w90" />
        <div className="td-skel w40" />
        <div className="td-center-msg" style={{ marginTop: 18, opacity: 0.7 }}>Searching for what's worth knowing today…</div>
      </div>
    </div>
  );
}

/* ───────────────────────── depth sheet ───────────────────────── */
function NodeSheet({ node, depth, interests, isSaved, onClose, onBack, onSave, onPush, onResolve }) {
  const [msgs, setMsgs] = useState([]); // {role, text, sources, followups}
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0); // bump to re-fire node generation (manual retry on soft 429)
  const [throttled, setThrottled] = useState(false); // soft 429 state for this node
  const [readMore, setReadMore] = useState(false); // glanceable: full paragraph is opt-in
  const [heroImg, setHeroImg] = useState(null); // Wikipedia lead image for the hero strip
  const threadRef = useRef(null);
  const accent = catStyle(node.category).a;

  // Lazily generate a "where next" node's content AND its suggestions in ONE call.
  // Runs on mount (node.pending) and again when `retry` bumps after a soft 429.
  useEffect(() => {
    if (!node.pending) return;
    let alive = true;
    (async () => {
      let rawText = "";
      try {
        setThrottled(false);
        const { text } = await callLLMSafe(
          [{ role: "user", content: nodePrompt(node.topic, interests) }],
          { useSearch: true, maxTokens: 4000 }
        );
        rawText = text || "";
        const d = asNodeObject(parseTagged(rawText, "NODE"));
        if (!alive) return;
        onResolve(node.id, {
          title: clean(d.title) || node.topic, // title from the generated content, not the stale seed
          category: d.category || node.category,
          when_tag: d.when_tag || "BACKGROUND",
          image_query: d.image_query,
          answer: clean(d.answer), // one-sentence glanceable surface
          gist: clean(d.gist),
          terms: Array.isArray(d.terms) ? d.terms.filter((t) => typeof t === "string" && t.trim()) : [],
          why_now: clean(d.why_now),
          sources: (d.sources || []).filter((s) => s && /^https?:\/\//.test(s.url || "")),
          resources: (d.resources || []).filter((r) => r && /^https?:\/\//.test(r.url || "")),
          next: Array.isArray(d.next) ? d.next : [],
          questions: Array.isArray(d.questions) ? d.questions : [],
        });
      } catch (e) {
        logModelFailure("node", rawText, e);
        if (!alive) return;
        if (isNoKey(e)) {
          // BYOK: no Gemini key configured — clear guidance, no crash.
          onResolve(node.id, { answer: "Add your Gemini API key to .env to open threads.", gist: "", next: [], questions: [], terms: [] });
        } else if (e?.quotaExhausted) {
          // Daily quota gone — no auto-retry. Resolve to a soft, clearly-not-fatal message.
          onResolve(node.id, { answer: "Out of Gemini's free quota for today — resets at midnight Pacific.", gist: "", next: [], questions: [], terms: [] });
        } else if (e?.status === 429) {
          // Per-minute limit past the bounded retries. Stay pending + soft; manual retry only.
          setThrottled(true);
        } else {
          onResolve(node.id, { answer: "Couldn't open this thread — try another.", gist: "", next: [], questions: [], terms: [] });
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [node.id, retry]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (threadRef.current) threadRef.current.scrollTop = threadRef.current.scrollHeight;
  }, [msgs, busy]);

  // Hero image: same keyless Wikipedia lookup the cards use, cached per topic. Resolves
  // after generation (image_query arrives with the resolved node); gradient shows until then.
  useEffect(() => {
    const q = node.image_query || node.title || node.topic;
    if (!q) return;
    let alive = true;
    wikiImage(q).then((u) => alive && setHeroImg(u));
    return () => {
      alive = false;
    };
  }, [node.image_query, node.topic]); // eslint-disable-line react-hooks/exhaustive-deps

  async function ask(qRaw) {
    const q = (qRaw ?? input).trim();
    if (!q || busy) return;
    setInput("");
    const history = msgs.map((m) => ({ role: m.role, content: m.text }));
    const next = [...msgs, { role: "user", text: q }];
    setMsgs([...next, { role: "assistant", text: "", sources: [], followups: [] }]);
    setBusy(true);
    try {
      const apiMsgs = [
        { role: "user", content: chatPreamble(node.topic) },
        { role: "assistant", content: `Got it. Ask me anything about ${node.topic}.` },
        ...history,
        { role: "user", content: q },
      ];
      const { text, sources } = await callLLMSafe(apiMsgs, { useSearch: true, maxTokens: 1200 });
      const { body, followups } = parseNext(text);
      setMsgs((cur) => {
        const copy = cur.slice();
        copy[copy.length - 1] = {
          role: "assistant",
          text: body || "Hmm, I came up empty. Try rephrasing.",
          sources: sources || [],
          followups,
        };
        return copy;
      });
    } catch {
      setMsgs([...next, { role: "assistant", text: "That request failed. Check your connection and ask again." }]);
    } finally {
      setBusy(false);
    }
  }

  const pending = node.pending;
  const starters =
    node.questions && node.questions.length
      ? node.questions
      : ["What is this, simply?", "Why does it matter?", "What's the catch?"];

  // Glanceable surface (one sentence) + inline-term doors. Tapping a term opens a fresh
  // node about it (onPush → openTopic, lazily generated through the shared queue + cached).
  const onTerm = onPush;
  const surfaceLine = node.answer || node.spice || firstSentence(node.gist);
  const claimed = new Set(); // terms linked once, surface before detail
  const surfaceNodes = termifyText(surfaceLine, node.terms, onTerm, claimed);
  const gistNodes = termifyText(node.gist, node.terms, onTerm, claimed);
  const termChips = (node.terms || []).filter((t) => t && !claimed.has(String(t).trim().toLowerCase()));
  const hasDetail = node.gist && node.gist.trim() && node.gist.trim() !== String(surfaceLine).trim();

  return (
    <div className="td-overlay" onClick={onClose}>
      <div className="td-sheet" style={{ "--accent": accent }} onClick={(e) => e.stopPropagation()}>
        <div className="td-sheet-grip" />
        <div className="td-sheet-head">
          {depth > 1 ? (
            <button className="td-back" onClick={onBack} aria-label="Back">‹ Back</button>
          ) : (
            <span className="td-when" style={{ color: accent }}>{node.when_tag}</span>
          )}
          <button className="td-x" onClick={onClose} aria-label="Close">✕</button>
        </div>

        {/* Hero media strip: Ken Burns Wikipedia image (or accent-gradient fallback) + scrim. */}
        <div className="td-hero">
          <div
            className={"td-hero-img" + (heroImg ? " kb" : "")}
            style={heroImg ? { backgroundImage: `url(${heroImg})` } : bgStyle(node.category)}
          />
          <div className="td-hero-scrim" />
        </div>

        <h2 className="td-sheet-h td-anim td-anim-1">{node.title || node.topic}</h2>

        {pending ? (
          <div className="td-node-skel">
            <div className="td-skel w90" />
            <div className="td-skel w70" />
            {throttled ? (
              <button className="td-readmore" style={{ marginTop: 14 }} onClick={() => { setThrottled(false); setRetry((r) => r + 1); }}>
                Catching up — tap to retry
              </button>
            ) : (
              <div className="td-center-msg" style={{ marginTop: 14, opacity: 0.7 }}>Opening the thread…</div>
            )}
          </div>
        ) : (
          <>
            {/* Glanceable surface: one-sentence answer with inline-term doors. */}
            <p className="td-answer td-anim td-anim-2">{surfaceNodes}</p>
            {termChips.length > 0 && (
              <div className="td-term-chips td-anim td-anim-3">
                {termChips.map((t, i) => (
                  <button key={i} className="td-term-chip" onClick={() => onTerm(t)}>{t}</button>
                ))}
              </div>
            )}
            {hasDetail && (
              <button className="td-readmore" onClick={() => setReadMore((o) => !o)}>
                {readMore ? "Show less" : "Read more"}
              </button>
            )}
            {readMore && hasDetail && <p className="td-gist">{gistNodes}</p>}
            {readMore && node.why_now && (
              <div className="td-whynow">
                <span className="td-whynow-tag">Why now</span> {node.why_now}
              </div>
            )}
            {readMore && node.resources?.length > 0 && (
              <div className="td-res">
                <div className="td-label">Go deeper</div>
                {node.resources.map((r, i) => {
                  const f = FORMAT[r.format] || FORMAT.read;
                  return (
                    <a key={i} className="td-res-row" href={r.url} target="_blank" rel="noreferrer">
                      <span className="td-res-icon">{f.icon}</span>
                      <span className="td-res-main">
                        <span className="td-res-title">{r.title || hostOf(r.url)}</span>
                        <span className="td-res-meta">{f.label}{r.minutes ? ` · ${r.minutes} min` : ""} · {hostOf(r.url)}</span>
                      </span>
                      <span className="td-res-go" aria-hidden>↗</span>
                    </a>
                  );
                })}
              </div>
            )}
          </>
        )}

        <div className="td-thread" ref={threadRef}>
          {msgs.length === 0 && !pending && (
            <div className="td-starters">
              <div className="td-label">Ask anything</div>
              {starters.map((q, i) => (
                <button key={i} className="td-starter" onClick={() => ask(q)}>{q}</button>
              ))}
            </div>
          )}
          {msgs.map((m, i) => {
            const typing = m.role === "assistant" && i === msgs.length - 1 && !m.text && busy;
            return (
              <div key={i} className={"td-msg " + m.role}>
                <div className={"td-bubble" + (typing ? " typing" : "")}>
                  {typing ? <><span /><span /><span /></> : m.text}
                </div>
                {m.sources && m.sources.length > 0 && (
                  <div className="td-sources">
                    {m.sources.slice(0, 5).map((s, j) => (
                      <a key={j} className="td-src" href={s.url} target="_blank" rel="noreferrer">
                        <span className="td-src-n">{j + 1}</span>{hostOf(s.url)}
                      </a>
                    ))}
                  </div>
                )}
                {m.followups && m.followups.length > 0 && (
                  <div className="td-followups">
                    {m.followups.map((f, j) => (
                      <button key={j} className="td-followup" onClick={() => ask(f)}>{f} →</button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {!pending && node.next?.length > 0 && (
          <div className="td-next td-next-demoted">
            <div className="td-label">More paths</div>
            <div className="td-next-row">
              {node.next.map((t, i) => (
                <button key={i} className="td-next-chip" onClick={() => onPush(t)}>{t} →</button>
              ))}
            </div>
          </div>
        )}

        <div className="td-composer">
          <input
            className="td-ask"
            placeholder={`Ask about ${node.topic}…`}
            aria-label={`Ask about ${node.topic}`}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && ask()}
          />
          <button className="td-btn sm" onClick={() => ask()} disabled={busy || !input.trim()}>Ask</button>
          <button className={"td-rail-btn sheet" + (isSaved ? " on" : "")} onClick={() => onSave(node)} aria-label={isSaved ? "Saved" : "Save"} title="Save">
            {isSaved ? "♥" : "♡"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ───────────────────────── saved ───────────────────────── */
function SavedSheet({ saved, onClose, onOpen, onRemove }) {
  return (
    <div className="td-overlay" onClick={onClose}>
      <div className="td-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="td-sheet-grip" />
        <div className="td-sheet-head">
          <h2 className="td-sheet-h" style={{ margin: 0 }}>Saved</h2>
          <button className="td-x" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {saved.length === 0 && <p className="td-gist" style={{ opacity: 0.7 }}>Nothing saved yet. Tap ♡ on anything worth coming back to.</p>}
        <div className="td-saved-list">
          {saved.map((c, i) => (
            <div key={i} className="td-saved-row" style={{ "--accent": catStyle(c.category).a }}>
              <button className="td-saved-main" onClick={() => onOpen(c)}>
                <span className="td-saved-cat">{c.category}</span>
                <span className="td-saved-title">{c.topic}</span>
                {c.spice && <span className="td-saved-spice">{c.spice}</span>}
              </button>
              <button className="td-rail-btn sheet" onClick={() => onRemove(c.topic)} aria-label="Remove" title="Remove">✕</button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ───────────────────────── onboarding / settings ───────────────────────── */
function Onboard({ name, setName, interests, toggle, freeText, setFreeText, nudges, setNudges, start }) {
  return (
    <div className="td-onboard">
      <div className="td-onboard-inner">
        <div className="td-eyebrow">Today</div>
        <h1 className="td-onboard-h">What are you curious about?</h1>
        <p className="td-onboard-sub">Pick a few. The feed learns the rest as you swipe, save, and dig in.</p>

        <input className="td-field" placeholder="Your name (optional)" aria-label="Your name (optional)" value={name} onChange={(e) => setName(e.target.value)} />

        <div className="td-chips">
          {INTERESTS.map((t) => {
            const on = interests.includes(t);
            return (
              <button
                key={t}
                className={"td-chip" + (on ? " on" : "")}
                style={on ? { background: catStyle(t).a, borderColor: catStyle(t).a, color: "#06070a" } : { borderColor: catStyle(t).a + "66", color: catStyle(t).a }}
                onClick={() => toggle(t)}
              >
                {t}
              </button>
            );
          })}
        </div>

        <input className="td-field" placeholder="Anything specific you want to learn about…" aria-label="Anything specific you want to learn about" value={freeText} onChange={(e) => setFreeText(e.target.value)} />

        <label className="td-toggle">
          <input type="checkbox" checked={nudges} onChange={(e) => setNudges(e.target.checked)} />
          <span>Gentle "save a few for later" nudges</span>
        </label>

        <button className="td-btn big" disabled={!interests.length} onClick={start}>
          Start scrolling
        </button>
      </div>
    </div>
  );
}

/* ───────────────────────── styles ───────────────────────── */
const CSS = `
@import url('https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600;700&family=Inter:wght@400;500;600&display=swap');

.td-root{
  --ink:#F4F6FB; --dim:#9aa3b2; --line:rgba(255,255,255,.12); --bg:#06070a;
  font-family:'Inter',system-ui,sans-serif; color:var(--ink); background:var(--bg);
  height:100dvh; height:100vh; overflow:hidden; -webkit-font-smoothing:antialiased;
  position:relative;
}
*{box-sizing:border-box;}
.td-display{font-family:'Space Grotesk','Inter',sans-serif;}
.td-boot{height:100dvh;display:flex;align-items:center;justify-content:center;font-family:'Space Grotesk',sans-serif;font-weight:700;font-size:34px;letter-spacing:-.02em;color:var(--ink);background:var(--bg);}

/* top bar */
.td-top{position:absolute;top:0;left:0;right:0;z-index:30;display:flex;align-items:center;justify-content:space-between;
  padding:14px 16px;pointer-events:none;
  background:linear-gradient(180deg, rgba(0,0,0,.55), transparent);}
.td-brand{font-family:'Space Grotesk',sans-serif;font-weight:700;font-size:19px;letter-spacing:-.01em;display:flex;align-items:center;gap:8px;text-shadow:0 1px 8px rgba(0,0,0,.4);}
.td-streak{font-size:12px;font-weight:600;background:rgba(255,255,255,.14);padding:2px 8px;border-radius:999px;backdrop-filter:blur(6px);}
.td-top-actions{display:flex;gap:8px;pointer-events:auto;}
.td-top-btn{position:relative;font:inherit;font-size:15px;width:38px;height:38px;border-radius:50%;border:1px solid var(--line);
  background:rgba(20,22,30,.5);color:var(--ink);cursor:pointer;backdrop-filter:blur(8px);transition:background .15s,transform .05s;}
.td-top-btn:hover{background:rgba(40,44,56,.7);}
.td-top-btn:active{transform:scale(.94);}
.td-top-btn:disabled{opacity:.5;}
.td-badge{position:absolute;top:-2px;right:-2px;font-size:9px;font-weight:700;background:var(--ink);color:#06070a;border-radius:999px;min-width:15px;height:15px;line-height:15px;padding:0 3px;}

/* feed */
.td-feed{height:100dvh;height:100vh;overflow-y:scroll;scroll-snap-type:y mandatory;scroll-behavior:smooth;-webkit-overflow-scrolling:touch;scrollbar-width:none;}
.td-feed::-webkit-scrollbar{display:none;}

.td-card{position:relative;height:100dvh;height:100vh;scroll-snap-align:start;scroll-snap-stop:always;overflow:hidden;
  display:flex;flex-direction:column;justify-content:flex-end;cursor:pointer;}
.td-bg{position:absolute;inset:0;background:inherit;}
.td-card.live .td-bg,.td-card.live .td-photo{animation:kenburns 18s ease-out forwards;}
@keyframes kenburns{from{transform:scale(1);}to{transform:scale(1.08);}}
.td-photo{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;}
.td-scrim{position:absolute;inset:0;background:linear-gradient(180deg, rgba(0,0,0,.25) 0%, rgba(0,0,0,.55) 55%, rgba(0,0,0,.85) 100%);}
.td-vignette{position:absolute;inset:0;background:linear-gradient(180deg, rgba(0,0,0,.28) 0%, transparent 28%, transparent 42%, rgba(0,0,0,.62) 100%);}

.td-card-top{position:absolute;top:64px;left:18px;right:18px;z-index:5;display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
.td-when{font-size:11px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;padding:5px 10px;border-radius:999px;
  background:rgba(0,0,0,.32);backdrop-filter:blur(6px);border:1px solid var(--line);display:inline-flex;align-items:center;gap:6px;color:#fff;}
.td-when.is-live{color:#fff;background:rgba(220,38,38,.32);border-color:rgba(248,113,113,.5);}
.td-livedot{width:7px;height:7px;border-radius:50%;background:#ef4444;box-shadow:0 0 0 0 rgba(239,68,68,.6);animation:pulse 1.8s infinite;}
@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(239,68,68,.5);}70%{box-shadow:0 0 0 8px rgba(239,68,68,0);}100%{box-shadow:0 0 0 0 rgba(239,68,68,0);}}
.td-cat{font-size:11px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;}

/* right action rail */
.td-rail{position:absolute;right:14px;bottom:148px;z-index:6;display:flex;flex-direction:column;gap:14px;}
.td-rail-btn{font:inherit;font-size:21px;width:48px;height:48px;border-radius:50%;border:1px solid var(--line);
  background:rgba(15,17,24,.45);color:var(--ink);cursor:pointer;backdrop-filter:blur(8px);transition:transform .12s,background .15s,color .15s;line-height:1;}
.td-rail-btn:hover{background:rgba(30,34,46,.7);}
.td-rail-btn:active{transform:scale(.88);}
.td-rail-btn.on{color:var(--accent);border-color:var(--accent);}
.td-rail-btn.sheet{width:42px;height:42px;font-size:18px;}

.td-card-body{position:relative;z-index:5;padding:0 18px 40px;}
.td-spice{font-family:'Space Grotesk',sans-serif;font-weight:700;font-size:clamp(28px,7.4vw,46px);line-height:1.08;letter-spacing:-.02em;
  margin:0 0 18px;max-width:660px;text-wrap:balance;text-shadow:0 2px 18px rgba(0,0,0,.45);}
.td-card.live .td-spice{animation:rise .5s cubic-bezier(.2,.8,.2,1) both;}
@keyframes rise{from{opacity:0;transform:translateY(16px);}to{opacity:1;transform:translateY(0);}}
.td-explore{font:inherit;font-weight:600;font-size:14px;display:inline-flex;align-items:center;gap:8px;padding:11px 18px;border-radius:999px;
  border:1px solid var(--line);background:rgba(255,255,255,.1);color:#fff;cursor:pointer;backdrop-filter:blur(8px);transition:background .15s;}
.td-explore:hover{background:rgba(255,255,255,.18);}
.td-src-count{font-weight:500;font-size:12px;color:rgba(255,255,255,.7);padding-left:8px;margin-left:4px;border-left:1px solid rgba(255,255,255,.2);}

.td-tail{scroll-snap-align:start;min-height:90px;display:flex;align-items:center;justify-content:center;color:var(--dim);font-size:13px;background:var(--bg);}
.td-center-msg{display:flex;flex-direction:column;align-items:center;gap:14px;text-align:center;color:rgba(255,255,255,.85);}
.td-skel{height:30px;border-radius:8px;background:linear-gradient(90deg,rgba(255,255,255,.08),rgba(255,255,255,.16),rgba(255,255,255,.08));background-size:200% 100%;animation:shim 1.4s infinite;margin-bottom:12px;}
.w40{width:40%;}.w70{width:70%;}.w90{width:90%;}
@keyframes shim{0%{background-position:200% 0;}100%{background-position:-200% 0;}}

/* buttons */
.td-btn{font:inherit;font-weight:600;font-size:15px;padding:12px 20px;border:none;border-radius:14px;background:var(--ink);color:#06070a;cursor:pointer;transition:opacity .15s,transform .05s;}
.td-btn:hover{opacity:.9;}
.td-btn:active{transform:translateY(1px);}
.td-btn:disabled{opacity:.4;cursor:not-allowed;}
.td-btn.sm{font-size:14px;padding:10px 16px;border-radius:12px;}
.td-btn.big{width:100%;padding:15px;font-size:16px;border-radius:16px;margin-top:6px;}

/* toast */
.td-toast{position:absolute;left:50%;bottom:34px;transform:translateX(-50%);z-index:40;
  background:rgba(20,22,30,.92);color:var(--ink);font-size:14px;font-weight:500;padding:11px 18px;border-radius:999px;
  border:1px solid var(--line);backdrop-filter:blur(10px);box-shadow:0 8px 30px rgba(0,0,0,.5);animation:rise .25s ease;}

/* overlay + sheet */
.td-overlay{position:absolute;inset:0;z-index:50;background:rgba(0,0,0,.5);backdrop-filter:blur(3px);display:flex;align-items:flex-end;justify-content:center;animation:fade .2s ease;}
@keyframes fade{from{opacity:0;}to{opacity:1;}}
.td-sheet{width:100%;max-width:620px;max-height:92dvh;max-height:92vh;background:#0c0e14;border:1px solid var(--line);border-bottom:none;border-radius:22px 22px 0 0;
  padding:10px 20px 18px;display:flex;flex-direction:column;box-shadow:0 -10px 50px rgba(0,0,0,.6);animation:up .28s cubic-bezier(.2,.8,.2,1);}
@keyframes up{from{transform:translateY(50px);opacity:.6;}to{transform:translateY(0);opacity:1;}}
.td-sheet-grip{width:38px;height:4px;border-radius:999px;background:rgba(255,255,255,.2);margin:2px auto 10px;}
.td-sheet-head{display:flex;align-items:center;justify-content:space-between;gap:12px;}
.td-x{font:inherit;font-size:15px;width:32px;height:32px;border-radius:50%;border:1px solid var(--line);background:rgba(255,255,255,.06);color:var(--dim);cursor:pointer;}
.td-x:hover{color:var(--ink);}
.td-sheet-h{font-family:'Space Grotesk',sans-serif;font-weight:700;font-size:24px;line-height:1.15;letter-spacing:-.01em;margin:10px 0 0;}
.td-sheet-spice{font-size:15px;color:var(--dim);margin:8px 0 0;font-style:italic;}

/* node-sheet hero strip (Ken Burns image + accent scrim) */
.td-hero{position:relative;height:170px;margin:12px -2px 2px;border-radius:16px;overflow:hidden;background:#0c0e14;}
.td-hero-img{position:absolute;inset:0;background-size:cover;background-position:center;transform-origin:center;will-change:transform;}
.td-hero-img.kb{animation:td-kenburns 20s ease-in-out infinite alternate;}
.td-hero-scrim{position:absolute;inset:0;background:linear-gradient(180deg,rgba(8,9,12,0) 28%,rgba(8,9,12,.9) 100%);}
.td-hero-scrim::after{content:"";position:absolute;inset:0;background:var(--accent);opacity:.14;mix-blend-mode:overlay;}
@keyframes td-kenburns{from{transform:scale(1) translate(0,0);}to{transform:scale(1.08) translate(-2%,-1.5%);}}

/* staggered entrance: title -> answer -> chips, ~80ms apart */
.td-anim{opacity:0;animation:td-rise .5s cubic-bezier(.2,.7,.2,1) forwards;}
.td-anim-1{animation-delay:0s;}
.td-anim-2{animation-delay:.08s;}
.td-anim-3{animation-delay:.16s;}
@keyframes td-rise{from{opacity:0;transform:translateY(10px);}to{opacity:1;transform:none;}}

@media (prefers-reduced-motion: reduce){
  .td-hero-img.kb{animation:none;}
  .td-anim{animation:none;opacity:1;transform:none;}
}
.td-gist{font-size:15.5px;line-height:1.6;margin:14px 0 0;color:#e7eaf2;}
.td-whynow{font-size:13px;margin:12px 0 0;color:var(--dim);}
.td-whynow-tag{color:var(--accent);font-weight:700;text-transform:uppercase;letter-spacing:.1em;font-size:10px;margin-right:6px;}

/* inline-term rabbit hole */
.td-answer{font-size:16px;line-height:1.55;margin:14px 0 0;color:#f1f3f8;font-weight:500;}
.td-term{font:inherit;color:inherit;background:transparent;border:none;padding:0;cursor:pointer;text-decoration:underline;text-decoration-color:var(--accent);text-decoration-thickness:2px;text-underline-offset:3px;transition:color .15s;}
.td-term:hover{color:var(--accent);}
.td-term-chips{display:flex;flex-wrap:wrap;gap:7px;margin-top:12px;}
.td-term-chip{font:inherit;font-size:12.5px;padding:5px 11px;border:1px solid var(--accent);border-radius:999px;background:transparent;color:var(--accent);cursor:pointer;transition:background .15s,color .15s;}
.td-term-chip:hover{background:var(--accent);color:#06070a;}
.td-readmore{font:inherit;font-size:13px;font-weight:600;margin-top:12px;padding:6px 0;border:none;background:transparent;color:var(--accent);cursor:pointer;}
.td-readmore:hover{text-decoration:underline;}
.td-next-demoted{opacity:.62;}

.td-label{font-size:10px;letter-spacing:.14em;text-transform:uppercase;font-weight:700;color:var(--dim);margin:18px 0 10px;}
.td-res-row{display:flex;align-items:center;gap:12px;padding:11px 12px;border:1px solid var(--line);border-radius:13px;background:rgba(255,255,255,.03);text-decoration:none;color:var(--ink);margin-bottom:8px;transition:border-color .15s,background .15s;}
.td-res-row:hover{border-color:var(--accent);background:rgba(255,255,255,.06);}
.td-res-icon{font-size:18px;flex:none;}
.td-res-main{display:flex;flex-direction:column;flex:1;min-width:0;}
.td-res-title{font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.td-res-meta{font-size:11.5px;color:var(--dim);margin-top:2px;}
.td-res-go{color:var(--dim);flex:none;}

.td-thread{overflow-y:auto;margin-top:4px;}
.td-starters{display:flex;flex-direction:column;gap:8px;}
.td-starter{font:inherit;font-size:14px;text-align:left;padding:11px 14px;border:1px solid var(--line);border-radius:12px;background:rgba(255,255,255,.04);color:var(--ink);cursor:pointer;transition:border-color .15s,background .15s;}
.td-starter:hover{border-color:var(--accent);background:rgba(255,255,255,.07);}
.td-msg{margin-top:14px;display:flex;flex-direction:column;}
.td-msg.user{align-items:flex-end;}
.td-bubble{font-size:15px;line-height:1.6;padding:11px 15px;border-radius:15px;max-width:88%;white-space:pre-wrap;}
.td-msg.user .td-bubble{background:var(--accent);color:#06070a;font-weight:500;border-bottom-right-radius:4px;}
.td-msg.assistant .td-bubble{background:rgba(255,255,255,.06);border:1px solid var(--line);border-bottom-left-radius:4px;}
.td-sources{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;max-width:88%;}
.td-src{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:var(--accent);text-decoration:none;background:rgba(255,255,255,.06);padding:3px 9px 3px 4px;border-radius:999px;}
.td-src:hover{text-decoration:underline;}
.td-src-n{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;border-radius:50%;background:var(--accent);color:#06070a;font-size:9px;font-weight:700;}
.td-bubble.typing{display:inline-flex;gap:4px;padding:14px 16px;}
.td-bubble.typing span{width:6px;height:6px;border-radius:50%;background:var(--dim);animation:bounce 1.2s infinite;}
.td-bubble.typing span:nth-child(2){animation-delay:.15s;}
.td-bubble.typing span:nth-child(3){animation-delay:.3s;}
@keyframes bounce{0%,60%,100%{opacity:.3;transform:translateY(0);}30%{opacity:1;transform:translateY(-3px);}}

.td-next{border-top:1px solid var(--line);margin-top:16px;padding-top:6px;}
.td-next-row{display:flex;flex-direction:column;gap:8px;}
.td-next-chip{font:inherit;font-size:14px;text-align:left;padding:10px 14px;border:1px solid var(--line);border-radius:12px;background:transparent;color:var(--ink);cursor:pointer;transition:border-color .15s,color .15s;}
.td-next-chip:hover{border-color:var(--accent);color:var(--accent);}
.td-back{font:inherit;font-size:13px;font-weight:600;border:1px solid var(--line);background:rgba(255,255,255,.06);color:var(--ink);border-radius:999px;padding:5px 12px;cursor:pointer;transition:background .15s;}
.td-back:hover{background:rgba(255,255,255,.12);}
.td-node-skel{margin-top:14px;}
.td-followups{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;max-width:90%;}
.td-followup{font:inherit;font-size:13px;text-align:left;padding:8px 12px;border:1px solid var(--accent);border-radius:999px;background:transparent;color:var(--accent);cursor:pointer;transition:background .15s,color .15s;}
.td-followup:hover{background:var(--accent);color:#06070a;}

/* brief */
.td-brief{min-height:100dvh;min-height:100vh;scroll-snap-align:start;scroll-snap-stop:always;display:flex;align-items:center;
  background:radial-gradient(120% 70% at 50% -10%, #14143a, transparent 55%), var(--bg);padding:72px 18px 44px;}
.td-brief-inner{width:100%;max-width:620px;margin:0 auto;}
.td-brief-head{margin-bottom:20px;}
.td-brief-hi{font-family:'Space Grotesk',sans-serif;font-weight:700;font-size:30px;letter-spacing:-.02em;}
.td-brief-date{color:var(--dim);font-size:14px;margin-top:2px;}
.td-brief-label{font-size:10px;letter-spacing:.14em;text-transform:uppercase;font-weight:700;color:var(--dim);margin:18px 0 9px;}
.td-tile{display:flex;align-items:center;gap:12px;width:100%;text-align:left;font:inherit;color:var(--ink);
  border:1px solid var(--line);border-radius:14px;background:rgba(255,255,255,.04);padding:13px 15px;cursor:pointer;margin-bottom:8px;transition:background .15s,border-color .15s;}
.td-tile:hover{background:rgba(255,255,255,.07);border-color:#cfc9bb33;}
.td-tile-empty{color:var(--dim);cursor:default;justify-content:center;}
.td-tile-go{margin-left:auto;color:var(--dim);}
.td-w-icon{font-size:30px;}
.td-w-main{display:flex;flex-direction:column;}
.td-w-temp{font-family:'Space Grotesk',sans-serif;font-weight:700;font-size:24px;line-height:1.1;}
.td-w-sub{font-size:13px;color:var(--dim);}
.td-tile-row{display:flex;gap:8px;flex-wrap:wrap;}
.td-chip-tile{flex:1;min-width:118px;display:flex;flex-direction:column;gap:3px;text-align:left;font:inherit;color:var(--ink);
  border:1px solid var(--line);border-radius:14px;background:rgba(255,255,255,.04);padding:12px 14px;cursor:pointer;transition:background .15s;}
.td-chip-tile:hover{background:rgba(255,255,255,.07);}
.td-ct-name{font-weight:700;font-size:13px;letter-spacing:.04em;color:var(--dim);}
.td-ct-price{font-family:'Space Grotesk',sans-serif;font-weight:600;font-size:17px;}
.td-ct-chg{font-size:12px;font-weight:600;}
.td-ct-chg.up{color:#4ADE80;}
.td-ct-chg.down{color:#F87171;}
.td-brief-note{font-size:11.5px;color:var(--dim);margin:8px 2px 0;opacity:.85;}
.td-tile-head{flex-direction:column;align-items:flex-start;gap:3px;}
.td-h-title{font-size:14.5px;font-weight:500;line-height:1.35;}
.td-h-sub{font-size:11.5px;color:var(--dim);}
.td-brief-scroll{text-align:center;color:var(--dim);font-size:12px;margin-top:26px;}

.td-composer{display:flex;gap:8px;align-items:center;margin-top:14px;padding-top:14px;border-top:1px solid var(--line);}
.td-ask{flex:1;font:inherit;font-size:15px;padding:12px 14px;border:1px solid var(--line);border-radius:13px;background:rgba(255,255,255,.04);color:var(--ink);outline:none;}
.td-ask:focus{border-color:var(--accent);}

/* saved */
.td-saved-list{overflow-y:auto;}
.td-saved-row{display:flex;align-items:stretch;gap:10px;margin-bottom:10px;}
.td-saved-main{flex:1;text-align:left;border:1px solid var(--line);border-left:3px solid var(--accent);border-radius:12px;background:rgba(255,255,255,.03);padding:12px 14px;cursor:pointer;display:flex;flex-direction:column;gap:3px;color:var(--ink);font:inherit;}
.td-saved-main:hover{background:rgba(255,255,255,.06);}
.td-saved-cat{font-size:10px;letter-spacing:.12em;text-transform:uppercase;font-weight:700;color:var(--accent);}
.td-saved-title{font-family:'Space Grotesk',sans-serif;font-weight:600;font-size:16px;}
.td-saved-spice{font-size:13px;color:var(--dim);}

/* onboard */
.td-onboard{height:100dvh;height:100vh;overflow-y:auto;display:flex;align-items:center;justify-content:center;
  background:radial-gradient(120% 80% at 50% -10%, #1e1140, transparent 55%),radial-gradient(100% 70% at 100% 110%, #06303a, transparent 55%),var(--bg);}
.td-onboard-inner{width:100%;max-width:520px;padding:40px 22px;}
.td-eyebrow{font-family:'Space Grotesk',sans-serif;font-weight:700;font-size:13px;letter-spacing:.05em;color:var(--dim);margin-bottom:14px;}
.td-onboard-h{font-family:'Space Grotesk',sans-serif;font-weight:700;font-size:32px;line-height:1.1;letter-spacing:-.02em;margin:0;}
.td-onboard-sub{color:var(--dim);font-size:15px;margin:10px 0 22px;line-height:1.5;}
.td-field{width:100%;font:inherit;font-size:15px;padding:13px 15px;margin-bottom:14px;border:1px solid var(--line);border-radius:13px;background:rgba(255,255,255,.04);color:var(--ink);outline:none;}
.td-field:focus{border-color:rgba(255,255,255,.4);}
.td-chips{display:flex;flex-wrap:wrap;gap:9px;margin:4px 0 18px;}
.td-chip{font:inherit;font-size:14px;font-weight:500;padding:9px 15px;border-radius:999px;border:1px solid;background:transparent;cursor:pointer;transition:transform .05s;}
.td-chip:active{transform:scale(.96);}
.td-toggle{display:flex;align-items:center;gap:10px;font-size:14px;color:var(--dim);margin:4px 0 20px;cursor:pointer;}
.td-toggle input{width:18px;height:18px;accent-color:#7c3aed;}

:focus-visible{outline:2px solid var(--accent,#fff);outline-offset:2px;}

@media (prefers-reduced-motion: reduce){
  .td-card.live .td-bg,.td-card.live .td-photo,.td-card.live .td-spice,.td-livedot,.td-skel,.td-bubble.typing span,.td-sheet,.td-overlay,.td-toast{animation:none !important;}
  .td-feed{scroll-behavior:auto;}
}
`;

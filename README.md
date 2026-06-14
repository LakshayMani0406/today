# Today

A local, single-page knowledge feed: a swipeable card feed with a temporal "why now"
hook on every item, an inline-term rabbit hole (tap any salient term to open a fresh
grounded node), and a keyless "today" brief (weather, markets, headlines). Built with
Vite + React. Grounded card/node generation runs through Gemini with Google Search.

## Bring your own key (BYOK)

This app ships with **no API keys**. You supply your own. The keyless brief works without
any key; the generated feed and rabbit-hole nodes need a Gemini key.

Get a free key at [aistudio.google.com](https://aistudio.google.com) -> "Get API key".
No card required. For more daily headroom you can create several keys in separate
no-billing projects and list them all (the app rotates between them and only stops when
every key's daily quota is spent).

## Run it

```bash
# 1. Node 18+ (https://nodejs.org)
node --version

# 2. Install deps
npm install

# 3. Configure your keys
cp .env.example .env
#    then edit .env and paste your own key(s):
#    GEMINI_API_KEYS=key1,key2,key3   (comma-separated, no spaces; optional multi-key)
#    GEMINI_API_KEY=your_key          (single-key fallback)

# 4. Run
npm run dev
#    open http://localhost:5173
```

If you start it without a key, the brief still renders and the feed shows
"Add your Gemini API key to .env to enable the feed" instead of crashing.

## How it's wired

- `src/App.jsx` — the feed, depth sheet, inline-term rabbit hole, cited chat.
- `src/llm.js` — provider switch (`gemini` | `claude`) + a single serial request queue
  (6s spacing) with bounded retry. Flip `PROVIDER` to switch backends.
- `src/gemini.js` / `src/claude.js` — provider adapters, both returning `{ text, sources }`.
- `vite.config.js` — dev-only server handlers that hold your keys **server-side** (never in
  the browser bundle): `/api/gemini` rotates across your `GEMINI_API_KEYS` on daily-quota
  429s; `/api/claude` is a passthrough proxy. Keys are read from `.env` (no `VITE_` prefix).

## Security

Keys live only in `.env`, which is gitignored and never committed. `.env.example` lists the
variable names with empty values. Never paste a key into source. See `.env.example`.

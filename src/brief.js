// Keyless "Today" brief data — weather (Open-Meteo), crypto (CoinGecko), headlines (Hacker News).
// All CORS-direct from the browser; none touch the Gemini quota. Stocks/IPOs (Finnhub) are a
// drop-in upgrade once a FINNHUB_API_KEY + proxy route exist.

const WMO = {
  0: ["Clear", "☀️"], 1: ["Mainly clear", "🌤️"], 2: ["Partly cloudy", "⛅"], 3: ["Overcast", "☁️"],
  45: ["Fog", "🌫️"], 48: ["Fog", "🌫️"],
  51: ["Drizzle", "🌦️"], 53: ["Drizzle", "🌦️"], 55: ["Drizzle", "🌦️"],
  61: ["Rain", "🌧️"], 63: ["Rain", "🌧️"], 65: ["Heavy rain", "🌧️"],
  71: ["Snow", "🌨️"], 73: ["Snow", "🌨️"], 75: ["Heavy snow", "🌨️"], 77: ["Snow", "🌨️"],
  80: ["Showers", "🌦️"], 81: ["Showers", "🌦️"], 82: ["Heavy showers", "⛈️"],
  85: ["Snow showers", "🌨️"], 86: ["Snow showers", "🌨️"],
  95: ["Thunderstorm", "⛈️"], 96: ["Thunderstorm", "⛈️"], 99: ["Thunderstorm", "⛈️"],
};

function geo() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude }),
      () => resolve(null),
      { timeout: 6000, maximumAge: 3600000 }
    );
  });
}

export async function getWeather() {
  const loc = (await geo()) || { lat: 40.71, lon: -74.01, fallback: true }; // default: NYC if denied
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}` +
    `&current_weather=true&daily=temperature_2m_max,temperature_2m_min` +
    `&temperature_unit=fahrenheit&timezone=auto`;
  const res = await fetch(url);
  if (!res.ok) throw new Error("weather");
  const d = await res.json();
  const cw = d.current_weather || {};
  const [label, icon] = WMO[cw.weathercode] || ["—", "🌡️"];
  return {
    temp: Math.round(cw.temperature),
    hi: Math.round(d.daily?.temperature_2m_max?.[0]),
    lo: Math.round(d.daily?.temperature_2m_min?.[0]),
    label,
    icon,
    fallback: !!loc.fallback,
  };
}

export async function getCrypto() {
  const meta = { bitcoin: ["Bitcoin", "BTC"], ethereum: ["Ethereum", "ETH"], solana: ["Solana", "SOL"] };
  const url =
    "https://api.coingecko.com/api/v3/simple/price?ids=" +
    Object.keys(meta).join(",") +
    "&vs_currencies=usd&include_24hr_change=true";
  const res = await fetch(url);
  if (!res.ok) throw new Error("crypto");
  const d = await res.json();
  return Object.entries(meta)
    .map(([id, [name, sym]]) => ({ name, sym, price: d[id]?.usd, change: d[id]?.usd_24h_change }))
    .filter((c) => c.price != null);
}

export async function getHeadlines() {
  const res = await fetch("https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=5");
  if (!res.ok) throw new Error("headlines");
  const d = await res.json();
  return (d.hits || [])
    .slice(0, 5)
    .map((h) => ({
      title: h.title,
      url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
      points: h.points,
    }))
    .filter((h) => h.title);
}

// One row failing must not kill the others.
export async function loadBrief() {
  const [w, c, h] = await Promise.allSettled([getWeather(), getCrypto(), getHeadlines()]);
  return {
    weather: w.status === "fulfilled" ? w.value : null,
    crypto: c.status === "fulfilled" ? c.value : [],
    headlines: h.status === "fulfilled" ? h.value : [],
  };
}

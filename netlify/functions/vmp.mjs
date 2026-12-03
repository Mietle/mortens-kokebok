// Oppslag hos Vinmonopolet: GET /api/vmp?ean=<strekkode> eller /api/vmp?code=<varenummer>
// Svarer med produktdetaljer (årgang, druer, lukt, smak, farge …). Svar mellomlagres i Netlify Blobs.
import { getStore } from "@netlify/blobs";

const BASE = "https://www.vinmonopolet.no/vmpws";
const UA = { "User-Agent": "Mozilla/5.0 (compatible; MortensKokebok/1.0)", Accept: "application/json" };
const DAY = 86400e3, LIMIT_PER_HOUR = 80;
const hits = new Map();
const store = () => getStore({ name: "vmp", consistency: "strong" });
// CORS: vinkjeller-appen (claude.ai) kan også slå opp her
const json = (status, obj, cache) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": cache || "no-store", "access-control-allow-origin": "*" } });
const nm = (o) => (o && o.name) || null;

async function get(url) {
  const r = await fetch(url, { headers: UA });
  if (r.status === 404) return null;
  if (!r.ok) throw Object.assign(new Error("vmp " + r.status), { status: r.status });
  return r.json();
}

function fields(d) {
  const c = d.content || {};
  const traits = Object.fromEntries((c.traits || []).map((t) => [t.name, t.formattedValue]));
  const img = (d.images || []).find((i) => i.format === "product") || (d.images || []).find((i) => i.format === "zoom") || null;
  const y = d.year && /^\d{4}$/.test(String(d.year)) ? +d.year : ((String(d.name || "").match(/\b(19|20)\d{2}\b/) || [])[0] ? +String(d.name).match(/\b(19|20)\d{2}\b/)[0] : null);
  const out = {
    code: String(d.code), vmpName: d.name || null, vintage: y, type: nm(d.main_category), country: nm(d.main_country), district: nm(d.district), sub: nm(d.sub_District),
    producer: nm(d.main_producer), color: d.color || null, smell: d.smell || null, taste: d.taste || null,
    grapes: (c.ingredients || []).map((i) => i.formattedValue).filter(Boolean).join(", ") || null,
    alcohol: traits.Alkohol || null, sugar: traits.Sukker || null, acid: traits.Syre || null,
    storage: (c.storagePotential && c.storagePotential.formattedValue) || null, style: nm(c.style), method: d.method || null, cork: d.cork || null,
    volume: (d.volume && d.volume.formattedValue) || null,
    scales: (c.characteristics || []).filter((ch) => /^\d+$/.test(String(ch.value))).map((ch) => ({ k: ch.name, v: +ch.value })),
    pairing: (c.isGoodFor || []).map((p) => p.name).filter(Boolean),
    price: (d.price && d.price.value) || null, url: d.url ? "https://www.vinmonopolet.no" + d.url : "https://www.vinmonopolet.no/p/" + d.code,
    imgUrl: img && img.url ? img.url : null,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== null && v !== "" && !(Array.isArray(v) && !v.length)));
}

async function details(code) {
  const key = "c/" + code;
  const cached = await store().get(key, { type: "json" }).catch(() => null);
  if (cached && Date.now() - cached.at < 7 * DAY) return cached.d;
  const d = await get(`${BASE}/v3/vmp/products/${code}?fields=FULL`);
  if (!d || d.errors) return null;
  const f = fields(d);
  await store().setJSON(key, { at: Date.now(), d: f }).catch(() => {});
  return f;
}

export default async (req, context) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET", "access-control-max-age": "86400" } });
  if (req.method !== "GET") return json(405, { message: "Ikke tillatt" });
  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || "x";
  const now = Date.now(), list = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
  if (list.length >= LIMIT_PER_HOUR) return json(429, { message: "Mange oppslag den siste timen. Prøv igjen litt senere." });
  list.push(now); hits.set(ip, list);
  const u = new URL(req.url);
  let code = (u.searchParams.get("code") || "").replace(/\D/g, "");
  const ean = (u.searchParams.get("ean") || "").replace(/\D/g, "");
  try {
    if (!code && ean) {
      if (ean.length < 8 || ean.length > 14) return json(400, { message: "Strekkoden ser ikke riktig ut" });
      const ek = "e/" + ean;
      const c = await store().get(ek, { type: "json" }).catch(() => null);
      if (c && (c.code || Date.now() - c.at < DAY)) code = c.code || "";
      else {
        const r = await get(`${BASE}/v2/vmp/products/barCodeSearch/${ean}`);
        code = r && r.code ? String(r.code) : "";
        await store().setJSON(ek, { at: Date.now(), code }).catch(() => {});
      }
      if (!code) return json(404, { message: "Fant ikke strekkoden hos Vinmonopolet", notFound: true });
    }
    if (!/^\d{3,10}$/.test(code)) return json(400, { message: "Mangler strekkode eller varenummer" });
    const d = await details(code);
    if (!d) return json(404, { message: "Fant ikke vinen hos Vinmonopolet", notFound: true });
    return json(200, { ...d, ...(ean ? { ean } : {}) }, "public, max-age=3600");
  } catch (e) {
    return json(502, { message: "Fikk ikke kontakt med Vinmonopolet akkurat nå. Prøv igjen om litt.", status: e.status || 0 });
  }
};

export const config = { path: "/api/vmp" };

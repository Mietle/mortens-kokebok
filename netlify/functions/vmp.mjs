// Oppslag hos Vinmonopolet: GET /api/vmp?ean=<strekkode> eller /api/vmp?code=<varenummer>
// Svarer med produktdetaljer (årgang, druer, lukt, smak, farge …). Svar mellomlagres i Netlify Blobs.
//   GET /api/vmp?stores=1                    -> alle butikkene { stores: [{id, name, addr, lat, lon}] }
//   GET /api/vmp?stock=<kode,kode…>&store=<butikk-id>  -> { store, at, stock: { <kode>: antall } }
//   GET /api/vmp?pop=1                      -> Vinmonopolets bestselgere (topp 1000 vin på flaske + sterkvin), fra salgstallene deres
//   GET /api/vmp?img=<kode>                  -> produktbildet (samme opprinnelse, så appen kan klippe det fritt)
import { getStore } from "@netlify/blobs";
import { inflateRawSync } from "node:zlib";

const BASE = "https://www.vinmonopolet.no/vmpws";
const UA = { "User-Agent": "Mozilla/5.0 (compatible; MortensKokebok/1.0)", Accept: "application/json" };
const DAY = 86400e3, LIMIT_PER_HOUR = 80, IMG_PER_HOUR = 1500;
const imgHits = new Map();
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

// Alle butikkene med åpningstider (hentes én gang i døgnet). Lista til appen sendes uten åpningstidene.
async function allStoresFull() {
  const c = await store().get("stores2", { type: "json" }).catch(() => null);
  if (c && Date.now() - c.at < DAY / 2 && new Date(c.at).toDateString() === new Date().toDateString()) return c.d;
  const r = await get(`${BASE}/v2/vmp/stores?pageSize=1000&fields=FULL`);
  const d = ((r && r.stores) || []).filter((x) => x.geoPoint && x.name).map((x) => ({ id: String(x.name), name: x.displayName || x.name, addr: (x.address && x.address.formattedAddress) || "", lat: x.geoPoint.latitude, lon: x.geoPoint.longitude,
    oh: ((x.openingHours && x.openingHours.currentOpeningList) || []).map((o) => ({ d: o.day && o.day.isoDateFormat, x: !!o.closed, o: o.hours && o.hours.openingHour, c: o.hours && o.hours.closingHour })).filter((o) => o.d) }));
  if (d.length) await store().setJSON("stores2", { at: Date.now(), d }).catch(() => {});
  else if (c) return c.d;
  return d;
}
async function allStores() { return (await allStoresFull()).map(({ oh, ...x }) => x); }
const STOCK_TTL = 3 * 3600e3;
async function stockAt(code, st) {
  const key = `s/${st.id}/${code}`;
  const c = await store().get(key, { type: "json" }).catch(() => null);
  if (c && Date.now() - c.at < STOCK_TTL) return c;
  const r = await get(`${BASE}/v2/vmp/products/${code}/stock?pageSize=10&currentPage=0&fields=BASIC&latitude=${st.lat}&longitude=${st.lon}`);
  const hit = ((r && r.stores) || []).find((x) => x.pointOfService && String(x.pointOfService.id || x.pointOfService.name) === st.id);
  const v = { at: Date.now(), n: hit && hit.stockInfo ? +hit.stockInfo.stockLevel || 0 : 0 };
  await store().setJSON(key, v).catch(() => {});
  return v;
}
async function pool(items, n, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); } })); return out; }

// ---------- bestselgere: les xlsx-fila fra vinmonopolet.no/om-oss/salgstall ----------
function unzip(buf) {
  let e = buf.length - 22; while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error("ikke zip");
  const n = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16); const files = {};
  for (let i = 0; i < n; i++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nl);
    const lnl = buf.readUInt16LE(off + 26), lxl = buf.readUInt16LE(off + 28), data = buf.subarray(off + 30 + lnl + lxl, off + 30 + lnl + lxl + csize);
    files[name] = () => (method === 8 ? inflateRawSync(data) : data).toString("utf8");
    p += 46 + nl + xl + cl;
  }
  return files;
}
const xmlTxt = (s) => s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n));
function xlsxSheets(buf) {
  const f = unzip(buf);
  const ss = f["xl/sharedStrings.xml"] ? [...f["xl/sharedStrings.xml"]().matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => xmlTxt(m[1].replace(/<rPh[\s\S]*?<\/rPh>/g, ""))) : [];
  const rels = Object.fromEntries([...f["xl/_rels/workbook.xml.rels"]().matchAll(/<Relationship [^>]*>/g)].map((m) => [/Id="([^"]+)"/.exec(m[0])[1], /Target="([^"]+)"/.exec(m[0])[1]]));
  const out = {};
  for (const m of f["xl/workbook.xml"]().matchAll(/<sheet [^>]*>/g)) {
    const name = xmlTxt(/name="([^"]+)"/.exec(m[0])[1]), rid = /r:id="([^"]+)"/.exec(m[0])[1], t = rels[rid].replace(/^\/?(xl\/)?/, "xl/");
    if (!f[t]) continue;
    out[name] = [...f[t]().matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((r) => {
      const row = [];
      for (const c of r[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = /r="([A-Z]+)\d+"/.exec(c[1]); const col = ref ? ref[1].split("").reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1 : row.length;
        const type = (/t="([^"]+)"/.exec(c[1]) || [])[1], v = c[2] ? (/<v>([\s\S]*?)<\/v>/.exec(c[2]) || [])[1] : null, is = c[2] ? /<is>([\s\S]*?)<\/is>/.exec(c[2]) : null;
        row[col] = type === "s" ? ss[+v] : type === "inlineStr" && is ? xmlTxt(is[1]) : v != null ? (isNaN(+v) ? xmlTxt(v) : +v) : null;
      }
      return row;
    });
  }
  return out;
}
const popNorm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\b(19|20)\d\d\b/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
async function bestsellers() {
  const c = await store().get("pop", { type: "json" }).catch(() => null);
  if (c && Date.now() - c.checked < DAY) return c.d;
  let d = c ? c.d : null;
  try {
    const y = new Date().getFullYear();
    for (const yr of [y, y - 1]) {
      const r = await fetch(`https://www.vinmonopolet.no/om-oss/salgstall/${yr}`, { headers: { "User-Agent": UA["User-Agent"] } }); if (!r.ok) continue;
      const html = await r.text();
      const links = [...html.matchAll(/href="(https:\/\/cdn\.sanity\.io\/[^"]+\.xlsx)"[^>]*>([\s\S]{0,200}?)<\/a>/g)].map((m) => ({ url: m[1], t: xmlTxt(m[2]).replace(/\s+/g, " ").trim() })).filter((l) => /bestselgere/i.test(l.t));
      if (!links.length) continue;
      const pick = links[links.length - 1];
      if (d && d.url === pick.url) break;
      const x = await fetch(pick.url); if (!x.ok) break;
      const sh = xlsxSheets(Buffer.from(await x.arrayBuffer())), items = {};
      let label = "";
      const take = (name, kind) => { const rows = sh[name] || []; const m = /(\d\.\s*(?:halvår|tertial|kvartal)\s*\d{4}|hele året\s*\d{4}|\d{4})/i.exec(String((rows[0] || [])[0] || "")); if (m && !label) label = m[1]; rows.forEach((r) => { if (typeof r[0] === "number" && r[1]) { const k = popNorm(r[1]); if (k && !items[k]) items[k] = [r[0], Math.round(+r[4] || 0), kind]; } }); };
      take(Object.keys(sh).find((k) => /svakvin flaske/i.test(k)) || "", "v"); take(Object.keys(sh).find((k) => /^sterkvin/i.test(k)) || "", "s");
      if (Object.keys(items).length > 50) d = { label: label || pick.t, url: pick.url, src: `https://www.vinmonopolet.no/om-oss/salgstall/${yr}`, at: new Date().toISOString(), items };
      break;
    }
  } catch (e) {}
  await store().setJSON("pop", { checked: Date.now(), d }).catch(() => {});
  return d;
}

export default async (req, context) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET", "access-control-max-age": "86400" } });
  if (req.method !== "GET") return json(405, { message: "Ikke tillatt" });
  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || "x";
  const u = new URL(req.url), isImg = !!u.searchParams.get("img"), bucket = isImg ? imgHits : hits;
  const now = Date.now(), list = (bucket.get(ip) || []).filter((t) => now - t < 3600e3);
  if (list.length >= (isImg ? IMG_PER_HOUR : LIMIT_PER_HOUR)) return json(429, { message: "Mange oppslag den siste timen. Prøv igjen litt senere." });
  list.push(now); bucket.set(ip, list);
  try {
    if (u.searchParams.get("stores")) return json(200, { stores: await allStores() }, "public, max-age=86400");
    if (u.searchParams.get("hours")) { const id = (u.searchParams.get("hours") || "").replace(/\D/g, ""); const st = (await allStoresFull()).find((x) => x.id === id); return st ? json(200, { id: st.id, name: st.name, oh: st.oh || [] }, "public, max-age=1800") : json(404, { message: "Fant ikke butikken" }); }
    if (u.searchParams.get("pop")) { const d = await bestsellers(); return d ? json(200, d, "public, max-age=21600") : json(404, { message: "Fant ikke bestselgerlista" }); }
    if (u.searchParams.get("img")) {
      const c = (u.searchParams.get("img") || "").replace(/\D/g, ""); if (!c) return json(400, { message: "Mangler varenummer" });
      // vanlig adresse først (rask), ellers via produktdetaljene
      let r = await fetch(`https://bilder.vinmonopolet.no/cache/515x515-0/${c}-1.jpg`, { headers: { "User-Agent": UA["User-Agent"] } });
      if (!r.ok) { const d = await details(c); if (!d || !d.imgUrl) return json(404, { message: "Fant ikke bildet" }); r = await fetch(d.imgUrl.replace(/\/\d+x\d+-\d+\//, "/515x515-0/"), { headers: { "User-Agent": UA["User-Agent"] } }); }
      if (!r.ok) return json(404, { message: "Fant ikke bildet" });
      return new Response(await r.arrayBuffer(), { status: 200, headers: { "content-type": r.headers.get("content-type") || "image/jpeg", "cache-control": "public, max-age=604800", "netlify-cdn-cache-control": "public, s-maxage=2592000, durable", "access-control-allow-origin": "*" } });
    }
    if (u.searchParams.get("stock")) {
      const sid = (u.searchParams.get("store") || "").replace(/\D/g, "");
      const codes = [...new Set((u.searchParams.get("stock") || "").split(",").map((x) => x.replace(/\D/g, "")).filter((x) => /^\d{3,10}$/.test(x)))].slice(0, 60);
      const st = (await allStores()).find((x) => x.id === sid);
      if (!st) return json(404, { message: "Fant ikke butikken" });
      const res = await pool(codes, 6, (c) => stockAt(c, st));
      const stock = {}; let at = 0;
      codes.forEach((c, i) => { if (res[i]) { stock[c] = res[i].n; at = Math.max(at, res[i].at); } });
      return json(200, { store: st, at: at ? new Date(at).toISOString() : null, stock }, "public, max-age=600");
    }
  } catch (e) {
    return json(502, { message: "Fikk ikke kontakt med Vinmonopolet akkurat nå. Prøv igjen om litt.", status: e.status || 0 });
  }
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

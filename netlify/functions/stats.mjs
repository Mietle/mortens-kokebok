// Anonym bruksstatistikk for Mortens Kokebok (bare Morten kan lese den).
//  POST /api/stats {dev, first, day:{d,o,r,c,s,src}}  -> lagrer én oppsummering per enhet per dag (src = hvor besøket kom fra, f.eks. «fra:matglede» eller «facebook»)
//  POST /api/stats {action:"read", token}             -> tall for de siste 30 dagene
//  POST /api/stats {action:"topics", topics:[..], m}  -> teller korte, anonyme temaer brukerne spør om («pinnekjøtt»)
//  POST /api/stats {action:"trend"}                   -> de mest spurte temaene siste 30 dager (offentlig, bare temaer med flere treff)
// Ingen navn, e-post eller IP lagres – bare en tilfeldig enhets-id som lages på telefonen.
import { getStore } from "@netlify/blobs";
import { createHash } from "node:crypto";

const EIERHASH = "14dacdf1dfad279c87050573c72e318f1e76380331d1001b17bf2cb412833379";
const store = () => getStore({ name: "stats", consistency: "strong" });
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const isOwner = (tok) => typeof tok === "string" && tok.length > 8 && createHash("sha256").update(tok).digest("hex") === EIERHASH;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SRC = /^[a-z0-9æøå:.\-]{1,48}$/;
const num = (v, max) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

async function readAll(s, prefix) {
  const { blobs } = await s.list({ prefix });
  const out = [];
  for (let i = 0; i < blobs.length; i += 40) {
    const part = await Promise.all(blobs.slice(i, i + 40).map(async (b) => ({ key: b.key, v: await s.get(b.key, { type: "json" }).catch(() => null) })));
    out.push(...part.filter((x) => x.v));
  }
  return out;
}

const TOPIC = /^[a-z0-9æøåéèüö][a-z0-9æøåéèüö \-]{1,39}$/;
const topicHits = new Map(); let trendCache = null;
async function topicTotals(s, days) {
  const from = daysAgo(days), tot = {};
  for (const { key, v } of await readAll(s, "t/")) { if (key.slice(2) < from) continue; Object.entries(v).forEach(([t, x]) => { const y = tot[t] || { k: 0, s: 0 }; y.k += x.k || 0; y.s += x.s || 0; tot[t] = y; }); }
  return tot;
}

export default async (req) => {
  if (req.method !== "POST") return json(405, { message: "Ikke tillatt" });
  const origin = req.headers.get("origin") || "", host = req.headers.get("host") || "";
  if (origin && !origin.endsWith("//" + host)) return json(403, { message: "Ikke tillatt" });
  const raw = await req.text();
  if (raw.length > 20000) return json(413, { message: "For stor" });
  let b; try { b = JSON.parse(raw); } catch (e) { return json(400, { message: "Ugyldig" }); }
  const s = store();

  if (b.action === "topics") {
    const ip = req.headers.get("x-nf-client-connection-ip") || "ukjent", now = Date.now();
    const l = (topicHits.get(ip) || []).filter((t) => now - t < 3600_000); if (l.length >= 40) return json(200, { ok: true }); l.push(now); topicHits.set(ip, l);
    const ts = [...new Set((Array.isArray(b.topics) ? b.topics : []).map((t) => String(t || "").toLowerCase().replace(/\s+/g, " ").trim()).filter((t) => TOPIC.test(t)))].slice(0, 3);
    if (!ts.length) return json(200, { ok: true });
    const m = b.m === "s" ? "s" : "k", key = `t/${daysAgo(0)}`;
    const cur = (await s.get(key, { type: "json" }).catch(() => null)) || {};
    ts.forEach((t) => { const x = cur[t] || { k: 0, s: 0 }; x[m]++; cur[t] = x; });
    const keep = Object.entries(cur).sort((a, c) => (c[1].k + c[1].s) - (a[1].k + a[1].s)).slice(0, 400);
    await s.setJSON(key, Object.fromEntries(keep));
    return json(200, { ok: true });
  }
  if (b.action === "trend") {
    if (trendCache && Date.now() - trendCache.at < 3600_000) return json(200, trendCache.d);
    const tot = await topicTotals(s, 29);
    const top = Object.entries(tot).map(([t, x]) => ({ t, n: x.k + x.s })).filter((x) => x.n >= 3).sort((a, c) => c.n - a.n).slice(0, 8).map(({ t }) => ({ t }));
    trendCache = { at: Date.now(), d: { top } }; return json(200, trendCache.d);
  }

  if (b.action !== "read") {
    const dev = String(b.dev || ""), d = b.day || {};
    if (!/^[a-z0-9]{8,32}$/.test(dev) || !DAY.test(String(d.d || ""))) return json(400, { message: "Ugyldig" });
    if (d.d < daysAgo(3) || d.d > daysAgo(-1)) return json(200, { ok: true }); // gamle eller rare datoer ignoreres
    const r = {}; Object.entries(d.r || {}).slice(0, 150).forEach(([k, v]) => { if (/^[a-z0-9]{2,40}$/i.test(k)) r[k] = num(v, 500); });
    await s.setJSON(`d/${d.d}/${dev}`, { first: DAY.test(String(b.first || "")) ? b.first : d.d, o: num(d.o, 500), c: num(d.c, 500), s: d.s ? 1 : 0, r, ...(SRC.test(String(d.src || "")) ? { src: String(d.src) } : {}) });
    return json(200, { ok: true });
  }

  if (!isOwner(b.token)) return json(401, { message: "Bare Morten kan se statistikken." });
  const from = daysAgo(29), d7 = daysAgo(6);
  const rows = (await readAll(s, "d/")).map(({ key, v }) => { const [, day, dev] = key.split("/"); return { day, dev, ...v }; });
  // rydd: slett data eldre enn 120 dager
  const old = rows.filter((x) => x.day < daysAgo(120)); await Promise.all(old.slice(0, 200).map((x) => s.delete(`d/${x.day}/${x.dev}`).catch(() => {})));
  const oldT = (await s.list({ prefix: "t/" })).blobs.filter((x) => x.key.slice(2) < daysAgo(120)); await Promise.all(oldT.slice(0, 50).map((x) => s.delete(x.key).catch(() => {})));
  const recent = rows.filter((x) => x.day >= from);
  const days = []; for (let i = 29; i >= 0; i--) days.push({ d: daysAgo(i), users: 0, opens: 0, chef: 0 });
  const byDay = Object.fromEntries(days.map((x) => [x.d, x]));
  const srcDev = {}, srcVisits = {};
  const u30 = new Set(), u7 = new Set(), news = new Set(), home = new Set(), recipes = {}, firstSeen = {};
  for (const x of rows) { if (!firstSeen[x.dev] || x.first < firstSeen[x.dev]) firstSeen[x.dev] = x.first; }
  for (const x of recent) {
    const t = byDay[x.day]; if (t) { t.users++; t.opens += x.o || 0; t.chef += x.c || 0; }
    u30.add(x.dev); if (x.day >= d7) u7.add(x.dev); if (x.s) home.add(x.dev);
    Object.entries(x.r || {}).forEach(([k, v]) => { recipes[k] = (recipes[k] || 0) + v; });
    if (x.src) { (srcDev[x.src] = srcDev[x.src] || new Set()).add(x.dev); srcVisits[x.src] = (srcVisits[x.src] || 0) + 1; }
  }
  u30.forEach((dev) => { if ((firstSeen[dev] || "") >= from) news.add(dev); });
  const allDevs = new Set(rows.map((x) => x.dev));
  const usage = (await readAll(s, "u/")).filter(({ key }) => key.split("/")[1] >= from).map(({ v }) => v);
  const tokIn = usage.reduce((a, x) => a + (x.in || 0), 0), tokOut = usage.reduce((a, x) => a + (x.out || 0), 0);
  const pin = Number(process.env.CHEF_PRICE_IN || 0), pout = Number(process.env.CHEF_PRICE_OUT || 0);
  return json(200, {
    days, users7: u7.size, users30: u30.size, usersAll: allDevs.size, new30: news.size, home30: home.size,
    opens30: days.reduce((a, x) => a + x.opens, 0),
    sources: Object.entries(srcDev).map(([src, set]) => ({ src, users: set.size, days: srcVisits[src] })).sort((a, c) => c.users - a.users || c.days - a.days).slice(0, 40),
    top: Object.entries(recipes).sort((a, c) => c[1] - a[1]).slice(0, 10).map(([id, n]) => ({ id, n })),
    topics: Object.entries(await topicTotals(s, 29)).map(([t, x]) => ({ t, k: x.k, s: x.s, n: x.k + x.s })).sort((a, c) => c.n - a.n).slice(0, 30),
    chef: { questions: days.reduce((a, x) => a + x.chef, 0), calls: usage.length, tokIn, tokOut, usd: pin || pout ? Math.round(((tokIn * pin + tokOut * pout) / 1e6) * 100) / 100 : null },
  });
};

export const config = { path: "/api/stats" };

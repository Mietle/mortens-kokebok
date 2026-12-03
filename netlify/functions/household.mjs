// Husstand: flere telefoner og PC-er deler alt innhold i webappen (Netlify Blobs).
//  POST /api/household {action, ...}
//   create {name, device}                  -> { hid, did, tok, name }
//   peek   {code}                          -> { name, devices }
//   join   {code, device}                  -> { hid, did, tok, name }
//   pull   {hid, did, tok, since}          -> { rev, entries:{path:{v,r}}, devices, name, invite }
//   push   {hid, did, tok, entries:{path:{v, base}}} -> { rev, applied:{path:{r, v?}}, conflicts:{path:{v,r}} }
//   invite {hid, did, tok}                 -> { code, exp }
//   remove {hid, did, tok, target}         -> { ok }     (target = egen did betyr «forlat»)
//   rename {hid, did, tok, name}           -> { ok }
// Hver enhet har en egen tilfeldig nøkkel (bare hashen lagres). Invitasjonskoder gjelder i 24 timer.
import { getStore } from "@netlify/blobs";
import { createHash, randomBytes, randomInt } from "node:crypto";

const MAX_BODY = 5_500_000;
const CODE_TTL = 24 * 3600 * 1000;
const WORDS = ["LAKS", "TACO", "PASTA", "SUPPE", "KAKE", "EPLE", "PIZZA", "CHILI", "SALAT", "BIFF", "TORSK", "REKE", "BOLLE", "VAFFEL", "PAELLA", "RISOTTO", "LASAGNE", "OMELETT", "GULASJ", "KARRI", "FONDUE", "TAPAS", "SUSHI", "PESTO", "TRYFFEL", "SALSA", "KANEL", "VANILJE", "KRINGLE", "LEFSE"];
const hits = new Map();
const store = () => getStore({ name: "household", consistency: "strong" });
const images = () => getStore({ name: "images", consistency: "strong" });
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const str = (v, n) => String(v == null ? "" : v).slice(0, n);
const rnd = (n) => randomBytes(n).toString("hex");

function limited(key, max) {
  const now = Date.now(), h = (hits.get(key) || []).filter((t) => now - t < 3600e3);
  h.push(now); hits.set(key, h); return h.length > max;
}
const cleanCode = (c) => str(c, 30).toUpperCase().replace(/[^A-Z0-9]/g, "");
const devName = (d) => str(d && d.name, 40).trim() || "Enhet";

async function readH(hid) {
  if (!/^[0-9a-f]{20}$/.test(hid || "")) return null;
  const res = await store().getWithMetadata("h/" + hid, { type: "json" });
  return res && res.data ? { h: res.data, etag: res.etag } : null;
}
// Skriv husstanden trygt: prøv på nytt hvis en annen enhet skrev samtidig.
async function update(hid, fn) {
  for (let i = 0; i < 6; i++) {
    const cur = await readH(hid); if (!cur) return null;
    const out = await fn(cur.h); if (out && out.__abort) return out;
    const res = await store().setJSON("h/" + hid, cur.h, cur.etag ? { onlyIfMatch: cur.etag } : {});
    if (!res || res.modified !== false) return out || {};
    await new Promise((r) => setTimeout(r, 60 + Math.random() * 140));
  }
  throw Object.assign(new Error("busy"), { status: 503 });
}
function auth(h, did, tok) { const d = h.devices && h.devices[did]; return !!(d && tok && d.th === sha(tok)); }
// Hovedbruker = enheten som har vært med lengst (den som opprettet husstanden, så lenge den er med).
const adminOf = (h) => Object.entries(h.devices || {}).sort((a, b) => (a[1].added || 0) - (b[1].added || 0))[0]?.[0] || "";
// Hva de andre i husstanden kan gjøre. Alt er på til hovedbrukeren skrur noe av.
const RIGHTS = ["wines", "wedit", "places", "recipes", "lists", "invite"];
const cleanRights = (r) => Object.fromEntries(RIGHTS.filter((k) => r && r[k] === false).map((k) => [k, false]));
const devList = (h) => Object.entries(h.devices || {}).map(([id, d]) => ({ id, name: d.name, added: d.added, seen: d.seen || d.added }));

// Bilder sendt som data-URL legges i bildelageret og erstattes med en adresse.
async function keepImages(v, budget) {
  if (typeof v === "string") {
    const m = v.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
    if (!m) return v;
    const buf = Buffer.from(m[2], "base64");
    if (buf.length > 2_500_000) return "";
    if (budget.n++ > 200) return v;
    const key = "i" + Date.now().toString(36) + rnd(3);
    await images().set(key, buf, { metadata: { type: m[1] } });
    budget.changed = true;
    return "/api/img/" + key;
  }
  if (Array.isArray(v)) { const out = []; for (const x of v) out.push(await keepImages(x, budget)); return out; }
  if (v && typeof v === "object") { const out = {}; for (const [k, x] of Object.entries(v)) out[k] = await keepImages(x, budget); return out; }
  return v;
}
async function newCode(hid) {
  for (let i = 0; i < 8; i++) {
    const code = WORDS[randomInt(WORDS.length)] + "-" + String(randomInt(1000, 10000));
    const key = "c/" + cleanCode(code), ex = await store().get(key, { type: "json" });
    if (ex && ex.exp > Date.now()) continue;
    const exp = Date.now() + CODE_TTL;
    await store().setJSON(key, { hid, exp });
    return { code, exp };
  }
  throw new Error("kode");
}
async function codeLookup(code) {
  const c = cleanCode(code); if (c.length < 6) return null;
  const x = await store().get("c/" + c, { type: "json" });
  return x && x.exp > Date.now() ? x : null;
}
function addDevice(h, device) {
  const did = "d" + rnd(6), tok = rnd(24), now = Date.now();
  h.devices = h.devices || {};
  h.devices[did] = { name: devName(device), th: sha(tok), added: now, seen: now };
  return { did, tok };
}

export default async (req, context) => {
  if (req.method !== "POST") return json(405, { message: "Ikke tillatt" });
  const origin = req.headers.get("origin") || "", host = req.headers.get("host") || "";
  if (origin && !origin.endsWith("//" + host)) return json(403, { message: "Ikke tillatt" });
  const raw = await req.text();
  if (raw.length > MAX_BODY) return json(413, { message: "For mye data på én gang" });
  let b; try { b = JSON.parse(raw); } catch (e) { return json(400, { message: "Ugyldig forespørsel" }); }
  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || "x";
  const a = b.action;
  try {
    if (a === "create") {
      if (limited("c:" + ip, 10)) return json(429, { message: "For mange forsøk. Prøv igjen om en time." });
      const name = str(b.name, 50).trim() || "Husstanden";
      const hid = rnd(10), h = { name, rev: 0, created: Date.now(), entries: {}, devices: {} };
      const { did, tok } = addDevice(h, b.device);
      await store().setJSON("h/" + hid, h);
      return json(200, { hid, did, tok, name, rev: 0 });
    }
    if (a === "peek" || a === "join") {
      if (limited("j:" + ip, 30)) return json(429, { message: "For mange forsøk. Vent litt og prøv igjen." });
      const c = await codeLookup(b.code);
      if (!c) return json(404, { message: "Fant ingen husstand med den koden. Sjekk koden, eller be om en ny – koder gjelder i 24 timer." });
      if (a === "peek") { const cur = await readH(c.hid); if (!cur) return json(404, { message: "Husstanden finnes ikke lenger" }); return json(200, { name: cur.h.name, devices: devList(cur.h).length }); }
      let got = null;
      const out = await update(c.hid, (h) => { if (Object.keys(h.devices || {}).length >= 30) return { __abort: true, full: true }; got = addDevice(h, b.device); return { name: h.name }; });
      if (!out) return json(404, { message: "Husstanden finnes ikke lenger" });
      if (out.full) return json(409, { message: "Husstanden har nådd maks antall enheter (30)" });
      return json(200, { hid: c.hid, did: got.did, tok: got.tok, name: out.name });
    }
    const cur = await readH(b.hid);
    if (!cur) return json(404, { message: "Husstanden finnes ikke lenger", gone: true });
    if (!auth(cur.h, b.did, b.tok)) return json(403, { message: "Denne enheten er ikke lenger med i husstanden", gone: true });
    if (a === "pull") {
      const since = +b.since || 0, h = cur.h, entries = {};
      for (const [p, e] of Object.entries(h.entries || {})) if (e.r > since) entries[p] = { v: e.v === undefined ? null : e.v, r: e.r, by: e.by };
      const d = h.devices[b.did];
      if (!d.seen || Date.now() - d.seen > 10 * 60e3) await update(b.hid, (x) => { if (x.devices[b.did]) x.devices[b.did].seen = Date.now(); }).catch(() => {});
      const inv = h.invite && h.invite.exp > Date.now() ? h.invite : null;
      return json(200, { rev: h.rev, entries, devices: devList(h), name: h.name, invite: inv, rights: cleanRights(h.rights), admin: adminOf(h) });
    }
    if (a === "push") {
      const inc = b.entries && typeof b.entries === "object" ? b.entries : {};
      const paths = Object.keys(inc).filter((p) => typeof p === "string" && p.length < 200).slice(0, 2000);
      // bilder lagres først (utenfor låsen)
      const budget = { n: 0 }, vals = {};
      for (const p of paths) { budget.changed = false; vals[p] = await keepImages(inc[p] && inc[p].v, budget); if (budget.changed) vals[p + "\u0000img"] = 1; }
      const applied = {}, conflicts = {};
      const out = await update(b.hid, (h) => {
        h.entries = h.entries || {};
        for (const k of Object.keys(applied)) delete applied[k];
        for (const k of Object.keys(conflicts)) delete conflicts[k];
        let rev = h.rev || 0;
        for (const p of paths) {
          const e = h.entries[p], base = +(inc[p] && inc[p].base) || 0;
          if (e && e.r > base) { conflicts[p] = { v: e.v === undefined ? null : e.v, r: e.r }; continue; }
          rev++;
          h.entries[p] = { v: vals[p] === undefined ? null : vals[p], r: rev, by: b.did };
          applied[p] = vals[p + "\u0000img"] ? { r: rev, v: vals[p] } : { r: rev };
        }
        h.rev = rev; if (h.devices[b.did]) h.devices[b.did].seen = Date.now();
        return { rev };
      });
      return json(200, { rev: out.rev, applied, conflicts });
    }
    const isAdmin = adminOf(cur.h) === b.did, rights = cleanRights(cur.h.rights);
    if (a === "rights") {
      if (!isAdmin) return json(403, { message: "Bare hovedbrukeren kan endre hva husstanden kan gjøre" });
      const r = cleanRights(b.rights);
      await update(b.hid, (h) => { h.rights = r; });
      return json(200, { ok: true, rights: r });
    }
    if ((a === "invite" || (a === "remove" && str(b.target, 20) !== b.did)) && !isAdmin && rights.invite === false) return json(403, { message: "Bare hovedbrukeren kan invitere og fjerne enheter i denne husstanden" });
    if (a === "remove" && !isAdmin && str(b.target, 20) === adminOf(cur.h)) return json(403, { message: "Hovedbrukerens enhet kan bare fjernes fra den enheten selv" });
    if (a === "invite") {
      const inv = await newCode(b.hid);
      await update(b.hid, (h) => { h.invite = inv; });
      return json(200, inv);
    }
    if (a === "remove") {
      const t = str(b.target, 20);
      await update(b.hid, (h) => { delete h.devices[t]; });
      return json(200, { ok: true });
    }
    if (a === "devname") {
      const name = devName(b.device);
      await update(b.hid, (h) => { if (h.devices[b.did]) h.devices[b.did].name = name; });
      return json(200, { ok: true, name });
    }
    if (a === "rename") {
      const name = str(b.name, 50).trim(); if (!name) return json(400, { message: "Navnet mangler" });
      await update(b.hid, (h) => { h.name = name; });
      return json(200, { ok: true });
    }
    return json(400, { message: "Ukjent handling" });
  } catch (e) {
    return json(e.status || 500, { message: e.status === 503 ? "Mange endringer samtidig – prøver igjen" : "Noe gikk galt" });
  }
};

export const config = { path: "/api/household" };

import { getStore } from "@netlify/blobs";
import { createHash } from "node:crypto";
// Engelske oppskrifter (språkbryter NO/EN).
//  GET  /api/tr                         -> { tr }  alle ferdige oversettelser (alle kan lese)
//  POST /api/tr { id }                  -> { tr }  oversetter én oppskrift første gang noen åpner den på engelsk, og lagrer svaret
//  POST /api/tr { id, token, force }    -> bare Morten (eierkoden): oversett på nytt
// Oversettelsen lagres med en «hash» av den norske teksten. Endres oppskriften, oversettes den på nytt neste gang.
// API-nøkkelen ligger i Netlify (ANTHROPIC_API_KEY) og vises aldri i appen.

const EIERHASH = "14dacdf1dfad279c87050573c72e318f1e76380331d1001b17bf2cb412833379";
const MODEL = process.env.TR_MODEL || process.env.CHEF_MODEL_QUICK || "claude-haiku-5-5";
const NEW_PER_HOUR = Number(process.env.TR_LIMIT_PER_HOUR || 60); // nye oversettelser per bruker (IP) per time
const hits = new Map();

const store = () => getStore({ name: "tr", consistency: "strong" });
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const isOwner = (tok) => typeof tok === "string" && tok.length > 8 && createHash("sha256").update(tok).digest("hex") === EIERHASH;

// samme regler som i appen (trPairs / trHash), så hashene blir like
const trPairs = (a) => (a || []).map((x) => (Array.isArray(x) ? [x[0], x[1]] : [x.k, x.t]));
function trHash(r) {
  const s = JSON.stringify({ title: String(r.title || ""), ingredients: trPairs(r.ingredients), steps: trPairs(r.steps), tips: (r.tips || []).map(String), tid: String(r.tid || ""), porsjoner: String(r.porsjoner || "") });
  let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36);
}

// Finn oppskriften: grunnboka (recipes.json) eller publiserte nye/endrede oppskrifter (Blobs)
async function findRecipe(id, req) {
  try {
    const all = await getStore({ name: "recipes", consistency: "strong" }).get("all", { type: "json" });
    const d = all && all.docs && all.docs[id];
    if (d && !d.deleted && d.title) return d;
  } catch (e) {}
  try {
    const book = await (await fetch(new URL("/recipes.json", req.url))).json();
    for (const s of book.sections || []) for (const r of s.recipes || []) if (r.id === id) return r;
  } catch (e) {}
  return null;
}

const PROMPT = (r) => `Translate this Norwegian home-cooking recipe into natural, friendly English for an international reader living in Norway.
Rules: return the SAME JSON structure – "ingredients" and "steps" must have exactly the same number of entries, each [type, text] with the type ("H" sub-heading, "I" ingredient, "S" step) unchanged. Keep link tokens like [[opp4]] exactly. Keep metric units; ss → tbsp, ts → tsp, dl → ml (2 dl → 200 ml), fedd → cloves. Keep the quantity first in each ingredient. Norwegian dishes/products without a good English name: keep the word and explain once in parentheses, e.g. "rømme (Norwegian sour cream)". Translate "tid" and "porsjoner" too. The recipe is written in first person by Morten – keep his personal voice.
Input: ${JSON.stringify({ title: r.title, ingredients: trPairs(r.ingredients), steps: trPairs(r.steps), tips: r.tips || [], tid: r.tid || "", porsjoner: r.porsjoner || "" })}
Answer with JSON only: {"title": "...", "ingredients": [[...]], "steps": [[...]], "tips": ["..."], "tid": "...", "porsjoner": "..."}`;

const pair = (x) => Array.isArray(x) && x.length >= 2 && ["H", "I", "S"].includes(x[0]) && typeof x[1] === "string";

export default async (req, context) => {
  if (req.method === "GET") {
    const [tr, ui] = await Promise.all([store().get("all", { type: "json" }).catch(() => null), store().get("ui", { type: "json" }).catch(() => null)]);
    return json(200, { tr: tr || {}, ui: ui || {} });
  }
  if (req.method !== "POST") return json(405, { message: "Ikke tillatt" });
  const origin = req.headers.get("origin") || "", host = req.headers.get("host") || "";
  if (origin && !origin.endsWith("//" + host)) return json(403, { message: "Ikke tillatt" });
  let body; try { body = JSON.parse((await req.text()).slice(0, 40000)); } catch (e) { return json(400, { message: "Ugyldig forespørsel" }); }
  if (Array.isArray(body.ui)) return ui(body.ui, req, context);
  const id = String(body.id || "").slice(0, 60);
  if (!/^[\w-]+$/.test(id)) return json(400, { message: "Ukjent oppskrift" });

  const r = await findRecipe(id, req);
  if (!r) return json(404, { message: "Fant ikke oppskriften" });
  const h = trHash(r);
  const all = (await store().get("all", { type: "json" }).catch(() => null)) || {};
  const force = !!body.force && isOwner(body.token);
  if (all[id] && all[id].h === h && !force) return json(200, { tr: all[id] });

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return json(503, { message: "Oversetteren er ikke satt opp (mangler API-nøkkel)." });
  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || "ukjent";
  const now = Date.now(), list = (hits.get(ip) || []).filter((t) => now - t < 3600_000);
  if (list.length >= NEW_PER_HOUR && !force) return json(429, { message: "Mange oversettelser på kort tid – prøv igjen litt senere." });
  list.push(now); hits.set(ip, list);

  let out;
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 8000, messages: [{ role: "user", content: PROMPT(r) }] }),
    });
    if (!res.ok) return json(502, { message: "Oversettelsen feilet (" + res.status + ")" });
    const j = await res.json();
    const text = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
    const m = text.match(/\{[\s\S]*\}/);
    out = JSON.parse(m ? m[0] : text);
  } catch (e) { return json(502, { message: "Oversettelsen feilet – prøv igjen." }); }

  const ok = out && Array.isArray(out.ingredients) && out.ingredients.length === (r.ingredients || []).length && out.ingredients.every(pair)
    && Array.isArray(out.steps) && out.steps.length === (r.steps || []).length && out.steps.every(pair);
  if (!ok) return json(502, { message: "Oversettelsen hadde feil form – prøv igjen." });
  const tr = {
    h, title: String(out.title || r.title).slice(0, 200),
    ingredients: out.ingredients.map((x) => [x[0], String(x[1]).slice(0, 600)]),
    steps: out.steps.map((x) => [x[0], String(x[1]).slice(0, 1200)]),
    tips: (Array.isArray(out.tips) ? out.tips : []).slice(0, 20).map((t) => String(t).slice(0, 800)),
    tid: String(out.tid || r.tid || "").slice(0, 60), porsjoner: String(out.porsjoner || r.porsjoner || "").slice(0, 40),
  };
  // les på nytt rett før lagring, så samtidige oversettelser ikke overskriver hverandre
  const fresh = (await store().get("all", { type: "json" }).catch(() => null)) || {};
  fresh[id] = tr;
  await store().setJSON("all", fresh);
  return json(200, { tr });
};

// Knapper, menyer og meldinger i appen: korte tekster oversettes én gang og deles av alle
async function ui(list, req, context) {
  const want = [...new Set(list.filter((t) => typeof t === "string").map((t) => t.trim()).filter((t) => t.length > 1 && t.length < 400))].slice(0, 60);
  const map = (await store().get("ui", { type: "json" }).catch(() => null)) || {};
  const out = {}, missing = [];
  want.forEach((t) => (map[t] ? (out[t] = map[t]) : missing.push(t)));
  if (!missing.length) return json(200, { ui: out });
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return json(200, { ui: out });
  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || "ukjent";
  const now = Date.now(), lst = (hits.get(ip) || []).filter((t) => now - t < 3600_000);
  if (lst.length >= NEW_PER_HOUR * 2) return json(200, { ui: out });
  lst.push(now); hits.set(ip, lst);
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 6000, messages: [{ role: "user", content: `Translate these Norwegian user-interface strings from a cookbook and wine-cellar app into short, natural English. Keep emojis, numbers, punctuation, wine names, dish names and proper nouns. Keep the same tone (friendly, personal – the app owner is Morten). If a string is already English, a name or a wine/product name, return it unchanged. Answer with JSON only: an object mapping each original string exactly to its English translation.\n${JSON.stringify(missing)}` }] }),
    });
    if (res.ok) {
      const j = await res.json(); const text = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
      const m = text.match(/\{[\s\S]*\}/); const got = JSON.parse(m ? m[0] : text);
      const fresh = (await store().get("ui", { type: "json" }).catch(() => null)) || {};
      missing.forEach((t) => { const v = got && got[t]; if (typeof v === "string" && v.trim() && v.length < 800) { out[t] = v; fresh[t] = v; } });
      await store().setJSON("ui", fresh);
    }
  } catch (e) {}
  return json(200, { ui: out });
}

export const config = { path: "/api/tr" };

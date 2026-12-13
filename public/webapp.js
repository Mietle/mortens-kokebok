// Mortens Kokebok – webapp-kobling. Gir appen «Spør Morten» via /api/chef (Netlify-funksjon med API-nøkkelen).
(function () {
  window.MK_WEBAPP = true;
  document.documentElement.classList.add("webapp");
  const API = "/api/chef";
  const err = (code, message, text) => Object.assign(new Error(message || code), { code, text });

  const blobToB64 = (b) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.onerror = rej; r.readAsDataURL(b); });

  async function toMessages(input, images) {
    let msgs = typeof input === "string" ? [{ role: "user", content: input }] : input.map((m) => ({ role: m.role, content: m.content }));
    if (images && images.length) {
      const last = msgs[msgs.length - 1];
      const blocks = [];
      for (const im of images) blocks.push({ type: "image", source: { type: "base64", media_type: im.type || "image/jpeg", data: await blobToB64(im) } });
      blocks.push({ type: "text", text: String(last.content) });
      last.content = blocks;
    }
    return msgs;
  }

  // Svarene strømmes (server-sent events fra Claude via /api/chef) og settes sammen her til samme form som et vanlig svar.
  async function readStream(r, onDelta) {
    const rd = r.body.getReader(), dec = new TextDecoder(); let buf = "", stop = null; const blocks = [];
    const handle = (ev) => {
      // blokkene tas vare på nøyaktig slik Claude sendte dem (også tankeblokker med signatur), så de kan sendes tilbake uendret etter et verktøykall
      if (ev.type === "content_block_start") { const b = { ...(ev.content_block || { type: "text", text: "" }) }; if (b.type === "tool_use") { b._json = ""; b.input = {}; } blocks[ev.index] = b; }
      else if (ev.type === "content_block_delta") { const b = blocks[ev.index]; const d = ev.delta || {}; if (!b) return;
        if (d.type === "text_delta") { b.text = (b.text || "") + d.text; if (onDelta) onDelta(d.text); }
        else if (d.type === "input_json_delta") b._json += d.partial_json || "";
        else if (d.type === "thinking_delta") b.thinking = (b.thinking || "") + (d.thinking || "");
        else if (d.type === "signature_delta") b.signature = (b.signature || "") + (d.signature || "");
        else if (d.type === "citations_delta" && d.citation) (b.citations = b.citations || []).push(d.citation); }
      else if (ev.type === "content_block_stop") { const b = blocks[ev.index]; if (b && b.type === "tool_use") { try { b.input = b._json ? JSON.parse(b._json) : {}; } catch (e) { b.input = {}; } delete b._json; } }
      else if (ev.type === "message_delta") { if (ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason; }
      else if (ev.type === "error") throw err("failed", "feil", /overload/i.test(JSON.stringify(ev)) ? "Morten er opptatt akkurat nå. Prøv igjen om litt." : "Noe gikk galt underveis. Prøv igjen.");
    };
    for (;;) {
      const { done, value } = await rd.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf("\n\n")) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); const line = chunk.split("\n").find((l) => l.startsWith("data:")); if (!line) continue; let ev; try { ev = JSON.parse(line.slice(5)); } catch (e) { continue; } handle(ev); }
    }
    if (!stop) throw err("failed", "avbrutt", "Svaret ble avbrutt. Prøv igjen.");
    return { content: blocks.filter(Boolean), stop_reason: stop };
  }

  async function call(body, signal, onDelta) {
    let r;
    try { r = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, stream: true }), signal }); }
    catch (e) { if (e && e.name === "AbortError") throw e; throw err("network", "Ingen nettforbindelse", "Fikk ikke kontakt. Sjekk nettet og prøv igjen."); }
    if (r.ok && /event-stream/.test(r.headers.get("content-type") || "") && r.body) {
      try { return await readStream(r, onDelta); } catch (e) { if (e && e.name === "AbortError") throw e; if (e && e.code) throw e; throw err("network", "brudd", "Forbindelsen ble brutt. Prøv igjen."); }
    }
    let j = null; try { j = await r.json(); } catch (e) {}
    if (!j && (r.status === 502 || r.status === 504)) throw err("timeout", "tidsavbrudd", "Svaret tok for lang tid. Prøv igjen.");
    if (r.status === 429) throw err("rate_limited", "rate", (j && j.message) || "Morten trenger en liten pause. Prøv igjen litt senere.");
    if (!r.ok || !j) throw err("failed", "feil", (j && j.message) || "Noe gikk galt. Prøv å spørre på nytt.");
    return j;
  }

  async function sample(input, opts = {}) {
    const tools = opts.tools || [];
    const defs = tools.map((t) => ({ name: t.name, description: t.description || "", input_schema: t.inputSchema || { type: "object", properties: {} } }));
    let messages = await toMessages(input, opts.images);
    let text = "";
    for (let round = 0; round < 6; round++) {
      const prev = text; let live = "";
      const onDelta = opts.onText ? (d) => { live += d; try { opts.onText({ text: prev ? prev + "\n\n" + live : live, delta: d }); } catch (e) {} } : null;
      const res = await call({ messages, tools: defs, tier: opts.modelTier || "default", system: opts.system || "", ...(opts.maxTokens ? { max: opts.maxTokens } : {}), ...(opts.purpose === "learn" ? { purpose: "learn" } : {}) }, opts.signal, onDelta);
      const blocks = res.content || [];
      const said = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
      if (said) { text = text ? text + "\n\n" + said : said; if (opts.onText) try { opts.onText({ text, delta: said }); } catch (e) {} }
      const uses = blocks.filter((b) => b.type === "tool_use");
      if (res.stop_reason !== "tool_use" || !uses.length) return { text, truncated: res.stop_reason === "max_tokens" };
      // tomme tekstbiter (bare mellomrom) avvises av Claude hvis de sendes tilbake
      messages = messages.concat([{ role: "assistant", content: blocks.filter((b) => !(b.type === "text" && !String(b.text || "").trim())) }]);
      const results = [];
      for (const u of uses) {
        const t = tools.find((x) => x.name === u.name);
        let out, isErr = false;
        try { out = t ? await t.execute(u.input || {}) : "Ukjent verktøy"; } catch (e) { out = String((e && e.message) || e); isErr = true; }
        results.push({ type: "tool_result", tool_use_id: u.id, content: typeof out === "string" ? out : JSON.stringify(out ?? null), is_error: isErr });
      }
      messages.push({ role: "user", content: results });
    }
    return { text, truncated: true };
  }
  sample.json = async (input, opts = {}) => {
    const system = "Svar KUN med gyldig JSON, uten forklaring og uten ```-blokker.";
    const r = await sample(input, { ...opts, tools: [], system });
    if (r.truncated) throw err("truncated", "kuttet", "Svaret ble for langt. Prøv igjen.");
    const t = r.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
    const m = t.match(/[\[{][\s\S]*[\]}]/);
    try { return JSON.parse(m ? m[0] : t); } catch (e) { throw err("bad_json", "Ugyldig svar", "Fikk et uventet svar. Prøv igjen."); }
  };
  sample.limits = async () => ({ images: true });

  // Bare «sample» finnes i webappen. Alt annet (konto, felles database …) er null, og appen lagrer på enheten.
  // Stemmestyring med nettleserens talegjenkjenning (der den finnes, f.eks. Safari og Chrome).
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  function dictation() {
    if (!SR) return null;
    let rec = null, want = false; const F = [], P = [], St = [];
    const emit = (arr, x) => arr.forEach((f) => { try { f(x); } catch (e) {} });
    const make = () => {
      rec = new SR(); rec.lang = "nb-NO"; rec.continuous = true; rec.interimResults = true;
      rec.onresult = (e) => { for (let i = e.resultIndex; i < e.results.length; i++) { const r = e.results[i], t = r[0].transcript; if (r.isFinal) emit(F, { text: t.trim() }); else emit(P, { text: t }); } };
      rec.onerror = (e) => { if (e.error === "not-allowed" || e.error === "service-not-allowed") want = false; };
      rec.onend = () => { if (want) { try { rec.start(); return; } catch (e) {} } want = false; emit(St, { state: "idle", reason: "stopped" }); };
    };
    return {
      start: async () => { make(); want = true; rec.start(); emit(St, { state: "listening" }); },
      stop: async () => { want = false; try { rec && rec.stop(); } catch (e) {} },
      onFinal: (f) => F.push(f), onPartial: (f) => P.push(f), onState: (f) => St.push(f),
    };
  }
  const DICT = dictation();
  window.claude = { use: async (name) => (name === "sample" ? sample : name === "dictation" ? DICT : null) };

  if ("serviceWorker" in navigator) window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
})();

// ---------- Husstand: alt innhold synkroniseres mellom telefoner og PC-er (/api/household) ----------
(function () {
  const API = "/api/household", ST = "mk-husstand";
  // localStorage-nøkler som deles, og hvordan de deles opp i biter («stier»)
  const KEYS = [
    { k: "mortens-kokebok-v1", p: "s", mode: "fields" },
    { k: "mortens-kokebok-mine", p: "m", mode: "map" },
    { k: "kokebok-vinkjeller", p: "v", mode: "map2" },
    { k: "kokebok-menykort", p: "k", mode: "whole" },
    { k: "mk-kjoleskap", p: "f", mode: "whole" },
    { k: "kokebok-sett", p: "seen", mode: "whole" },
    { k: "mk-listmode", p: "lm", mode: "raw" },
    { k: "mk-hh-eierkjeller", p: "ok", mode: "raw" },
    { k: "mk-personer", p: "u", mode: "map" }, // personlige ting (Sommelierens nivå og notatbok), én bit per person
  ];
  const BYKEY = Object.fromEntries(KEYS.map((x) => [x.k, x]));
  const LWW = (p) => p.startsWith("m/") || p.startsWith("v/");
  const store = window.localStorage, origSet = Storage.prototype.setItem, origRemove = Storage.prototype.removeItem;
  const J = (x) => (x === undefined ? "∅" : JSON.stringify(x));
  const hash = (x) => { const s = J(x); let h1 = 0xdeadbeef, h2 = 0x41c6ce57; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); } h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909); h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909); return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36) + ":" + s.length; };
  const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);
  const keyOf = (x) => (isObj(x) ? (x.rid != null ? "r:" + x.rid : x.id != null ? "i:" + x.id : x.t != null ? "t:" + x.t : null) : null);
  const eq = (a, b) => J(a) === J(b);
  // Tre-veis sammenslåing: base = sist synkronisert, a = denne enheten, b = de andre.
  function merge3(base, a, b) {
    if (eq(a, b)) return a;
    if (base !== undefined && eq(a, base)) return b;
    if (base !== undefined && eq(b, base)) return a;
    if (a === undefined || a === null) return b;
    if (b === undefined || b === null) return a;
    if (Array.isArray(a) && Array.isArray(b)) {
      const bs = Array.isArray(base) ? base : [];
      if ([...a, ...b, ...bs].every((x) => keyOf(x) !== null)) {
        const m = (arr) => new Map(arr.map((x) => [keyOf(x), x])); const A = m(a), B = m(b), Bs = m(bs);
        const out = []; for (const k of [...B.keys(), ...[...A.keys()].filter((k) => !B.has(k))]) { const r = merge3(Bs.get(k), A.get(k), B.get(k)); if (r !== undefined && r !== null) out.push(r); }
        return out;
      }
      const sa = new Set(a.map(J)), sb = new Set(b.map(J)), sbs = new Set(bs.map(J));
      const out = b.filter((x) => !(sbs.has(J(x)) && !sa.has(J(x))));
      a.forEach((x) => { if (!sb.has(J(x)) && !sbs.has(J(x))) out.push(x); });
      return out;
    }
    if (isObj(a) && isObj(b)) {
      const bo = isObj(base) ? base : {}, out = {};
      for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) { const r = merge3(bo[k], a[k], b[k]); if (r !== undefined) out[k] = r; }
      return out;
    }
    return a;
  }

  let st = null; try { st = JSON.parse(store.getItem(ST) || "null"); } catch (e) {}
  const persist = () => { try { if (st) origSet.call(store, ST, JSON.stringify(st)); else origRemove.call(store, ST); } catch (e) {} };
  const listeners = new Set();
  const info = { status: st ? "idle" : "off", lastOk: 0, error: "" };
  const emit = (ev) => listeners.forEach((f) => { try { f(ev || {}); } catch (e) {} });

  function snapshot() {
    const out = {};
    for (const c of KEYS) {
      let raw = null; try { raw = store.getItem(c.k); } catch (e) {}
      if (raw == null) continue;
      if (c.mode === "raw") { out[c.p] = raw; continue; }
      let v; try { v = JSON.parse(raw); } catch (e) { continue; }
      if (c.mode === "whole") { if (v != null) out[c.p] = v; }
      else if (c.mode === "fields" || c.mode === "map") { if (isObj(v)) for (const [f, x] of Object.entries(v)) if (x !== undefined && x !== null) out[c.p + "/" + f] = x; }
      else if (c.mode === "map2") { if (isObj(v)) for (const [sub, m] of Object.entries(v)) if (isObj(m)) for (const [id, x] of Object.entries(m)) if (x != null) out[c.p + "/" + sub + "/" + id] = x; }
    }
    return out;
  }
  function writeBack(snap, touched) {
    const keys = new Set([...touched].map((p) => KEYS.find((c) => p === c.p || p.startsWith(c.p + "/"))).filter(Boolean));
    for (const c of keys) {
      let val;
      if (c.mode === "raw" || c.mode === "whole") { const v = snap[c.p]; if (v == null) { try { origRemove.call(store, c.k); } catch (e) {} continue; } val = c.mode === "raw" ? String(v) : JSON.stringify(v); }
      else if (c.mode === "fields" || c.mode === "map") { const o = {}; for (const [p, v] of Object.entries(snap)) if (p.startsWith(c.p + "/") && v != null) o[p.slice(c.p.length + 1)] = v; val = JSON.stringify(o); }
      else { const o = { wines: {}, wish: {} }; for (const [p, v] of Object.entries(snap)) if (p.startsWith(c.p + "/") && v != null) { const [, sub, ...id] = p.split("/"); (o[sub] = o[sub] || {})[id.join("/")] = v; } val = JSON.stringify(o); }
      try { origSet.call(store, c.k, val); } catch (e) {}
    }
  }
  async function api(action, extra) {
    const body = JSON.stringify({ action, ...(st ? { hid: st.hid, did: st.did, tok: st.tok } : {}), ...extra });
    const r = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body, cache: "no-store" });
    let j = null; try { j = await r.json(); } catch (e) {}
    if (!r.ok) throw Object.assign(new Error((j && j.message) || "Noe gikk galt"), { status: r.status, gone: !!(j && j.gone) });
    return j || {};
  }
  function gone(msg) { st = null; persist(); info.status = "off"; emit({ type: "gone", message: msg || "Denne enheten er ikke lenger med i husstanden." }); }

  let busy = null, again = false;
  async function cycle(kind) {
    if (!st) return;
    if (busy) { again = true; return busy; }
    busy = (async () => {
      try {
        info.status = "syncing"; emit({ type: "status" });
        const changedFromRemote = await pull();
        await push();
        info.status = "ok"; info.lastOk = Date.now(); info.error = "";
        emit({ type: "status" });
        if (changedFromRemote.size) { try { window.MKReloadLocal && window.MKReloadLocal({ by: [...changedFromRemote.by] }); } catch (e) {} emit({ type: "data", by: [...changedFromRemote.by], first: changedFromRemote.first }); }
      } catch (e) {
        if (e && e.gone) gone(e.message);
        else { info.status = navigator.onLine === false ? "offline" : "error"; info.error = (e && e.message) || ""; emit({ type: "status" }); }
      }
    })();
    await busy; busy = null;
    if (again) { again = false; return cycle(); }
  }
  async function pull() {
    const res = await api("pull", { since: st.rev || 0 });
    const oldR = JSON.stringify([st.rights || {}, st.admin || ""]);
    st.name = res.name; st.devices = res.devices || []; st.invite = res.invite || null; st.rights = res.rights || {}; st.admin = res.admin || "";
    if (JSON.stringify([st.rights, st.admin]) !== oldR) { persist(); emit({ type: "rights" }); }
    const snap = snapshot(), touched = new Set(), by = new Set(); const first = !st.rev;
    for (const [p, e] of Object.entries(res.entries || {})) {
      const b = st.base[p];
      if (b && b.r >= e.r) continue;
      const local = snap[p], remote = e.v === null ? undefined : e.v;
      const localSame = b ? hash(local) === b.h : local === undefined;
      let next;
      if (localSame) next = remote;
      else if (LWW(p) && b) next = local;
      else next = merge3(b ? b.v : undefined, local, remote);
      if (!eq(next, local)) { if (next === undefined) delete snap[p]; else snap[p] = next; touched.add(p); if (e.by && e.by !== st.did) by.add(e.by); }
      st.base[p] = { r: e.r, h: hash(remote), ...(LWW(p) ? {} : { v: remote }) };
    }
    if (touched.size) writeBack(snap, touched);
    st.rev = Math.max(st.rev || 0, res.rev || 0); persist();
    return { size: touched.size, by, first };
  }
  async function push() {
    for (let round = 0; round < 4; round++) {
      const snap = snapshot(), entries = {};
      for (const p of new Set([...Object.keys(snap), ...Object.keys(st.base)])) {
        const v = snap[p], b = st.base[p];
        if (b ? hash(v) === b.h : v === undefined) continue;
        entries[p] = { v: v === undefined ? null : v, base: b ? b.r : 0 };
      }
      const paths = Object.keys(entries); if (!paths.length) return;
      // del opp store forsendelser (bilder)
      let batch = {}, size = 0; const batches = [];
      for (const p of paths) { const s = J(entries[p]).length; if (size + s > 3_500_000 && Object.keys(batch).length) { batches.push(batch); batch = {}; size = 0; } batch[p] = entries[p]; size += s; }
      batches.push(batch);
      const touched = new Set(); const snap2 = snapshot();
      for (const bt of batches) {
        const res = await api("push", { entries: bt });
        for (const [p, a] of Object.entries(res.applied || {})) {
          let v = bt[p].v === null ? undefined : bt[p].v;
          if ("v" in a) { v = a.v === null ? undefined : a.v; if (eq(snap2[p], bt[p].v === null ? undefined : bt[p].v)) { if (v === undefined) delete snap2[p]; else snap2[p] = v; touched.add(p); } }
          st.base[p] = { r: a.r, h: hash(v), ...(LWW(p) ? {} : { v }) };
        }
        for (const [p, c] of Object.entries(res.conflicts || {})) {
          const remote = c.v === null ? undefined : c.v, local = snap2[p], b = st.base[p];
          const next = LWW(p) && b ? local : merge3(b ? b.v : undefined, local, remote);
          if (!eq(next, local)) { if (next === undefined) delete snap2[p]; else snap2[p] = next; touched.add(p); }
          st.base[p] = { r: c.r, h: hash(remote), ...(LWW(p) ? {} : { v: remote }) };
        }
      }
      if (touched.size) { writeBack(snap2, touched); try { window.MKReloadLocal && window.MKReloadLocal({}); } catch (e) {} }
      persist();
    }
  }

  // Lagre-kroken: når appen lagrer noe som deles, sendes det til de andre.
  let tPush = null;
  Storage.prototype.setItem = function (k, v) { origSet.call(this, k, v); if (this === store && st && BYKEY[k]) { clearTimeout(tPush); tPush = setTimeout(() => cycle("push"), 900); } };
  Storage.prototype.removeItem = function (k) { origRemove.call(this, k); if (this === store && st && BYKEY[k]) { clearTimeout(tPush); tPush = setTimeout(() => cycle("push"), 900); } };
  let tPoll = null;
  const poll = () => { clearTimeout(tPoll); if (!st) return; tPoll = setTimeout(async () => { if (document.visibilityState === "visible") await cycle("poll"); poll(); }, 8000); };
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && st) { cycle("focus"); poll(); } });
  window.addEventListener("online", () => st && cycle("online"));
  window.addEventListener("pageshow", () => st && cycle("show"));

  const ua = navigator.userAgent || "";
  const devKind = () => /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? "iPad" : /iPhone/.test(ua) ? "iPhone" : /Android/.test(ua) ? (/Mobile/.test(ua) ? "Android-mobil" : "Android-nettbrett") : /Windows/.test(ua) ? "PC" : /Macintosh/.test(ua) ? "Mac" : "PC";
  const devLabel = (person) => (person ? person.trim() + " – " : "") + devKind();
  function start(res, person) {
    st = { hid: res.hid, did: res.did, tok: res.tok, name: res.name, person: person || "", rev: 0, base: {}, devices: [], invite: null, joined: Date.now() };
    persist(); info.status = "idle";
    try { origSet.call(store, "kokebok-velkommen", "1"); origSet.call(store, "kokebok-oppsatt", "1"); } catch (e) {}
  }
  window.MKHH = {
    get: () => (st ? { hid: st.hid, name: st.name, did: st.did, person: st.person, devices: st.devices || [], rights: st.rights || {}, admin: st.admin || "", isAdmin: !st.admin || st.admin === st.did, invite: st.invite && st.invite.exp > Date.now() ? st.invite : null, status: info.status, lastOk: info.lastOk, error: info.error } : null),
    on: (f) => { listeners.add(f); return () => listeners.delete(f); },
    devKind,
    async create(name, person) { const r = await api("create", { name, device: { name: devLabel(person) } }); start(r, person); await cycle("create"); await this.invite(); poll(); return this.get(); },
    peek: (code) => api("peek", { code }),
    async join(code, person) { const r = await api("join", { code, device: { name: devLabel(person) } }); start(r, person); await cycle("join"); poll(); return this.get(); },
    async invite() { const r = await api("invite"); st.invite = r; persist(); emit({ type: "status" }); return r; },
    async remove(did) { await api("remove", { target: did }); if (did === st.did) { gone(""); return; } await cycle("remove"); },
    async leave() { try { await api("remove", { target: st.did }); } catch (e) {} st = null; persist(); info.status = "off"; emit({ type: "status" }); },
    async rename(name) { await api("rename", { name }); await cycle("rename"); },
    async setMyName(person) { await api("devname", { device: { name: devLabel(person) } }); st.person = person; persist(); await cycle("devname"); },
    async setRights(rights) { const r = await api("rights", { rights }); st.rights = r.rights || {}; persist(); emit({ type: "rights" }); return st.rights; },
    sync: () => cycle("manual"),
    _merge3: merge3,
  };
  if (st) { setTimeout(() => cycle("start"), 600); poll(); }
})();

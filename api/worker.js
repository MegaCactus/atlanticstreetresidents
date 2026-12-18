import { EmailMessage } from "cloudflare:email";

// 355 Atlantic Street residents API (asr-api)
// Bindings: DB (KV: photos, rate limits, the signing key, and a mirror of the records), SQL (D1, optional: the
// records, written with compare-and-swap so two emails that arrive together can't erase each other), EMAIL (send_email).
// Vars: OWNER_EMAIL, FROM_EMAIL, SITE_ORIGIN, API_ORIGIN, TRUSTED_SENDERS, ADMIN_USER, ADMIN_HASH, IMPORT_KEY,
// ALERTS (optional: "on" turns on email alerts to subscribers; see alertsOn).
// Cron trigger (hourly): ends water/heat outages that never got a restoration email, and sends "still out?" check-ins.
// Routes: api.atlanticstreetresidents.com (everything in route() below), plus a few paths on the site's own address
// that this Worker answers instead of GitHub Pages: /entry/*, /archive*, /water-interruptions*, /sitemap.xml,
// /index.html* and, optionally, / (see sitePages).

const CATS = ["water","hvac","elev","win","fire","amen","garage","pm","clean","you","other"];
const ORIGINS = ["https://atlanticstreetresidents.com","http://atlanticstreetresidents.com","https://www.atlanticstreetresidents.com","http://www.atlanticstreetresidents.com","http://localhost:8125"];

export default {
  async fetch(request, env, ctx) {
    // The site's own address reaches this Worker on a few routes; those requests are a separate matter (sitePages)
    if (isSiteHost(request, env)) return sitePages(request, env, ctx);
    try { await migrate(env, ctx); } catch (e) { console.log("migration failed: " + (e && e.message)); }
    try {
      // HEAD is GET without the body, for what anyone may read: feed readers, calendar apps and link checkers ask
      // this way before they fetch, and a 404 here makes them give up on the feed
      const head = request.method === "HEAD" && HEAD_OK.test(new URL(request.url).pathname);
      const res = guard(await route(head ? new Request(request.url, { method: "GET", headers: request.headers }) : request, env, ctx));
      // After anything that can change the public record, look at what changed (search engines, email alerts)
      if (request.method === "POST" && /^\/(admin\/act|a|s|g)\/?$/.test(new URL(request.url).pathname) && ctx && ctx.waitUntil) ctx.waitUntil(announce(env, ctx).catch(e => console.log("announce failed: " + (e && e.message))));
      return head ? new Response(null, { status: res.status, headers: res.headers }) : res;
    }
    catch (e) { return json({ ok: false, error: String(e && e.message || e) }, 500, request); }
  },
  async email(message, env, ctx) {
    try { await migrate(env, ctx); } catch (e) { console.log("migration failed: " + (e && e.message)); }
    try { await ingestEmail(message, env, ctx); }
    catch (e) { console.log("ingest failed: " + (e && e.message) + " " + (e && e.stack)); }
    try { await message.forward(env.OWNER_EMAIL); } catch (e) { console.log("forward failed: " + (e && e.message)); }
    try { await announce(env, ctx); } catch (e) { console.log("announce failed: " + (e && e.message)); }
  },
  async scheduled(event, env, ctx) {
    try { await migrate(env, ctx); } catch (e) { console.log("migration failed: " + (e && e.message)); }
    await runSchedule(env, ctx, true);
    try { await announce(env, ctx); } catch (e) { console.log("announce failed: " + (e && e.message)); }
  }
};

// ---------- helpers ----------
const HEAD_OK = /^\/(incidents\/?|calendar\.ics|feed\.xml|img\/[^/]+)?$/;
// Headers every answer from the API's own address carries. Nothing here may be shown inside another site's frame
// (the review page and the pages behind the links in the owner's emails act on a click), no browser may guess a
// file type, and the pages with a signed link in their address never pass that address on to another site.
// (Not "no-referrer": under it a browser sends "Origin: null" with the review page's own requests, and
// fromOwnPage below could no longer tell them from a stranger's.)
function guard(res) {
  try {
    const h = res.headers, page = /^text\/html/i.test(h.get("Content-Type") || "");
    h.set("X-Content-Type-Options", "nosniff");
    if (page) {
      h.set("X-Frame-Options", "DENY");
      h.set("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      h.set("Referrer-Policy", "same-origin");
      h.set("X-Robots-Tag", "noindex");
    }
  } catch (e) { /* a response whose headers can't be changed goes out as it is */ }
  return res;
}
// A change asked of the review page must come from the review page itself. The sign-in cookie is already kept from
// other sites' requests (SameSite=Lax); this is the second lock, for a browser that does not honour that.
function fromOwnPage(request) {
  // Browsers say where a request comes from in a header no page can set; where they do, that settles it
  const s = request.headers.get("Sec-Fetch-Site");
  if (s) return s === "same-origin" || s === "none";
  const o = request.headers.get("Origin");
  if (!o) return true;
  try { return o === new URL(request.url).origin; } catch (e) { return false; }
}
function cors(request) {
  const o = request.headers.get("Origin") || "";
  const allow = ORIGINS.includes(o) ? o : ORIGINS[0];
  return { "Access-Control-Allow-Origin": allow, "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type,X-Import-Key", "Vary": "Origin" };
}
function json(obj, status, request, extra) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, request ? cors(request) : {}, extra || {}) });
}
function html(body, status, extra) {
  return new Response(body, { status: status || 200, headers: Object.assign({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }, extra || {}) });
}
function esc(s) { s = String(s == null ? "" : s); return /[&<>"]/.test(s) ? s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;") : s; }   // most text has nothing to escape
function id() { return Date.now().toString(36) + "-" + crypto.randomUUID().slice(0, 8); }
function todayNY(date) {
  const d = date || new Date();
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const g = k => p.find(x => x.type === k).value;
  return g("year") + "-" + g("month") + "-" + g("day");
}
function hourNY(date) {
  return parseInt(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(date || new Date()), 10);
}
function b64url(buf) { return btoa(String.fromCharCode.apply(null, new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function unb64url(s) { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }

async function getKey(env) {
  let hex = await env.DB.get("sys:key");
  if (!hex) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    hex = Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
    await env.DB.put("sys:key", hex);
  }
  return crypto.subtle.importKey("raw", unhex(hex), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
function unhex(h) { const a = new Uint8Array(h.length / 2); for (let i = 0; i < a.length; i++) a[i] = parseInt(h.substr(i * 2, 2), 16); return a; }
async function sign(env, payload) {
  const key = await getKey(env);
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return body + "." + sig;
}
async function verify(env, token) {
  if (!token || token.indexOf(".") < 0) return null;
  const [body, sig] = token.split(".");
  try {
    const key = await getKey(env);
    const ok = await crypto.subtle.verify("HMAC", key, unb64url(sig), new TextEncoder().encode(body));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(unb64url(body)));
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch (e) { return null; }
}

async function sendMail(env, subject, text) {
  if (!env.EMAIL || !env.OWNER_EMAIL) return;
  subject = subject.replace(/[\r\n]/g, " ");
  try { await env.EMAIL.send({ from: env.FROM_EMAIL, to: env.OWNER_EMAIL, subject: subject, text: text }); return; }
  catch (e) { console.log("email service send failed, trying legacy: " + (e && e.message)); }
  const raw = "From: 355 Atlantic tracker <" + env.FROM_EMAIL + ">\r\nTo: " + env.OWNER_EMAIL + "\r\nSubject: " + subject + "\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n" + text;
  await env.EMAIL.send(new EmailMessage(env.FROM_EMAIL, env.OWNER_EMAIL, raw));
}
// A signed link for the owner's emails (check-ins, publish-anyway)
async function link(env, path, payload, days) {
  return env.API_ORIGIN + path + "?t=" + encodeURIComponent(await sign(env, Object.assign({ exp: Date.now() + (days || 30) * 86400000 }, payload)));
}

// ---------- dates ----------
function daysBetween(a, b) { return Math.round((Date.parse(String(b).slice(0, 10) + "T12:00:00Z") - Date.parse(String(a).slice(0, 10) + "T12:00:00Z")) / 86400000); }
function addDays(d, n) { const t = Date.parse(String(d).slice(0, 10) + "T12:00:00Z"); return isNaN(t) ? "" : new Date(t + n * 86400000).toISOString().slice(0, 10); }
function validDate(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) && !isNaN(Date.parse(v + "T12:00:00Z")) && new Date(v + "T12:00:00Z").toISOString().slice(0, 10) === v; }
// End-date guard: an end before the start is never stored (it would hide the entry from the calendar)
function guardEnd(item) {
  if (!item) return item;
  const e = String(item.e || "").replace(/^~/, "");
  if (e && item.d && /^\d{4}-\d{2}-\d{2}$/.test(String(item.d)) && e < item.d) item.e = "";
  return item;
}
function hoursLabel(ms) {
  if (!(ms > 0)) return "";
  const h = ms / 3600000;
  if (h < 0.75) return "≈" + Math.max(5, Math.round(h * 60 / 5) * 5) + " min";
  if (h < 20) return "≈" + (h < 3 ? Math.round(h * 2) / 2 : Math.round(h)) + " h";
  const d = Math.round(h / 24);
  return "≈" + d + " day" + (d === 1 ? "" : "s");
}

// ---------- storage: D1 documents with compare-and-swap; KV keeps a mirror (and is the store when D1 isn't bound) ----------
// Every change to pub / pend / rej / held / sys goes through mutateDoc: read the row and its version, apply the change,
// and write only if the version hasn't moved; otherwise read again and re-apply.
let STORE_READY = false;
function docDefault(name) { return name === "pub" ? { incidents: [], reports: [] } : name === "sys" ? {} : []; }
async function ensureStore(env) {
  if (!env.SQL || STORE_READY) return;
  await env.SQL.prepare("CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, body TEXT NOT NULL, ver INTEGER NOT NULL DEFAULT 0, at TEXT)").run();
  const row = await env.SQL.prepare("SELECT COUNT(*) AS n FROM docs").first();
  if (!row || !row.n) {
    const now = new Date().toISOString();
    for (const name of ["pub", "pend", "rej", "held", "sys"]) {
      const v = await env.DB.get(name);
      await env.SQL.prepare("INSERT OR IGNORE INTO docs (id, body, ver, at) VALUES (?, ?, 0, ?)").bind(name, v || JSON.stringify(docDefault(name)), now).run();
    }
  }
  STORE_READY = true;
}
async function getDoc(env, name) {
  if (env.SQL) {
    await ensureStore(env);
    const r = await env.SQL.prepare("SELECT body, ver FROM docs WHERE id = ?").bind(name).first();
    if (r) { try { return { body: fixShape(name, JSON.parse(r.body)), ver: r.ver }; } catch (e) { return { body: docDefault(name), ver: r.ver }; } }
    return { body: docDefault(name), ver: -1 };
  }
  const v = await env.DB.get(name, "json");
  return { body: fixShape(name, v), ver: 0 };
}
function fixShape(name, v) {
  if (name === "pub") { v = v && typeof v === "object" && !Array.isArray(v) ? v : {}; if (!Array.isArray(v.incidents)) v.incidents = []; if (!Array.isArray(v.reports)) v.reports = []; return v; }
  if (name === "sys") return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  return Array.isArray(v) ? v : [];
}
async function readDoc(env, name) { return (await getDoc(env, name)).body; }
// fn(body) may run more than once, so it must only change body (or return a replacement) and never send mail.
// Return false from fn to skip the write.
async function mutateDoc(env, name, fn, ctx) {
  for (let i = 0; i < 12; i++) {
    const { body, ver } = await getDoc(env, name);
    const before = name === "pub" ? pubMarks(body) : null;
    const out = await fn(body);
    if (out === false) return body;
    const next = out === undefined || out === true ? body : out;
    if (before) stampPub(next, before, nyDate());
    const text = JSON.stringify(next);
    if (!env.SQL) { await env.DB.put(name, text); return next; }
    const now = new Date().toISOString();
    const res = ver < 0
      ? await env.SQL.prepare("INSERT OR IGNORE INTO docs (id, body, ver, at) VALUES (?, ?, 1, ?)").bind(name, text, now).run()
      : await env.SQL.prepare("UPDATE docs SET body = ?, ver = ver + 1, at = ? WHERE id = ? AND ver = ?").bind(text, now, name, ver).run();
    if (res && res.meta && res.meta.changes === 1) {
      const mirror = env.DB.put(name, text).catch(e => console.log("mirror failed: " + (e && e.message)));
      if (ctx && ctx.waitUntil) ctx.waitUntil(mirror); else await mirror;
      return next;
    }
    await new Promise(r => setTimeout(r, 25 + Math.random() * 90 * (i + 1)));
  }
  throw new Error("The record is busy; try again.");
}
async function readListDoc(env, name) { const v = await readDoc(env, name); return Array.isArray(v) ? v : []; }
// When an entry reached the site and when it last changed. The site's pages state these dates (a line on the entry's
// page, the page's data for search engines, the sitemap), so they have to be the real ones and never the day the
// incident happened. Every write to the public record passes through mutateDoc, which compares each entry before and
// after: a new entry gets pd (published) and a changed one md (modified), as New York calendar dates. Entries from
// before these were kept carry neither, and their pages then give no such date at all (see pageDates).
function pubSig(x) { return JSON.stringify([x.s, x.title, x.x, x.text, x.d, x.e, x.status, x.confirmed, x.w, x.where, x.c, x.cat, x.t, x.dur, x.stack, x.img, x.updates]); }
function pubMarks(pub) { const m = {}; for (const x of (pub.incidents || []).concat(pub.reports || [])) if (x && x.id) m[x.id] = pubSig(x); return m; }
function stampPub(pub, before, today) {
  for (const x of (pub.incidents || []).concat(pub.reports || [])) {
    if (!x || !x.id) continue;
    const was = before[x.id];
    if (was === undefined) { if (/^b\d+$/.test(x.id)) x.md = today; else if (!x.pd) x.pd = today; }   // an archived row brought into the live record was published long ago: for it this is a change
    else if (was !== pubSig(x)) x.md = today;
  }
}
// The archived rows (data/incidents.json on the site) all went up with the first copy of that file on 3 September
// 2026, and two of them were corrected the next day; the file's history in the site's repository shows both. A row
// added to that file later has to carry its own pd, or its page gives no date.
const BASE_ROWS = 176, BASE_PUBLISHED = "2026-09-03", BASE_CHANGED = { b169: "2026-09-04", b175: "2026-09-04" };
function pageDates(x, rid, isBase) {
  let pd = validDate(x.pd) ? x.pd : "", md = validDate(x.md) ? x.md : "";
  const m = /^b(\d+)$/.exec(rid);
  if (m && +m[1] < BASE_ROWS) { if (!pd) pd = BASE_PUBLISHED; if (!md && isBase) md = BASE_CHANGED[rid] || ""; }
  if (pd && md && md <= pd) md = "";
  return { pd: pd, md: md };
}
function findAnywhere(pub, itemId) {
  return (pub.incidents || []).find(x => x.id === itemId) || (pub.reports || []).find(x => x.id === itemId) || null;
}

// ---------- routing ----------
async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });

  if (path === "/") return json({ ok: true, service: "355 Atlantic residents API" }, 200, request);
  if (path === "/incidents" && request.method === "GET") return publicRecord(request, env, ctx);
  if (path.startsWith("/img/") && request.method === "GET") return serveImage(url, path, env);
  if (path === "/calendar.ics" && request.method === "GET") return feedIcs(env);
  if (path === "/feed.xml" && request.method === "GET") return feedRss(env);
  if (path === "/submit" && request.method === "POST") return submit(request, env, ctx);
  if (path === "/confirm" && request.method === "POST") return confirmTap(request, env, ctx);
  if (path === "/alerts" && request.method === "POST") return alertsSignup(request, env, ctx);
  if ((path === "/alerts/confirm" || path === "/alerts/stop") && (request.method === "GET" || request.method === "POST")) return alertsLink(url, env, request, ctx, path === "/alerts/stop");
  if (path === "/a" && (request.method === "GET" || request.method === "POST")) return actFromLink(url, env, request, ctx);
  if (path === "/s" && (request.method === "GET" || request.method === "POST")) return statusLink(url, env, request, ctx);
  if (path === "/g" && (request.method === "GET" || request.method === "POST")) return publishHeldLink(url, env, request, ctx);
  if (path === "/admin") return admin(request, env);
  if (path.startsWith("/admin/") && path !== "/admin/import" && request.method === "POST" && !fromOwnPage(request)) return json({ ok: false, error: "That request did not come from the review page." }, 403);
  if (path === "/admin/login" && request.method === "POST") return adminLogin(request, env);
  if (path === "/admin/logout") return new Response(null, { status: 302, headers: { "Location": "/admin", "Set-Cookie": "asr_admin=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" } });
  if (path === "/admin/list") return adminList(request, env, ctx);
  if (path === "/admin/act" && request.method === "POST") return adminAct(request, env, ctx);
  if (path === "/admin/thumbs" && request.method === "GET") return adminThumbList(request, env);
  if (path === "/admin/thumb" && request.method === "POST") return adminThumb(request, env);
  if (path === "/admin/export" && request.method === "GET") return adminExport(url, request, env);
  if (path === "/admin/import") return adminImport(request, env, ctx);
  return json({ ok: false, error: "Not found" }, 404, request);
}

async function publicRecord(request, env, ctx) {
  let pub;
  try { pub = await readDoc(env, "pub"); }
  catch (e) { console.log("record read failed, using the mirror: " + (e && e.message)); pub = fixShape("pub", await env.DB.get("pub", "json")); }
  sweepSoon(env, ctx);
  const out = sitePub(pub);
  out.caps = caps(env);
  return json(out, 200, request, { "Cache-Control": "public, max-age=60" });
}
async function serveImage(url, path, env) {
  const key = "img:" + path.slice(5).replace(/[^a-z0-9-]/gi, "");
  const wantThumb = url.searchParams.get("s") === "t";
  let r = wantThumb ? await env.DB.getWithMetadata(key + ":t", "arrayBuffer") : null;
  const fallback = wantThumb && !(r && r.value);
  if (!r || !r.value) r = await env.DB.getWithMetadata(key, "arrayBuffer");
  if (!r || !r.value) return new Response("Not found", { status: 404 });
  // A thumbnail URL answered with the full photo (no thumbnail made yet) is cached briefly, so the real one shows up later
  return new Response(r.value, { headers: { "Content-Type": (r.metadata && r.metadata.ct) || "image/jpeg", "Cache-Control": fallback ? "public, max-age=3600" : "public, max-age=31536000, immutable", "Access-Control-Allow-Origin": "*" } });
}

// ---------- one-time corrections to the live record (2026-10-28) ----------
const MIGRATION = "fix-2026-10-28";
let MIGRATED = false;
async function migrate(env, ctx) {
  if (MIGRATED) return;
  const pub = await readDoc(env, "pub");
  if (pub.meta && Array.isArray(pub.meta.done) && pub.meta.done.indexOf(MIGRATION) >= 0) { MIGRATED = true; return; }
  await mutateDoc(env, "pub", p => {
    p.meta = p.meta && typeof p.meta === "object" && !Array.isArray(p.meta) ? p.meta : {};
    p.meta.done = Array.isArray(p.meta.done) ? p.meta.done : [];
    if (p.meta.done.indexOf(MIGRATION) >= 0) return false;
    fixRecord20261028(p);
    p.meta.done.push(MIGRATION);
  }, ctx);
  MIGRATED = true;
}
function fixRecord20261028(p) {
  const inc = k => p.incidents.find(x => x.id === k);
  const rep = k => p.reports.find(x => x.id === k);
  const set = (x, f) => { if (x) Object.assign(x, f); return x; };
  // Titles and summaries of building emails already on the record: no "Subject:", greetings or footers; old
  // "Restored: ..." and "Update ...:" notes become dated updates
  for (const x of p.incidents) {
    if (x.src !== "email") continue;
    x.s = cleanTitle(x.s);
    let t = String(x.x || "");
    t = t.replace(/\s*Restored: (.+?) \((\d{4}-\d{2}-\d{2})\)\.?/g, (m, title, d) => { addUpdate(x, d, "Restored: " + cleanTitle(title)); return ""; });
    t = t.replace(/\s*Update (\d{4}-\d{2}-\d{2}): ([\s\S]*?)(?=\s*Update \d{4}-\d{2}-\d{2}:|$)/g, (m, d, u) => { addUpdate(x, d, u); return ""; });
    x.x = firstSentences(stripBoilerplate(t), 400);
    const fw = floorRangeText(String(x.w || "")); if (fw) x.w = fw;
  }
  for (const x of p.incidents.concat(p.reports)) guardEnd(x);
  if (!inc("mvbdx67t-92649d20")) return;   // not the live record (a fresh store): nothing else to correct
  const PM_X = "Mandatory entry to every unit to check HVAC systems, smoke alarms and other equipment, starting about 9 a.m. each day.";
  p.incidents = p.incidents.filter(x => x.id !== "mvbb9y9u-0881854b" && x.id !== "mvb44rmh-0823d55c");   // rent reminder; a restoration posted as its own notice
  set(inc("mvh2c7av-9d90b704"), { e: "2026-10-20", status: "resolved", dur: "≈1.5 h" });
  set(inc("mvbdx67t-92649d20"), { d: "2026-09-21", e: "", c: "elev", t: "U", status: "open", s: "Elevator out of service", w: "Whole building", dur: "",
    x: "A resident reported on Sep 21 that the elevator was bouncing and jerking and was shut down. It has been out of service since.",
    confirmed: "2026-10-28", updates: [{ d: "2026-10-16", text: "Building email: an elevator is still out of service, waiting on a part." }, { d: "2026-10-28", text: "Residents confirm it is still out." }] });
  set(inc("mva6c76k-786e2582"), { s: "Temporary water outage – Floors 16–26", e: "2026-10-15", status: "resolved", dur: "same day (no restoration notice)", updates: [],
    x: "A leak in the building shut off water to floors 16–26; the building expected it back within the hour." });
  if (!inc("fix-20261016-hw")) p.incidents.unshift({ id: "fix-20261016-hw", d: "2026-10-16", e: "2026-10-16", c: "water", t: "U", s: "Temporary hot water interruption – Floors 17–26",
    x: "A problem in one unit paused hot water to floors 17–26; it was restored the same morning.", w: "Floors 17–26", g: "", dur: "≈20 min", src: "email", img: [],
    status: "resolved", at: "2026-10-16T14:56:47.000Z", updates: [{ d: "2026-10-16", text: "Restored: Hot water restored" }] });
  set(inc("mv5dwfo2-2187f19f"), { d: "2026-10-22", e: "2026-10-23", c: "pm", t: "S", s: "Preventive maintenance with unit entry – Floors 14–26", w: "Floors 14–26", x: PM_X, updates: [] });
  if (!inc("fix-20261029-pm")) p.incidents.unshift({ id: "fix-20261029-pm", d: "2026-10-29", e: "2026-10-30", c: "pm", t: "S", s: "Preventive maintenance with unit entry – Floors 6–12",
    x: PM_X, w: "Floors 6–12", g: "", dur: "", src: "email", img: [] });
  set(inc("mupl6qrt-3179ceda"), { e: "2026-10-01", status: "resolved", dur: "≈3.5 h" });
  set(inc("mueo2szg-c3be49ab"), { d: "2026-09-25", e: "2026-09-25", t: "S", s: "Parking garage work on G2",
    x: "Work in the parking garage on Friday, September 25, from 9 a.m. to 6 p.m.; extra caution on G2." });
  set(rep("mussmrfd-13950f78"), { cat: "elev" });
  const r = rep("mulpio20-3bc95f1e"); if (r) { delete r.banner; delete r.pinUntil; r.incident = "mvbdx67t-92649d20"; }
}

// ---------- submissions ----------
async function submit(request, env, ctx) {
  if (+(request.headers.get("Content-Length") || 0) > 8000000) return json({ ok: false, code: "large", error: "That submission is too large. Try fewer or smaller photos." }, 413, request);
  const ip = request.headers.get("CF-Connecting-IP") || "0";
  const hour = new Date().toISOString().slice(0, 13);
  const rlKey = "rl:" + ip + ":" + hour;
  const count = parseInt((await env.DB.get(rlKey)) || "0", 10);
  if (count >= 8) return json({ ok: false, code: "rate", error: "Too many submissions from this connection. Try again in an hour." }, 429, request);
  await env.DB.put(rlKey, String(count + 1), { expirationTtl: 3600 });

  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, code: "bad", error: "The submission could not be read." }, 400, request); }
  if (!body || typeof body !== "object") return json({ ok: false, code: "bad", error: "The submission could not be read." }, 400, request);
  if (body.website) return json({ ok: true, id: "ok" }, 200, request); // honeypot

  const kind = body.kind === "report" ? "report" : "ticket";
  const text = String(body.text || "").trim().slice(0, 2000);
  if (text.length < 10) return json({ ok: false, code: "short", error: "Add a short description (at least 10 characters)." }, 400, request);
  if ((await readListDoc(env, "pend")).length >= PEND_MAX) return json({ ok: false, code: "paused", error: "Submissions are paused while the review queue catches up. Try again tomorrow." }, 503, request);

  const imgs = [];
  const list = Array.isArray(body.images) ? body.images.slice(0, 3) : [];
  const thumbs = Array.isArray(body.thumbs) ? body.thumbs : [];
  for (let n = 0; n < list.length; n++) {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(list[n] || ""));
    if (!m) continue;
    const bytes = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
    if (bytes.length > 1500000) return json({ ok: false, code: "photo", error: "A photo is too large after compression. Try a smaller one." }, 400, request);
    const iid = id();
    await env.DB.put("img:" + iid, bytes, { metadata: { ct: m[1] } });
    const t = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(thumbs[n] || ""));
    if (t) {
      const tb = Uint8Array.from(atob(t[2]), c => c.charCodeAt(0));
      if (tb.length <= 300000) await env.DB.put("img:" + iid + ":t", tb, { metadata: { ct: t[1] } });
    }
    imgs.push(iid);
  }

  const today = todayNY();
  const item = { id: id(), kind: kind, at: new Date().toISOString(), status: "pending", img: imgs, ip: ip.slice(0, 64) };
  let d = cleanDate(body.date) || today;
  if (d.length === 10 && d > addDays(today, 1)) d = today;
  if (kind === "ticket") {
    item.c = "you"; item.t = "R";
    item.cat = CATS.includes(body.cat) && body.cat !== "you" ? body.cat : "other";
    item.s = String(body.title || "").trim().slice(0, 140) || text.slice(0, 80);
    item.x = text;
    item.w = cleanFloors(body.where);
    item.d = d;
    item.m = false;
  } else {
    item.title = String(body.title || "").trim().slice(0, 140) || text.slice(0, 80);
    item.text = text;
    item.where = cleanFloors(body.where);
    item.cat = CATS.includes(body.cat) && body.cat !== "you" ? body.cat : "other";
    item.d = d;
    item.anon = body.anon !== false;
    item.name = item.anon ? "" : String(body.name || "").trim().slice(0, 60);
  }
  // Is it still happening? Kept apart from the review status; it becomes the published status on approval
  item.state = body.status === "open" ? "open" : body.status === "resolved" ? "resolved" : "";
  if (item.state === "resolved" && validDate(body.end) && body.end >= String(item.d).slice(0, 10) && body.end <= addDays(today, 1)) item.end = String(body.end);
  item.contact = String(body.contact || "").trim().slice(0, 120);
  item.stack = cleanStack(body.stack);
  if (body.lang === "es") item.lang = "es";
  // The form stops the plain cases of a unit number before sending; whatever arrives anyway is marked for the
  // reviewer (never refused, and the mark is never published)
  if (UNIT_HINT.test((item.s || item.title) + " " + text)) item.flag = "unit";

  await mutateDoc(env, "pend", pend => { if (!pend.some(x => x.id === item.id)) pend.unshift(item); }, ctx);

  try {
    const approve = env.API_ORIGIN + "/a?id=" + item.id + "&act=approve&t=" + encodeURIComponent(await sign(env, { p: "act", id: item.id, act: "approve", exp: Date.now() + 30 * 86400000 }));
    const reject = env.API_ORIGIN + "/a?id=" + item.id + "&act=reject&t=" + encodeURIComponent(await sign(env, { p: "act", id: item.id, act: "reject", exp: Date.now() + 30 * 86400000 }));
    const photos = imgs.map(i => env.API_ORIGIN + "/img/" + i).join("\n");
    const still = item.state === "open" ? "yes" : item.state === "resolved" ? "no, fixed" + (item.end ? " on " + item.end : "") : "not sure";
    await sendMail(env, "[Review] New " + kind + ": " + (item.s || item.title),
      "A new " + kind + " is waiting for review.\n\nWhat: " + (item.s || item.title) + "\nWhere: " + (item.w || item.where) + (item.stack ? " (" + item.stack + " line)" : "") + "\nDate: " + item.d + "\nStill happening: " + still + "\nCategory: " + item.cat + (kind === "report" ? "\nBy: " + (item.anon ? "anonymous" : item.name || "(no name)") : "") + (item.contact ? "\nContact: " + item.contact : "") + (item.lang === "es" ? "\nSent from the Spanish form" : "") + (item.flag === "unit" ? "\nCheck before approving: the words may name an apartment." : "") + "\n\n" + text + "\n\nPhotos:\n" + (photos || "none") + "\n\nApprove: " + approve + "\nReject: " + reject + "\n\nOr open the review page: " + env.API_ORIGIN + "/admin\n");
  } catch (e) { console.log("notify failed: " + (e && e.message)); }

  return json({ ok: true, id: item.id }, 200, request);
}
const PEND_MAX = 300;
// Words that look like an apartment number: "12B", "12b", "apt 1204", "unit 17-C"
const UNIT_HINT = /(^|[^A-Za-z0-9])\d{1,2}[A-HJ-NPRSTa-hj-nprst]([^A-Za-z0-9]|$)|\b(apt|apartment|unit|suite|apto|apartamento|unidad)\.?\s*#?\s*(\d{3,4}|\d{1,2}\s?-?\s?[a-z])\b/i;
async function dropPhotos(env, ids) {
  for (const i of ids || []) { const k = String(i).replace(/[^a-z0-9-]/gi, ""); if (!k) continue; await env.DB.delete("img:" + k); await env.DB.delete("img:" + k + ":t"); }
}
const PLACES = ["Floors 6–16", "Floors 17–26", "Whole building", "Garage", "Amenities", "Exterior", "Lobby", "All units", "Upper floors",
  "Pool", "Sky Terrace", "Package", "Gym", "Yoga", "Trash Chute", "Driveway", "Entrance", "Street", "Corridor"];
function cleanFloors(v, keep) {
  v = String(v || "").trim().slice(0, 40);
  if (keep !== undefined && keep !== null && v === String(keep)) return v;
  if (PLACES.includes(v)) return v;
  const place = PLACES.find(p => p.toLowerCase() === v.toLowerCase()); if (place) return place;
  const r = /^floors? (\d{1,2})\s*(?:–|—|-|to|through)\s*(\d{1,2}|P2)$/i.exec(v);
  if (r) return "Floors " + +r[1] + "–" + (r[2].toUpperCase() === "P2" ? "P2" : +r[2]);
  const f = /^(\d{1,2})(?:st|nd|rd|th)? floor$/i.exec(v) || /^floor (\d{1,2})$/i.exec(v);
  if (f && +f[1] >= 1) { const n = +f[1], t = n % 100; return n + (t >= 11 && t <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th") + " floor"; }
  return "Upper floors";
}
function cleanStack(v) { v = String(v || "").trim().toUpperCase().slice(0, 1); return /^[A-HJ-NPRST]$/.test(v) ? v : ""; }
function cleanDate(v) { v = String(v || ""); return validDate(v) ? v : (/^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? v : ""); }

// ---------- moderation ----------
// What a pending item becomes on the public record. "state" is the submitter's (or the email gate's) answer to
// "is it still happening?"; resident tickets are personal repairs, so they never stay open on the record.
function publishedFromPending(item) {
  const start = String(item.d || "").slice(0, 10);
  const endOk = d => (validDate(d) && d >= start) ? d : "";
  const state = item.state || "";
  if (item.kind === "ticket") {
    const v = { id: item.id, d: item.d, e: "", m: false, c: "you", t: "R", s: item.s, x: item.x, w: item.w, g: item.cat === "water" ? "hotwater" : "", dur: "", src: "ticket", img: item.img || [], cat: item.cat, stack: item.stack || "" };
    if (state === "resolved" && validDate(start)) { v.status = "resolved"; v.e = endOk(item.end) || start; }
    return { list: "incidents", v: v };
  }
  if (item.kind === "incident") {
    const v = { id: item.id, d: item.d, e: endOk(item.end || item.e), c: item.c, t: item.t || "N", s: item.s, x: item.x, w: item.w, g: item.g || "", dur: "", src: item.src || "email", via: item.via == null ? "resident" : item.via, copies: item.copies || 1, img: item.img || [] };
    if (!v.via) delete v.via;
    if (item.at) v.at = item.at;
    if (v.t === "U" && state === "open") { v.status = "open"; v.e = ""; v.confirmed = start; }
    else if (v.t === "U" && state === "resolved") { v.status = "resolved"; v.e = v.e || start; }
    return { list: "incidents", v: v };
  }
  const v = { id: item.id, d: item.d, title: item.title, text: item.text, where: item.where, cat: item.cat, img: item.img || [], anon: item.anon !== false, name: item.name || "", at: item.at, stack: item.stack || "" };
  if (state === "open") { v.status = "open"; v.confirmed = start; }
  else if (state === "resolved") { v.status = "resolved"; v.e = endOk(item.end) || start; }
  return { list: "reports", v: v };
}
// Put approved items on the public record. Safe to run twice: an item already there (by id, or by the update it
// left on an open entry) is skipped. Returns how many changed the record.
function publishPending(pub, items) {
  let n = 0;
  for (const raw of items) {
    if (findAnywhere(pub, raw.id) || seenEmail(pub, "p:" + raw.id)) continue;
    const item = Object.assign({}, raw); delete item.ip; delete item.contact;
    // A resident's one-tap answer on an active entry: "it's fixed" closes it, "still out" adds a dated confirmation
    if (item.kind === "confirm") {
      const x = findAnywhere(pub, item.ref), day = String(item.d).slice(0, 10);
      if (!x) continue;
      if (item.state === "resolved") { if (x.status === "resolved") continue; closeEntry(x, day, item.at, ""); x.checkedAt = day; }
      else { x.status = "open"; x.e = ""; if (x.dur && /no restoration notice/.test(x.dur)) x.dur = ""; addUpdate(x, day, "Residents confirm it is still out.", "p:" + item.id); x.checkedAt = day; }
      n++;
      continue;
    }
    // A building update or restoration attaches to the open entry it belongs to, when there is one
    if (item.kind === "incident" && (item.gk === "restored" || item.gk === "update")) {
      const day = String(item.d).slice(0, 10);
      const open = findOpenEntry(pub, item.c, item.w, day);
      if (open) {
        if (item.gk === "restored") closeEntry(open, day, item.at, "Restored: " + item.s, "p:" + item.id);
        else addUpdate(open, day, "Building email: " + (item.upd || item.x || item.s), "p:" + item.id);
        n++;
        continue;
      }
    }
    const out = publishedFromPending(item);
    guardEnd(out.v);
    pub[out.list].unshift(out.v);
    n++;
  }
  return n;
}
async function applyAction(env, itemId, act, ctx) {
  const item = (await readListDoc(env, "pend")).find(x => x.id === itemId);
  if (!item) return { ok: false, error: "That item is no longer pending." };
  if (act === "approve") {
    // Publish first, then take it off the queue: a failure in between leaves it waiting, never lost
    await mutateDoc(env, "pub", pub => publishPending(pub, [item]) ? undefined : false, ctx);
    await mutateDoc(env, "pend", pend => { const i = pend.findIndex(x => x.id === itemId); if (i < 0) return false; pend.splice(i, 1); }, ctx);
    return { ok: true, status: "approved" };
  }
  let gone = false;
  await mutateDoc(env, "pend", pend => { gone = false; const i = pend.findIndex(x => x.id === itemId); if (i < 0) return false; pend.splice(i, 1); gone = true; }, ctx);
  if (!gone) return { ok: false, error: "That item is no longer pending." };
  await dropPhotos(env, item.img);
  if (item.kind === "incident" || item.kind === "report") {
    await mutateDoc(env, "rej", rej => { rej.unshift({ s: item.s || item.title || "", d: item.d, c: item.c || item.cat || "", gk: newsKind(item) || undefined, at: Date.now() }); if (rej.length > 500) rej.length = 500; }, ctx);
  }
  return { ok: true, status: "rejected" };
}
async function actFromLink(url, env, request, ctx) {
  const p = await verify(env, url.searchParams.get("t"));
  if (!p || p.p !== "act" || p.id !== url.searchParams.get("id") || p.act !== url.searchParams.get("act")) return html(page("That link is invalid or has expired.", "Open the review page instead: <a href='/admin'>/admin</a>"), 400);
  if (request.method === "GET") {
    const it = (await readListDoc(env, "pend")).find(x => x.id === p.id);
    if (!it) return html(page("That item is no longer pending.", "<a href='/admin'>Open the review page</a>"));
    const approve = p.act === "approve";
    // A building email goes up as an outage, as planned work or as an announcement. This page is where most of them
    // are approved (one tap from the owner's email), so it says which, and lets that be changed before publishing.
    const kinds = approve && it.kind === "incident"
      ? "<fieldset style='border:0;padding:0;margin:16px 0'><legend style='padding:0;font-weight:600'>Publish it as</legend>" + [["U", "Outage or problem"], ["S", "Planned work"], ["N", "Announcement"]].map(k => "<label style='display:block;padding:7px 0'><input type=radio name=t value=" + k[0] + (k[0] === (it.t || "N") ? " checked" : "") + " style='padding:0;margin:0 8px 0 0'>" + k[1] + "</label>").join("") + "</fieldset>"
      : "";
    const words = String(it.x || it.text || "").replace(/\s+/g, " ").trim();
    return html(page(approve ? "Approve and publish this?" : "Reject and remove this?", "<p><strong>" + esc(it.s || it.title) + "</strong> (" + esc(it.d) + ((it.w || it.where) ? ", " + esc(it.w || it.where) : "") + ")</p>" +
      (words ? "<p>" + esc(words.length > 320 ? words.slice(0, 318).replace(/\s+\S*$/, "") + "…" : words) + "</p>" : "") +
      (it.flag === "unit" ? "<p><strong>Check first:</strong> the words may name an apartment. Edit it on the review page if so.</p>" : "") +
      "<form method=post>" + kinds + "<button>" + (approve ? "Approve and publish" : "Reject") + "</button></form><p><a href='/admin'>Or open the review page</a></p>"));
  }
  if (p.act === "approve") {
    let t = "";
    try { t = String((await request.formData()).get("t") || ""); } catch (e) { t = ""; }
    if (["U", "S", "N"].includes(t)) await mutateDoc(env, "pend", pend => { const it = pend.find(x => x.id === p.id); if (!it || it.kind !== "incident" || it.t === t) return false; it.t = t; }, ctx);
  }
  const r = await applyAction(env, p.id, p.act, ctx);
  return html(page(r.ok ? (r.status === "approved" ? "Approved and published." : "Rejected and removed.") : r.error, "<a href='/admin'>Open the review page</a>"));
}
function page(title, bodyHtml) {
  return "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>" + esc(title) + "</title><style>body{font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 20px;color:#1B2430;line-height:1.5}h1{font-size:22px}input,button{font:inherit;padding:10px 14px;border-radius:8px}input{border:1px solid #AEB7C2}button{border:1px solid #1B2430;background:#1B2430;color:#fff;cursor:pointer;min-height:44px}</style><h1>" + esc(title) + "</h1><div>" + bodyHtml + "</div>";
}

// ---------- links in the owner's emails: still out / fixed, and publish a held notice anyway ----------
async function statusLink(url, env, request, ctx) {
  const p = await verify(env, url.searchParams.get("t"));
  if (!p || p.p !== "status" || !p.id) return html(page("That link is invalid or has expired.", "Open the review page instead: <a href='/admin'>/admin</a>"), 400);
  const today = todayNY();
  if (p.act === "still" && request.method === "GET") {
    const it = findAnywhere(await readDoc(env, "pub"), p.id);
    if (!it) return html(page("That entry is no longer on the site.", "<a href='/admin'>Open the review page</a>"), 404);
    return html(page("Still out?", "<p>" + esc(it.s || it.title) + " (since " + esc(it.d) + ")</p><form method=post><button>Yes, it's still out</button></form>"));
  }
  if (p.act === "fixed" && request.method === "GET") {
    const it = findAnywhere(await readDoc(env, "pub"), p.id);
    if (!it) return html(page("That entry is no longer on the site.", "<a href='/admin'>Open the review page</a>"), 404);
    const min = /^\d{4}-\d{2}-\d{2}$/.test(String(it.d)) ? it.d : "";
    return html(page("When was it fixed?", "<form method=post><p>" + esc(it.s || it.title) + " (since " + esc(it.d) + ")</p><p><label>Fixed on <input type=date name=e value='" + today + "' max='" + today + "' min='" + esc(min) + "' required></label></p><p><button>Mark it resolved</button></p></form>"));
  }
  let e = today;
  if (p.act === "fixed") { try { const f = await request.formData(); if (validDate(f.get("e"))) e = String(f.get("e")); } catch (x) { /* keep today */ } }
  let found = null;
  await mutateDoc(env, "pub", pub => {
    const it = findAnywhere(pub, p.id); found = it; if (!it) return false;
    if (p.act === "still") { it.status = "open"; it.e = ""; it.confirmed = today; it.checkedAt = today; }
    else if (p.act === "fixed") { it.status = "resolved"; it.e = e < String(it.d).slice(0, 10) ? String(it.d).slice(0, 10) : e; it.checkedAt = today; }
    else return false;
  }, ctx);
  if (!found) return html(page("That entry is no longer on the site.", "<a href='/admin'>Open the review page</a>"), 404);
  const where = env.SITE_ORIGIN + "/entry/" + encodeURIComponent(found.id);
  return html(page(p.act === "still" ? "Marked as still out." : "Marked as resolved on " + (e < String(found.d).slice(0, 10) ? found.d : e) + ".", "<a href='" + esc(where) + "'>See it on the site</a> &nbsp; <a href='/admin'>Review page</a>"));
}
async function publishHeldLink(url, env, request, ctx) {
  const p = await verify(env, url.searchParams.get("t"));
  if (!p || p.p !== "held" || !p.id) return html(page("That link is invalid or has expired.", "<a href='/admin'>Open the review page</a>"), 400);
  if (request.method === "GET") {
    const h = (await readListDoc(env, "held")).find(x => x.id === p.id);
    if (!h) return html(page("That notice is no longer held.", "<a href='/admin'>Open the review page</a>"), 404);
    return html(page("Post this notice on the site?", "<p><strong>" + esc(h.s) + "</strong> (" + esc(h.d) + ")</p><p>It was held back as: " + esc(h.why) + ".</p><form method=post><button>Post it</button></form>"));
  }
  const r = await publishHeldItem(env, p.id, ctx);
  return html(page(r.ok ? "Posted." : r.error, "<a href='/admin'>Open the review page</a>"));
}
async function publishHeldItem(env, heldId, ctx) {
  const item = (await readListDoc(env, "held")).find(x => x.id === heldId);
  if (!item) return { ok: false, error: "That notice is no longer held." };
  // Publish first (under an id made from the held one, so a retry can't post it twice), then take it off the list
  const entry = Object.assign({ e: "", t: "N", g: "", dur: "", src: "email", img: [] }, item.cand || {}, { id: "h" + heldId, s: item.s, d: item.d });
  await mutateDoc(env, "pub", pub => { if (findAnywhere(pub, entry.id)) return false; pub.incidents.unshift(entry); }, ctx);
  await mutateDoc(env, "held", list => { const i = list.findIndex(x => x.id === heldId); if (i < 0) return false; list.splice(i, 1); }, ctx);
  return { ok: true };
}

// ---------- admin ----------
function getCookie(request, name) {
  const c = request.headers.get("Cookie") || "";
  const m = new RegExp("(?:^|; )" + name + "=([^;]*)").exec(c);
  return m ? decodeURIComponent(m[1]) : "";
}
async function isAdmin(request, env) {
  const p = await verify(env, getCookie(request, "asr_admin"));
  return !!(p && p.p === "auth");
}
async function adminLogin(request, env) {
  let form = null;
  try { form = await request.formData(); } catch (e) { form = null; }
  const user = form ? String(form.get("user") || "").trim() : "";
  const pass = form ? String(form.get("pass") || "") : "";
  if (user || pass) {
    const ip = request.headers.get("CF-Connecting-IP") || "0";
    const rlKey = "login:" + ip + ":" + new Date().toISOString().slice(0, 13);
    const tries = parseInt((await env.DB.get(rlKey)) || "0", 10);
    if (tries >= 6) return html(page("Too many attempts.", "Try again in an hour."), 429);
    const ok = env.ADMIN_USER && env.ADMIN_HASH && user === env.ADMIN_USER && (await checkPassword(pass, env.ADMIN_HASH));
    if (!ok) {
      await env.DB.put(rlKey, String(tries + 1), { expirationTtl: 3600 });
      return html(page("That sign-in did not match.", "<a href='/admin'>Try again</a>"), 401);
    }
    const t = await sign(env, { p: "auth", exp: Date.now() + 7 * 86400000 });
    return new Response(null, { status: 302, headers: { "Location": "/admin", "Set-Cookie": "asr_admin=" + encodeURIComponent(t) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800" } });
  }
  return html(page("Sign in required.", "<a href='/admin'>Back to the sign-in page</a>"), 400);
}
// ADMIN_HASH format: pbkdf2$<iterations>$<saltHex>$<hashHex>
async function checkPassword(pass, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iter = parseInt(parts[1], 10), salt = unhex(parts[2]), want = parts[3].toLowerCase();
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt, iterations: iter }, key, 256);
  const got = Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, "0")).join("");
  if (got.length !== want.length) return false;
  let diff = 0; for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}
async function adminList(request, env, ctx) {
  if (!(await isAdmin(request, env))) return json({ ok: false, error: "Not signed in" }, 401);
  sweepSoon(env, ctx);
  const pend = await readListDoc(env, "pend");
  const pub = await readDoc(env, "pub");
  const held = await readListDoc(env, "held");
  const subs = alertsOn(env) ? await readListDoc(env, "subs") : [];
  return json({ ok: true, today: todayNY(), pending: pend, incidents: pub.incidents, reports: pub.reports, banner: pub.banner || null, held: held.slice(0, 60), store: env.SQL ? "d1" : "kv",
    alerts: { on: alertsOn(env), confirmed: subs.filter(s => s.ok).length, waiting: subs.filter(s => !s.ok).length } });
}
function applyPendingEdit(it, e) {
  if (e.s != null) { const t = String(e.s).trim().slice(0, 140); if (t) { if (it.kind === "report") it.title = t; else it.s = t; } }
  if (e.x != null) { const t = String(e.x).slice(0, 2000); if (it.kind === "report") it.text = t; else it.x = t; }
  if (e.w != null) { const w = cleanFloors(e.w, it.kind === "report" ? it.where : it.w); if (it.kind === "report") it.where = w; else it.w = w; }
  if (e.cat != null && CATS.includes(e.cat) && e.cat !== "you") { it.cat = e.cat; if (it.kind === "incident") it.c = e.cat; }
  if (e.d != null && cleanDate(e.d)) it.d = cleanDate(e.d);
  if (e.t != null && it.kind === "incident" && ["U", "S", "N"].includes(e.t)) it.t = e.t;
  if (e.state != null) it.state = e.state === "open" ? "open" : e.state === "resolved" ? "resolved" : "";
  if (e.e != null) it.end = validDate(e.e) ? String(e.e) : "";
}
async function adminAct(request, env, ctx) {
  if (!(await isAdmin(request, env))) return json({ ok: false, error: "Not signed in" }, 401);
  let b;
  try { b = await request.json(); } catch (e) { return json({ ok: false, error: "The request could not be read." }, 400); }
  const today = todayNY();
  const NOT_PUB = { ok: false, error: "That item is not published." };
  if (b.action === "approve" || b.action === "reject") {
    if (b.edit) await mutateDoc(env, "pend", pend => { const it = pend.find(x => x.id === b.id); if (!it) return false; applyPendingEdit(it, b.edit); }, ctx);
    return json(await applyAction(env, b.id, b.action, ctx));
  }
  if (b.action === "approveAll") {
    // Two writes for the whole queue (D1 allows only so many queries per request): publish all, then clear them
    const pend = await readListDoc(env, "pend");
    if (!pend.length) return json({ ok: true, approved: 0 });
    const ids = new Set(pend.map(x => x.id));
    await mutateDoc(env, "pub", pub => publishPending(pub, pend) ? undefined : false, ctx);
    await mutateDoc(env, "pend", list => { const rest = list.filter(x => !ids.has(x.id)); return rest.length === list.length ? false : rest; }, ctx);
    return json({ ok: true, approved: pend.length });
  }
  if (b.action === "editPub") {
    let found = false;
    await mutateDoc(env, "pub", pub => {
      const it = findAnywhere(pub, b.id); found = !!it; if (!it) return false;
      const e = b.edit || {};
      const isReport = it.title !== undefined;
      if (e.s != null) { const t = String(e.s).trim().slice(0, 140); if (t) { if (isReport) it.title = t; else it.s = t; } }
      if (e.x != null) { const t = String(e.x).slice(0, 2000); if (isReport) it.text = t; else it.x = t; }
      if (e.w != null) { const w = cleanFloors(e.w, isReport ? it.where : it.w); if (isReport) it.where = w; else it.w = w; }
      if (e.cat != null && CATS.includes(e.cat)) { if (isReport || it.c === "you") { if (e.cat !== "you") it.cat = e.cat; } else if (e.cat !== "you") it.c = e.cat; }
      if (e.d != null && cleanDate(e.d)) it.d = cleanDate(e.d);
      if (e.t != null && !isReport && it.c !== "you" && ["U", "S", "N"].includes(e.t)) it.t = e.t;
      if (e.banner != null) { if (e.banner === "pin" || e.banner === "hide") it.banner = e.banner; else delete it.banner; }
      if (e.pinUntil != null) { const u = cleanDate(e.pinUntil); if (u && u.length === 10 && it.banner === "pin") it.pinUntil = u; else delete it.pinUntil; }
      guardEnd(it);
    }, ctx);
    return json(found ? { ok: true } : NOT_PUB, found ? 200 : 404);
  }
  if (b.action === "unpublish") {
    // Its photos go with it: a photo taken off the site must not stay reachable by its old address
    let imgs = [];
    await mutateDoc(env, "pub", pub => {
      const it = findAnywhere(pub, b.id);
      imgs = it && Array.isArray(it.img) ? it.img.slice() : [];
      const n = pub.incidents.length + pub.reports.length;
      pub.incidents = pub.incidents.filter(x => x.id !== b.id);
      pub.reports = pub.reports.filter(x => x.id !== b.id);
      if (pub.incidents.length + pub.reports.length === n) return false;
    }, ctx);
    await dropPhotos(env, imgs);
    return json({ ok: true, photos: imgs.length });
  }
  if (b.action === "removePhoto") {
    // One photo off an entry (published or still waiting), and out of storage
    const iid = String(b.img || "").replace(/[^a-z0-9-]/gi, "");
    let found = false;
    const take = it => { if (!iid || !it || !Array.isArray(it.img) || it.img.indexOf(iid) < 0) return false; it.img = it.img.filter(i => i !== iid); found = true; };
    await mutateDoc(env, "pub", pub => { found = false; return take(findAnywhere(pub, b.id)); }, ctx);
    if (!found) await mutateDoc(env, "pend", pend => { found = false; return take(pend.find(x => x.id === b.id)); }, ctx);
    if (!found) return json({ ok: false, error: "That photo is not on that entry." });
    await dropPhotos(env, [iid]);
    return json({ ok: true });
  }
  if (b.action === "setEnd") {
    let err = "";
    await mutateDoc(env, "pub", pub => {
      const it = findAnywhere(pub, b.id); if (!it) { err = NOT_PUB.error; return false; }
      const e = String(b.e || "").trim();
      if (e && !validDate(e)) { err = "Use a date like 2026-10-20."; return false; }
      if (e && /^\d{4}-\d{2}-\d{2}$/.test(String(it.d)) && e < it.d) { err = "That date is before the start date (" + it.d + ")."; return false; }
      err = "";
      it.e = e;
      if (b.dur != null && it.title === undefined) it.dur = String(b.dur).slice(0, 60);
      if (e && it.status === "open") it.status = "resolved";
    }, ctx);
    return json(err ? { ok: false, error: err } : { ok: true });
  }
  if (b.action === "setStatus") {
    let err = "";
    await mutateDoc(env, "pub", pub => {
      const it = findAnywhere(pub, b.id); if (!it) { err = NOT_PUB.error; return false; }
      err = "";
      if (b.status === "open") {
        it.status = "open"; it.e = ""; it.confirmed = today; it.checkedAt = today;
        if (it.dur && /no restoration notice/.test(it.dur)) it.dur = "";
      } else if (b.status === "resolved") {
        const e = validDate(b.e) ? String(b.e) : today;
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(it.d)) && e < it.d) { err = "That date is before the start date (" + it.d + ")."; return false; }
        it.status = "resolved"; it.e = e; it.checkedAt = today;
      } else if (b.status === "none") {
        delete it.status;
      } else { err = "Unknown status."; return false; }
    }, ctx);
    return json(err ? { ok: false, error: err } : { ok: true });
  }
  if (b.action === "addUpdate") {
    const text = String(b.text || "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (!text) return json({ ok: false, error: "Type the update first." });
    let found = false;
    await mutateDoc(env, "pub", pub => { const it = findAnywhere(pub, b.id); found = !!it; if (!it) return false; addUpdate(it, validDate(b.d) ? String(b.d) : today, text); }, ctx);
    return json(found ? { ok: true } : NOT_PUB);
  }
  if (b.action === "removeUpdate") {
    await mutateDoc(env, "pub", pub => {
      const it = findAnywhere(pub, b.id); if (!it || !Array.isArray(it.updates)) return false;
      const n = it.updates.length;
      it.updates = it.updates.filter(u => !(u.d === b.d && u.text === b.text));
      if (it.updates.length === n) return false;
    }, ctx);
    return json({ ok: true });
  }
  if (b.action === "addEntry") {
    const e = b.entry || {};
    const kind = e.kind === "report" ? "report" : "incident";
    const title = String(e.s || "").trim().slice(0, 140);
    const d = validDate(e.d) ? String(e.d) : "";
    if (!title || !d) return json({ ok: false, error: "A title and a start date are needed." });
    const end = validDate(e.e) ? String(e.e) : "";
    if (end && end < d) return json({ ok: false, error: "The end date is before the start date." });
    const cat = CATS.includes(e.cat) && e.cat !== "you" ? e.cat : "other";
    const state = e.status === "open" ? "open" : e.status === "resolved" ? "resolved" : "";
    let v;
    if (kind === "report") v = { id: id(), d: d, title: title, text: String(e.x || "").slice(0, 2000), where: cleanFloors(e.w), cat: cat, img: [], anon: true, name: "", at: new Date().toISOString(), stack: "", via: "admin" };
    else v = { id: id(), d: d, e: end, c: cat, t: ["U", "S", "N"].includes(e.t) ? e.t : "U", s: title, x: String(e.x || "").slice(0, 2000), w: cleanFloors(e.w), g: "", dur: String(e.dur || "").slice(0, 60), src: "admin", img: [] };
    if (state === "open" && (kind === "report" || v.t === "U")) { v.status = "open"; v.e = ""; v.confirmed = today; }
    else if (state === "resolved") { v.status = "resolved"; v.e = end || d; }
    else if (end) v.e = end;
    await mutateDoc(env, "pub", pub => { if (findAnywhere(pub, v.id)) return false; pub[kind === "report" ? "reports" : "incidents"].unshift(v); }, ctx);
    return json({ ok: true, id: v.id });
  }
  if (b.action === "publishHeld") return json(await publishHeldItem(env, String(b.id || ""), ctx));
  if (b.action === "dropHeld") {
    await mutateDoc(env, "held", list => { const i = list.findIndex(x => x.id === b.id); if (i < 0) return false; list.splice(i, 1); }, ctx);
    return json({ ok: true });
  }
  if (b.action === "setBanner") {
    const text = String(b.text || "").replace(/\s+/g, " ").trim().slice(0, 300);
    let banner = null;
    await mutateDoc(env, "pub", pub => { if (text) pub.banner = { text: text, at: new Date().toISOString() }; else delete pub.banner; banner = pub.banner || null; }, ctx);
    return json({ ok: true, banner: banner });
  }
  return json({ ok: false, error: "Unknown action" }, 400);
}
// Photos uploaded before thumbnails existed: the review page makes a small copy in the browser and sends it here
async function adminThumbList(request, env) {
  if (!(await isAdmin(request, env))) return json({ ok: false, error: "Not signed in" }, 401);
  const names = [];
  let cursor;
  for (let i = 0; i < 20; i++) {
    const r = await env.DB.list({ prefix: "img:", cursor: cursor });
    for (const k of r.keys) names.push(k.name);
    if (r.list_complete || !r.cursor) break;
    cursor = r.cursor;
  }
  const have = new Set(names.filter(n => n.endsWith(":t")).map(n => n.slice(0, -2)));
  return json({ ok: true, ids: names.filter(n => !n.endsWith(":t") && !have.has(n)).map(n => n.slice(4)) });
}
async function adminThumb(request, env) {
  if (!(await isAdmin(request, env))) return json({ ok: false, error: "Not signed in" }, 401);
  let b; try { b = await request.json(); } catch (e) { return json({ ok: false, error: "Bad JSON" }, 400); }
  const iid = String(b.id || "").replace(/[^a-z0-9-]/gi, "");
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(b.data || ""));
  if (!iid || !m) return json({ ok: false, error: "Bad thumbnail" }, 400);
  if (!(await env.DB.get("img:" + iid, "arrayBuffer"))) return json({ ok: false, error: "No such photo" }, 404);
  const bytes = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
  if (bytes.length > 300000) return json({ ok: false, error: "Too large" }, 400);
  await env.DB.put("img:" + iid + ":t", bytes, { metadata: { ct: m[1] } });
  return json({ ok: true });
}
// A copy of the record to keep somewhere else. /admin/export is everything as it stands now; ?day=2026-12-01 is
// the copy the schedule kept that day (public record only); ?days=1 lists the days there is a copy for.
const BACKUP_DAYS = 60;
async function adminExport(url, request, env) {
  if (!(await isAdmin(request, env))) return json({ ok: false, error: "Not signed in" }, 401);
  if (url.searchParams.get("days")) {
    const r = await env.DB.list({ prefix: "bak:" });
    return json({ ok: true, days: r.keys.map(k => k.name.slice(4)).filter(validDate).sort().reverse() });
  }
  const day = url.searchParams.get("day") || "";
  let body, name;
  if (day) {
    if (!validDate(day)) return json({ ok: false, error: "Use a date like 2026-12-01." }, 400);
    body = await env.DB.get("bak:" + day);
    if (!body) return json({ ok: false, error: "There is no copy for that day." }, 404);
    name = "atlantic-street-record-" + day + ".json";
  } else {
    body = JSON.stringify({ exported: new Date().toISOString(), pub: await readDoc(env, "pub"), pend: await readListDoc(env, "pend"), held: await readListDoc(env, "held") });
    name = "atlantic-street-record-" + todayNY() + "-full.json";
  }
  return new Response(body, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Disposition": "attachment; filename=\"" + name + "\"" } });
}
// Once a day the schedule keeps a copy of the public record under bak:<day>, for BACKUP_DAYS days. The record lives
// in one database row; this is the way back from a mistaken edit or unpublish that is noticed later.
async function backupDaily(env, ctx, today) {
  if ((await readDoc(env, "sys")).lastBackup === today) return false;
  const pub = await readDoc(env, "pub");
  await env.DB.put("bak:" + today, JSON.stringify({ day: today, at: new Date().toISOString(), pub: pub }), { expirationTtl: BACKUP_DAYS * 86400 });
  // Noted only once the copy is written, so a failed write is tried again the next hour
  await mutateDoc(env, "sys", sys => { if (sys.lastBackup === today) return false; sys.lastBackup = today; }, ctx);
  return true;
}
async function adminImport(request, env, ctx) {
  const h = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type,X-Import-Key" };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (request.method !== "POST") return new Response(JSON.stringify({ ok: false, error: "POST only" }), { status: 405, headers: Object.assign({ "Content-Type": "application/json" }, h) });
  if (!env.IMPORT_KEY || request.headers.get("X-Import-Key") !== env.IMPORT_KEY) return new Response(JSON.stringify({ ok: false, error: "Not allowed" }), { status: 401, headers: Object.assign({ "Content-Type": "application/json" }, h) });
  let body; try { body = await request.json(); } catch (e) { return new Response(JSON.stringify({ ok: false, error: "Bad JSON" }), { status: 400, headers: Object.assign({ "Content-Type": "application/json" }, h) }); }
  const items = Array.isArray(body.items) ? body.items.slice(0, 200) : [];
  const ready = [];
  for (const it of items) {
    const kind = it.kind === "incident" ? "incident" : "report";
    const title = String(it.s || it.title || "").trim().slice(0, 140);
    const d = cleanDate(it.d);
    if (!title || !d) { ready.push(null); continue; }
    const imgs = [];
    for (const dataUrl of (Array.isArray(it.images) ? it.images.slice(0, 4) : [])) {
      const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
      if (!m) continue;
      const bytes = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
      if (bytes.length > 1500000) continue;
      const iid = id(); await env.DB.put("img:" + iid, bytes, { metadata: { ct: m[1] } }); imgs.push(iid);
    }
    const base = { id: id(), kind: kind, at: new Date().toISOString(), status: "pending", img: imgs, contact: String(it.source || "import").slice(0, 60), note: String(it.note || "").slice(0, 300), stack: "", copies: Math.max(1, parseInt(it.reporters, 10) || 1), src: String(it.source || "import").slice(0, 20), d: d };
    if (kind === "incident") {
      Object.assign(base, { c: CATS.includes(it.c) ? it.c : "other", t: ["U", "S", "N"].includes(it.t) ? it.t : "U", s: title, x: String(it.x || it.text || "").slice(0, 2000), w: cleanFloors(it.w || it.where), g: "", cat: CATS.includes(it.c) ? it.c : "other" });
    } else {
      Object.assign(base, { title: title, text: String(it.text || it.x || "").slice(0, 2000), where: cleanFloors(it.where || it.w), cat: CATS.includes(it.cat) ? it.cat : "other", anon: true, name: "" });
    }
    ready.push(base);
  }
  let added = 0, skipped = 0, total = 0;
  await mutateDoc(env, "pend", pend => {
    added = 0; skipped = 0;
    for (const base of ready) {
      if (!base) { skipped++; continue; }
      const title = base.s || base.title;
      if (pend.some(p => (p.s || p.title) === title && p.d === base.d)) { skipped++; continue; }
      pend.push(base); added++;
    }
    total = pend.length;
    if (!added) return false;
  }, ctx);
  return new Response(JSON.stringify({ ok: true, added: added, skipped: skipped, pending: total }), { headers: Object.assign({ "Content-Type": "application/json" }, h) });
}
async function admin(request, env) {
  if (!(await isAdmin(request, env))) {
    return html("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>Review sign-in</title><style>body{font-family:system-ui,sans-serif;max-width:420px;margin:80px auto;padding:0 20px;color:#1B2430}label{display:block;font-size:14px;margin:14px 0 4px}input{font:inherit;width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #AEB7C2;border-radius:8px}button{font:inherit;padding:10px 16px;border-radius:8px;border:1px solid #1B2430;background:#1B2430;color:#fff;cursor:pointer;margin-top:18px}p.small{font-size:13px;color:#5D6877}</style><h1>Review submissions</h1><form method=post action='/admin/login'><label for=u>Username</label><input id=u name=user autocomplete=username required><label for=p>Password</label><input id=p name=pass type=password autocomplete=current-password required><button>Sign in</button></form><p class=small>Signed-in sessions last 7 days.</p>", 200, { "X-Robots-Tag": "noindex" });
  }
  return html(ADMIN_HTML);
}

const ADMIN_HTML = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Review submissions</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;margin:0;background:#F4F6F8;color:#1B2430}
header{background:#16202B;color:#fff;padding:14px 20px;font-weight:600;display:flex;justify-content:space-between;align-items:center}
header a{color:#cbd5e1;text-decoration:none;font-weight:400;font-size:14px}
main{max-width:920px;margin:0 auto;padding:20px}
h2{font-size:18px;margin:26px 0 10px}
.item{background:#fff;border:1px solid #D8DDE3;border-radius:10px;padding:16px;margin:0 0 14px;display:grid;grid-template-columns:1fr 200px;gap:16px}
.item.pub,.item.row{grid-template-columns:1fr}
.meta{color:#5D6877;font-size:13px;margin:0 0 8px}
label{display:block;font-size:12px;color:#5D6877;margin:8px 0 3px}
input,select,textarea{font:inherit;font-size:14px;width:100%;box-sizing:border-box;border:1px solid #AEB7C2;border-radius:6px;padding:6px 8px;background:#fff}
input[type=date]{max-width:170px}
textarea{min-height:80px}
.row{display:flex;gap:10px;margin-top:12px;flex-wrap:wrap;align-items:center}
.row label{margin:0}
button{font:inherit;font-size:14px;padding:8px 14px;border-radius:8px;border:1px solid #1B2430;background:#1B2430;color:#fff;cursor:pointer}
button.secondary{background:#fff;color:#1B2430}
button.danger{background:#fff;color:#B91C1C;border-color:#B91C1C}
button.small{font-size:13px;padding:5px 10px}
button.link{background:none;border:none;color:#1D4ED8;padding:0 4px;font-size:13px;text-decoration:underline}
button:disabled{opacity:.6;cursor:default}
.thumbs img{width:100%;border-radius:8px;margin-bottom:8px;display:block}
.empty{color:#5D6877;padding:12px 0}
.toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#16202B;color:#fff;padding:10px 16px;border-radius:8px;font-size:14px;box-shadow:0 6px 20px rgba(0,0,0,.25);opacity:0;transition:opacity .2s;pointer-events:none;z-index:20}
.toast.on{opacity:1}
.item.flash{box-shadow:0 0 0 3px #C98A1B;transition:box-shadow .3s}
.pinned-flash{background:#FFF1B8;border-radius:6px;padding:2px 6px;transition:background .3s}
.status{font-size:14px;margin:10px 0 0;padding:10px 12px;border-radius:8px;background:#F4F6F8}
.status.open{background:#FDECEC}
.status strong{font-weight:600}
.chip{display:inline-block;font-size:12px;font-weight:600;padding:2px 8px;border-radius:99px;background:#E7EBF0;color:#1B2430;margin-left:8px;vertical-align:2px}
.chip.open{background:#B91C1C;color:#fff}
.updates{margin:8px 0 0;padding-left:18px;font-size:13px;color:#384250}
.updates li{margin:2px 0}
details.box{background:#fff;border:1px solid #D8DDE3;border-radius:10px;padding:12px 16px;margin:0 0 14px}
details.box summary{cursor:pointer;font-weight:600}
.grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px}
.gate{display:inline-block;background:#EEF2FF;color:#3730A3;border-radius:6px;padding:1px 6px}
#thumbState{font-size:13px;color:#5D6877;margin:0}
.thumbs figure,.photos figure{margin:0 0 8px}
.photos{display:flex;flex-wrap:wrap;gap:10px;margin:10px 0 0}
.photos figure{width:150px}
.photos img{width:150px;height:112px;object-fit:cover;border-radius:8px;display:block;margin-bottom:4px}
.warn{color:#B91C1C;font-weight:600}
a.dl{color:#1D4ED8;font-size:14px}
@media (max-width:700px){.item{grid-template-columns:1fr}.grid3{grid-template-columns:1fr 1fr}main{padding:14px}}
</style></head><body>
<header><span>Review submissions</span><span><a href="https://atlanticstreetresidents.com/">Site</a> &nbsp; <a href="/admin/logout">Sign out</a></span></header>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
<main>
<p id="thumbState" aria-live="polite"></p>
<p class="meta" id="alertsLine"></p>
<h2>Waiting for review <span id="pc"></span> <button class="secondary small" style="margin-left:12px" data-do="approveAll">Approve everything waiting</button></h2>
<div id="pending"></div>
<h2>Still going <span id="oc"></span></h2>
<p class="meta">Everything the site shows as still out, with a day count. Mark each one when it's fixed. Anything with no news for 3 days also gets a check-in email with the same two choices.</p>
<div id="openList"></div>
<details class="box" id="heldBox"><summary>Building emails not posted <span id="hc"></span></summary>
<p class="meta">Rent, parking, event and other announcements are kept off the site, and so is anything that names a person, unit or car. If one of these should be on the site, post it.</p>
<div id="held"></div></details>
<details class="box" id="addBox"><summary>Add an entry</summary>
<div class="grid3"><div><label for="nKind">Kind</label><select id="nKind"><option value="U">Outage</option><option value="S">Planned work</option><option value="N">Announcement</option><option value="report">Building issue (resident report)</option></select></div>
<div><label for="nCat">Category</label><select id="nCat"></select></div>
<div><label for="nW">Where</label><select id="nW"></select></div></div>
<label for="nS">Title</label><input id="nS" placeholder="e.g. Elevator out of service">
<label for="nX">Details</label><textarea id="nX" style="min-height:60px"></textarea>
<div class="grid3"><div><label for="nD">Started</label><input id="nD" type="date"></div>
<div><label for="nState">Still going?</label><select id="nState"><option value="open">Yes, still going</option><option value="resolved">No, it's fixed</option><option value="">Doesn't apply</option></select></div>
<div><label for="nE">Ended (optional)</label><input id="nE" type="date"></div></div>
<div class="row"><button data-do="addEntry">Add to the site</button></div></details>
<details class="box" id="bakBox"><summary>Copies of the record</summary>
<p class="meta">A copy of the public record is kept each day for 60 days. Download one now and then to keep somewhere else: together with the photos it is everything the site shows.</p>
<p><a class="dl" href="/admin/export">Download the record as it is now</a> <span class="meta">(includes what is waiting for review)</span></p>
<p class="meta" id="bakDays">Daily copies: open this box to list them.</p></details>
<h2>Active now banner</h2>
<div class="item pub"><div><p class="meta">"Active now" on the site lists everything marked still going, plus outages from the last 3 days and building issues from the last 7 days that have no status. Per item, use the Banner setting below to force something in or out. To replace the whole list with your own wording, type it here; leave it empty to go back to automatic.</p>
<label for="bannerText">Custom banner text (optional)</label><textarea id="bannerText" style="min-height:52px"></textarea>
<div class="row"><button data-do="saveBanner">Save banner</button><span id="bannerState" class="meta" style="margin:0"></span></div>
<div id="bannerNow" style="margin-top:12px;font-size:14px"></div></div></div>
<h2>Published (edit and save, or unpublish) <span id="pubc"></span></h2>
<div style="margin:0 0 12px"><label for="pubq">Search published items</label><input id="pubq" placeholder="e.g. Tesla, elevator, garage" style="max-width:420px"></div>
<div id="published"></div>
</main>
<script>
var CATS={water:"Hot water & plumbing",hvac:"Heating & cooling",elev:"Elevators",win:"Windows & exterior",fire:"Fire & life safety",amen:"Amenities & systems",garage:"Garage & common areas",pm:"Preventive maintenance",clean:"Cleaning",you:"Resident tickets",other:"Other"};
var CATS_NOTICKET={};Object.keys(CATS).forEach(function(k){if(k!=="you")CATS_NOTICKET[k]=CATS[k];});
var WHERE=["Upper floors","Floors 6–16","Floors 17–26","Whole building","Garage","Amenities","Exterior","Lobby"];
var PLACES=["All units","Pool","Sky Terrace","Package","Gym","Yoga","Trash Chute","Driveway","Entrance","Street","Corridor"];
var TYPES={U:"Outage",S:"Planned work",N:"Announcement"};
var MON=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
var D={pending:[],incidents:[],reports:[],held:[]},BY={},TODAY=new Date().toISOString().slice(0,10);
function esc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}
function opt(list,sel){return Object.keys(list).map(function(k){return '<option value="'+k+'"'+(k===sel?' selected':'')+'>'+esc(list[k])+'</option>';}).join("");}
function wopt(sel){var l=WHERE.slice();if(sel&&l.indexOf(sel)<0)l.unshift(sel);return l.map(function(w){return '<option'+(w===sel?' selected':'')+'>'+esc(w)+'</option>';}).join("")+'<option value="__other">Another floor or range…</option>';}
// Choosing "Another floor or range" turns the list into a box to type in: "Floors 12–14" or "17th floor"
function typeWhere(sel,v){var i=document.createElement("input");i.name=sel.name;if(sel.id)i.id=sel.id;i.setAttribute("aria-label","Where");i.placeholder="Floors 12–14, or 17th floor";i.value=v||"";i.defaultValue=sel.getAttribute("data-was")||"";sel.parentNode.replaceChild(i,sel);return i;}
document.addEventListener("change",function(ev){var f=ev.target;if(f&&f.tagName==="SELECT"&&(f.name==="w"||f.id==="nW")&&f.value==="__other")typeWhere(f,"").focus();});
function whereOk(v){v=String(v||"").trim();return WHERE.concat(PLACES).some(function(w){return w.toLowerCase()===v.toLowerCase();})||/^floors? \d{1,2}\s*(–|—|-|to|through)\s*(\d{1,2}|P2)$/i.test(v)||/^\d{1,2}(st|nd|rd|th)? floor$/i.test(v)||/^floor \d{1,2}$/i.test(v);}
function whereBad(el,v){if(v===null||whereOk(v)||(el&&el.getAttribute("data-w")===v))return false;alert("Where: choose a place from the list, or type a range like Floors 12–14 or one floor like 17th floor.");return true;}
function isDate(v){return /^\d{4}-\d{2}-\d{2}$/.test(String(v||""));}
function fmtD(d){var m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(d||"");if(!m)return d||"";var s=MON[+m[2]-1]+" "+(+m[3]);return m[1]===TODAY.slice(0,4)?s:s+", "+m[1];}
function days(a,b){return Math.round((Date.parse(b+"T12:00:00Z")-Date.parse(a+"T12:00:00Z"))/86400000);}
function isRep(it){return it.title!==undefined;}
function lastConf(it){var l=it.confirmed||"";(it.updates||[]).forEach(function(u){if(u&&u.d>l)l=u.d;});return l;}
function post(body){return fetch("/admin/act",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}).then(function(r){return r.json();});}
function toast(msg){var t=document.getElementById("toast");t.textContent=msg;t.classList.add("on");clearTimeout(t._h);t._h=setTimeout(function(){t.classList.remove("on");},2800);}
function flash(iid){var c=document.querySelector('#published .item[data-id="'+iid+'"]')||document.querySelector('.item[data-id="'+iid+'"]');if(c){c.classList.add("flash");setTimeout(function(){c.classList.remove("flash");},3000);}}
function loadFailed(why){document.getElementById("pending").innerHTML='<p class="empty">The review page could not load ('+esc(why)+'). Reload in a minute.</p>';}
// What has been typed into a card and not saved yet, by list, entry and field. Every action redraws the lists, and
// so does the search box; the typing is put back afterwards.
var EDITS={};
function cardKey(c){var s=c.closest("#pending,#published,#openList,#held");return (s?s.id:"")+"|"+c.getAttribute("data-id");}
function fieldWas(f){if(f.tagName!=="SELECT")return f.defaultValue;var o=Array.prototype.filter.call(f.options,function(o){return o.defaultSelected;})[0]||f.options[0];return o?o.value:"";}
function noteEdits(){
  Array.prototype.forEach.call(document.querySelectorAll(".item[data-id]"),function(c){
    Array.prototype.forEach.call(c.querySelectorAll("input[name],textarea[name],select[name]"),function(f){var k=cardKey(c)+"|"+f.name;if(f.value!==fieldWas(f)&&f.value!=="__other")EDITS[k]=f.value;else delete EDITS[k];});
  });
}
function putEdits(){
  Object.keys(EDITS).forEach(function(k){
    var p=k.split("|"),list=document.getElementById(p[0]);if(!list)return;
    var c=Array.prototype.filter.call(list.querySelectorAll(".item[data-id]"),function(x){return x.getAttribute("data-id")===p[1];})[0];if(!c)return;
    var f=c.querySelector('[name="'+p[2]+'"]');if(!f)return;
    if(f.tagName==="SELECT"&&!Array.prototype.some.call(f.options,function(o){return o.value===EDITS[k];})){if(f.name==="w"){f.setAttribute("data-was",fieldWas(f));typeWhere(f,EDITS[k]);}return;}
    f.value=EDITS[k];
  });
}
// After a save, what is in the card is what is stored: nothing in it counts as unsaved any more
function settle(el,names){if(!el)return;names.forEach(function(n){var f=el.querySelector('[name="'+n+'"]');if(!f)return;delete EDITS[cardKey(el)+"|"+n];if(f.tagName==="SELECT")Array.prototype.forEach.call(f.options,function(o){o.defaultSelected=o.selected;});else f.defaultValue=f.value;});}
function load(){
  return fetch("/admin/list").then(function(r){if(r.status===401){location.href="/admin";return null;}return r.json().catch(function(){return {ok:false};});}).then(function(d){
    if(!d)return;
    if(!d.ok){loadFailed(d.error||"server error");return;}
    noteEdits();
    D=d;TODAY=d.today||TODAY;BY={};
    d.incidents.concat(d.reports).forEach(function(x){BY[x.id]=x;});
    d.pending.forEach(function(x){BY["p:"+x.id]=x;});
    document.getElementById("pc").textContent="("+d.pending.length+")";
    document.getElementById("pending").innerHTML=d.pending.length?d.pending.map(card).join(""):'<p class="empty">Nothing waiting. New submissions also arrive by email with approve and reject links.</p>';
    var open=d.incidents.concat(d.reports).filter(function(x){return x.status==="open";}).sort(function(a,b){return String(a.d).localeCompare(String(b.d));});
    document.getElementById("oc").textContent="("+open.length+")";
    document.getElementById("openList").innerHTML=open.length?open.map(openRow).join(""):'<p class="empty">Nothing is marked as still going.</p>';
    var held=d.held||[];
    document.getElementById("hc").textContent="("+held.length+")";
    document.getElementById("held").innerHTML=held.length?held.map(heldRow).join(""):'<p class="empty">None so far.</p>';
    document.getElementById("alertsLine").textContent=d.alerts?(d.alerts.on?"Email alerts are on: "+d.alerts.confirmed+" subscribed, "+d.alerts.waiting+" waiting to confirm.":"Email alerts are off. The site hides the sign-up until the ALERTS variable is set to on."):"";
    document.getElementById("bannerText").value=(d.banner&&d.banner.text)||"";
    document.getElementById("bannerState").textContent=(d.banner&&d.banner.text)?"Custom text is showing on the site.":"Automatic.";
    renderBannerNow(d);
    window.__pubItems=d.incidents.concat(d.reports).sort(function(a,b){return String(b.d||"").localeCompare(String(a.d||""))||String(b.at||"").localeCompare(String(a.at||""));});
    renderPublished();
    Object.keys(EDITS).forEach(function(k){var p=k.split("|");if(!BY[p[1]]&&!BY["p:"+p[1]])delete EDITS[k];});
    putEdits();
  }).catch(function(e){loadFailed(e&&e.message?e.message:"network error");});
}
function kindOf(it){
  if(isRep(it))return "building issue";
  if(it.c==="you")return "resident ticket";
  var t=TYPES[it.t]?TYPES[it.t].toLowerCase():"entry";
  return t+(it.src==="discord"?" (from Discord)":it.src==="admin"?" (added here)":it.via==="resident"?" (forwarded)":it.src==="email"?" (building email)":"");
}
function statusBox(it){
  var rep=isRep(it),show=rep||it.status||(it.c!=="you"&&it.t==="U");
  if(!show)return "";
  var line;
  if(it.status==="open"){var n=days(String(it.d).slice(0,10),TODAY)+1,l=lastConf(it);line="<strong>Still going</strong> since "+esc(fmtD(it.d))+" · day "+n+(l&&l!==it.d?" · last confirmed "+esc(fmtD(l)):"");}
  else if(it.status==="resolved")line="<strong>Resolved</strong> "+esc(fmtD(it.e||it.d))+(it.dur?" ("+esc(it.dur)+")":"");
  else if(it.e)line="Ended "+esc(fmtD(it.e))+" (no status set)";
  else line="No status: the site shows it on "+esc(fmtD(it.d))+" only";
  var ups=(it.updates||[]).slice().sort(function(a,b){return String(b.d).localeCompare(String(a.d));});
  return '<div class="status'+(it.status==="open"?" open":"")+'">'+line+
    '<div class="row" style="margin-top:8px"><button class="small'+(it.status==="open"?" secondary":"")+'" data-do="still">Still out</button><span class="meta" style="margin:0">or fixed on</span><input type="date" name="fixedOn" value="'+TODAY+'" max="'+TODAY+'" aria-label="Fixed on"><button class="small secondary" data-do="fixed">Mark resolved</button></div>'+
    (ups.length?'<ul class="updates">'+ups.map(function(u){return '<li>'+esc(fmtD(u.d))+': '+esc(u.text)+' <button class="link" data-do="rmUpdate" data-d="'+esc(u.d)+'" data-text="'+esc(u.text)+'">remove</button></li>';}).join("")+'</ul>':'')+
    '<div class="row" style="margin-top:8px"><input name="upd" aria-label="Add an update" placeholder="Add an update, e.g. Part arrived; repair set for Friday" style="flex:1;min-width:200px"><button class="small secondary" data-do="addUpdate">Add update</button></div></div>';
}
function openRow(it){
  var where=it.w||it.where||"";
  return '<div class="item row" data-id="'+esc(it.id)+'"><div><a href="#pub-'+esc(it.id)+'" style="color:inherit"><strong>'+esc(it.s||it.title)+'</strong></a>'+(where?' <span class="meta">('+esc(where)+')</span>':'')+statusBox(it)+'</div></div>';
}
function heldRow(h){
  return '<div class="item row" data-id="'+esc(h.id)+'"><div><p class="meta">'+esc(fmtD(h.d))+' · held as <span class="gate">'+esc(h.why)+'</span></p><strong>'+esc(h.s)+'</strong>'+(h.x?'<p class="meta" style="margin-top:6px">'+esc(h.x)+'</p>':'')+
    '<div class="row"><button class="small" data-do="postHeld">Post it on the site</button><button class="small danger" data-do="dropHeld">Remove from this list</button></div></div></div>';
}
function card(it){
  if(it.kind==="confirm"){
    var ref=BY[it.ref];
    return '<div class="item row" data-id="'+esc(it.id)+'" data-pending="1"><div><p class="meta">One-tap answer from the site · '+esc(String(it.at||"").slice(0,16).replace("T"," "))+' · '+(it.copies>1?it.copies+' taps':'1 tap')+'</p><strong>'+esc(it.s)+'</strong>'+
      (ref?'<p class="meta" style="margin-top:6px">On the site since '+esc(fmtD(ref.d))+(ref.status==="open"?', shown as still going':'')+'. Approving '+(it.state==="resolved"?'marks it resolved on '+esc(fmtD(it.d))+'.':'keeps it open and adds the update “Residents confirm it is still out.” dated '+esc(fmtD(it.d))+'.')+'</p>':'<p class="meta" style="margin-top:6px">The entry it is about is no longer on the site. Reject this.</p>')+
      '<div class="row"><button data-do="approve">Approve</button><button class="danger" data-do="reject">Reject</button></div></div></div>';
  }
  var kind=(it.src==="discord"?"Discord ":"")+(it.kind==="report"?"Report":(it.kind==="incident"?(it.via===""?"Building email":"Notice"):"Ticket"));
  var who=it.kind==="report"?(it.anon?"anonymous":(it.name||"no name")):"";
  var state=it.state||"";
  return '<div class="item" data-id="'+esc(it.id)+'" data-pending="1" data-w="'+esc(it.w||it.where)+'"><div>'+
   '<p class="meta">'+kind+(who?" from "+esc(who):"")+' filed '+esc(String(it.at||"").slice(0,16).replace("T"," "))+(it.stack?' from the '+esc(it.stack)+' line':'')+(it.contact?' (from: '+esc(it.contact)+')':'')+(it.copies>1?' · reported by '+it.copies+' people':'')+(it.lang==="es"?' · sent in Spanish':'')+(it.note?'<br>Note from sender: '+esc(it.note):'')+(it.gate?'<br>Why it is here: <span class="gate">'+esc(it.gate)+'</span>':'')+(it.flag==="unit"?'<br><span class="warn">Check before approving: the words may name an apartment.</span>':'')+'</p>'+
   '<label>Title</label><input aria-label="Title" name="s" value="'+esc(it.s||it.title)+'">'+
   '<label>Description</label><textarea aria-label="Description" name="x">'+esc(it.x||it.text)+'</textarea>'+
   '<div class="grid3"><div><label>Category</label><select aria-label="Category" name="cat">'+opt(CATS_NOTICKET,it.kind==="incident"?(it.c||it.cat):it.cat)+'</select></div><div><label>Where</label><select aria-label="Where" name="w">'+wopt(it.w||it.where)+'</select></div><div><label>Date</label><input aria-label="Date" name="d" value="'+esc(it.d)+'"></div></div>'+
   '<div class="grid3">'+(it.kind==="incident"?'<div><label>Type</label><select aria-label="Type" name="t">'+opt(TYPES,it.t||"N")+'</select></div>':'')+
   ('<div><label>Still happening?</label><select aria-label="Still happening?" name="state"><option value="open"'+(state==="open"?" selected":"")+'>Yes, still going</option><option value="resolved"'+(state==="resolved"?" selected":"")+'>No, fixed</option><option value=""'+(state===""?" selected":"")+'>Not sure / doesn\'t apply</option></select></div><div><label>Fixed on (optional)</label><input type="date" aria-label="Fixed on (optional)" name="end" value="'+esc(it.end||"")+'"></div>')+'</div>'+
   '<div class="row"><button data-do="approve">Approve and publish</button><button class="danger" data-do="reject">Reject</button></div>'+
   '</div><div class="thumbs">'+photos(it)+'</div></div>';
}
function photos(it){return (it.img||[]).map(function(i,n){return '<figure><a href="/img/'+esc(i)+'" target="_blank" rel="noopener"><img src="/img/'+esc(i)+'?s=t" alt="Photo '+(n+1)+'" loading="lazy"></a><button class="link" data-do="rmPhoto" data-img="'+esc(i)+'">Remove this photo</button></figure>';}).join("");}
function pubCard(it){
  var rep=isRep(it);
  var cat=rep?it.cat:(it.c==="you"?it.cat:it.c);
  return '<div class="item pub" data-id="'+esc(it.id)+'" id="pub-'+esc(it.id)+'" data-w="'+esc(it.w||it.where)+'"><div><p class="meta">'+esc(it.d)+' · '+esc(kindOf(it))+(it.name?" from "+esc(it.name):"")+(it.copies>1?" (reported by "+it.copies+" people)":"")+'</p><strong>'+esc(it.s||it.title)+'</strong>'+(it.status==="open"?'<span class="chip open">Still going</span>':'')+
   statusBox(it)+
   '<label>Title</label><input aria-label="Title" name="s" value="'+esc(it.s||it.title)+'">'+
   '<label>Description</label><textarea aria-label="Description" name="x">'+esc(it.x||it.text)+'</textarea>'+
   '<div class="grid3"><div><label>Category</label><select aria-label="Category" name="cat">'+opt(CATS_NOTICKET,cat)+'</select></div><div><label>Where</label><select aria-label="Where" name="w">'+wopt(it.w||it.where)+'</select></div><div><label>Date</label><input aria-label="Date" name="d" value="'+esc(it.d)+'"></div></div>'+
   (!rep&&it.c!=="you"?'<div class="grid3"><div><label>Type</label><select aria-label="Type" name="t">'+opt(TYPES,it.t||"N")+'</select></div></div>':'')+
   '<div class="row"><label>'+(rep?"Resolved on":"Ended on")+'</label><input name="e" aria-label="End date" style="max-width:150px" value="'+esc(it.e||"")+'" placeholder="YYYY-MM-DD"><button class="secondary" data-do="setEnd">'+(rep?"Save resolved date":"Save end date")+'</button></div>'+
   '<div class="row"><span class="meta" style="margin:0">Banner: '+bannerState(it)+'</span>'+
   (it.banner==="pin"?'<button class="secondary" data-do="banner" data-mode="hide">Remove from banner</button><button class="secondary" data-do="banner" data-mode="">Set automatic</button>':
   '<label>Until (optional)</label><input aria-label="Until (optional)" name="pu" style="max-width:150px" value="" placeholder="YYYY-MM-DD"><button data-do="banner" data-mode="pin">Add to banner</button>'+(it.banner==="hide"?'<button class="secondary" data-do="banner" data-mode="">Set automatic</button>':'<button class="secondary" data-do="banner" data-mode="hide">Never show</button>'))+'</div>'+
   ((it.img||[]).length?'<div class="photos">'+photos(it)+'</div>':'')+
   '<div class="row"><button data-do="save">Save changes</button><button class="danger" data-do="unpub">Unpublish</button></div></div></div>';
}
function bannerState(it){
  if(it.banner==="hide")return "never shown";
  if(it.banner==="pin")return "showing"+(it.pinUntil?" until "+esc(it.pinUntil):" (no expiration)");
  return "automatic";
}
function renderPublished(){
  var q=(document.getElementById("pubq").value||"").trim().toLowerCase();
  var items=(window.__pubItems||[]).filter(function(it){if(!q)return true;var hay=((it.s||it.title||"")+" "+(it.x||it.text||"")+" "+(it.w||it.where||"")+" "+(it.d||"")).toLowerCase().replace(/[–—]/g,"-");return hay.indexOf(q.replace(/[–—]/g,"-"))>=0;});
  document.getElementById("pubc").textContent="("+items.length+(q?" of "+(window.__pubItems||[]).length:"")+")";
  document.getElementById("published").innerHTML=items.length?items.map(pubCard).join(""):'<p class="empty">'+(q?"Nothing matches that search.":"Nothing published yet.")+'</p>';
}
document.getElementById("pubq").addEventListener("input",function(){noteEdits();renderPublished();putEdits();});
function renderBannerNow(d){
  function daysAgo(x){return days(String(x).slice(0,10),TODAY);}
  function isPinned(x){return x.banner==="pin"&&(!x.pinUntil||x.pinUntil>=TODAY);}
  var all=d.incidents.map(function(x){return {kind:"incident",x:x};}).concat(d.reports.map(function(x){return {kind:"report",x:x};}));
  var pinned=all.filter(function(o){return isPinned(o.x);});
  var auto=all.filter(function(o){var x=o.x;if(x.banner==="hide"||isPinned(x)||!x.d||String(x.d)>TODAY)return false;if(x.status==="open")return true;if(x.status)return false;var a=daysAgo(x.d);return o.kind==="incident"?(x.t==="U"&&!x.e&&a<=3):(!x.e&&a<=7);});
  function name(o){return esc(o.x.s||o.x.title)+(o.x.pinUntil?" (until "+esc(o.x.pinUntil)+")":(o.x.banner==="pin"?" (no expiration)":""));}
  var h=(d.banner&&d.banner.text)?'<p class="meta">Custom text is showing first, followed by up to three of the items below.</p>':'';
  h+='<p style="margin:6px 0"><span id="pinnedLine"><strong>Pinned:</strong> '+(pinned.length?pinned.map(name).join("; "):"none")+'</span></p>';
  h+='<p style="margin:6px 0"><strong>Automatic right now:</strong> '+(auto.length?auto.map(name).join("; "):"none")+'</p>';
  h+='<p class="meta">The site shows up to four items, most recently confirmed first.</p>';
  document.getElementById("bannerNow").innerHTML=h;
}
function val(el,n){var f=el.querySelector('[name='+n+']');return f?f.value:null;}
function after(r,msg,iid){if(!r||!r.ok){alert((r&&r.error)||"That didn't work. Try again.");return load();}return load().then(function(){if(msg)toast(msg);if(iid)flash(iid);});}
var ACT={
  approveAll:function(){if(!confirm("Approve and publish every item waiting for review?"))return;return post({action:"approveAll"}).then(function(r){return after(r,(r.approved||0)+" published");});},
  approve:function(b,el,iid){return modPending(b,el,iid,"approve");},
  reject:function(b,el,iid){return modPending(b,el,iid,"reject");},
  still:function(b,el,iid){return post({action:"setStatus",id:iid,status:"open"}).then(function(r){return after(r,"Marked as still out",iid);});},
  fixed:function(b,el,iid){var e=val(el,"fixedOn")||TODAY;if(!isDate(e)){alert("Pick the date it was fixed.");return;}return post({action:"setStatus",id:iid,status:"resolved",e:e}).then(function(r){return after(r,"Marked as resolved on "+fmtD(e),iid);});},
  addUpdate:function(b,el,iid){var t=(val(el,"upd")||"").trim();if(!t){alert("Type the update first.");return;}return post({action:"addUpdate",id:iid,text:t}).then(function(r){if(r&&r.ok){el.querySelector("[name=upd]").value="";settle(el,["upd"]);}return after(r,"Update added",iid);});},
  rmUpdate:function(b,el,iid){if(!confirm("Remove this update?"))return;return post({action:"removeUpdate",id:iid,d:b.getAttribute("data-d"),text:b.getAttribute("data-text")}).then(function(r){return after(r,"Update removed",iid);});},
  save:function(b,el,iid){var edit={s:val(el,"s"),x:val(el,"x"),cat:val(el,"cat"),w:val(el,"w"),d:val(el,"d")};if(whereBad(el,edit.w))return;var t=val(el,"t");if(t)edit.t=t;return post({action:"editPub",id:iid,edit:edit}).then(function(r){if(r&&r.ok)settle(el,["s","x","cat","w","d","t"]);return after(r,"Saved",iid);});},
  unpub:function(b,el,iid){var n=el.querySelectorAll(".photos img").length;if(!confirm("Remove this from the public site?"+(n?" Its "+(n===1?"photo is":n+" photos are")+" deleted for good as well.":"")))return;return post({action:"unpublish",id:iid}).then(function(r){return after(r,"Unpublished");});},
  rmPhoto:function(b,el,iid){if(!confirm("Remove this photo for good? It comes off the site and out of storage."))return;return post({action:"removePhoto",id:iid,img:b.getAttribute("data-img")}).then(function(r){return after(r,"Photo removed",iid);});},
  setEnd:function(b,el,iid){var e=(val(el,"e")||"").trim();if(e&&!isDate(e)){alert("Use a date like 2026-10-20, or leave it empty.");return;}return post({action:"setEnd",id:iid,e:e}).then(function(r){if(r&&r.ok)settle(el,["e"]);return after(r,e?"End date saved":"End date cleared",iid);});},
  banner:function(b,el,iid){var mode=b.getAttribute("data-mode"),pu=el.querySelector("[name=pu]"),until=(mode==="pin"&&pu)?pu.value.trim():"";if(mode==="pin"&&until&&!isDate(until)){alert("Use a date like 2026-09-30, or leave it empty for no expiration.");return;}var msg=mode==="pin"?("Added to the banner"+(until?" until "+until:" (no expiration)")):(mode==="hide"?"Removed from the banner":"Set to automatic");return post({action:"editPub",id:iid,edit:{banner:mode,pinUntil:until}}).then(function(r){if(r&&r.ok&&pu){pu.value="";settle(el,["pu"]);}return after(r,msg,iid).then(function(){var pl=document.getElementById("pinnedLine");if(pl){pl.classList.add("pinned-flash");setTimeout(function(){pl.classList.remove("pinned-flash");},3000);}});});},
  saveBanner:function(){var t=document.getElementById("bannerText").value;return post({action:"setBanner",text:t}).then(function(r){return after(r,r&&r.banner?"Custom banner saved":"Banner set to automatic");});},
  postHeld:function(b,el,iid){if(!confirm("Post this building email on the site?"))return;return post({action:"publishHeld",id:iid}).then(function(r){return after(r,"Posted. Edit it below if needed.");});},
  dropHeld:function(b,el,iid){return post({action:"dropHeld",id:iid}).then(function(r){return after(r,"Removed from the list");});},
  addEntry:function(){
    var k=document.getElementById("nKind").value,s=document.getElementById("nS").value.trim(),dd=document.getElementById("nD").value,e=document.getElementById("nE").value;
    if(!s||!isDate(dd)){alert("Add a title and the start date.");return;}
    if(e&&e<dd){alert("The end date is before the start date.");return;}
    if(whereBad(null,document.getElementById("nW").value))return;
    var entry={kind:k==="report"?"report":"incident",t:k==="report"?"":k,s:s,x:document.getElementById("nX").value,cat:document.getElementById("nCat").value,w:document.getElementById("nW").value,d:dd,e:e,status:document.getElementById("nState").value};
    return post({action:"addEntry",entry:entry}).then(function(r){if(r&&r.ok){document.getElementById("nS").value="";document.getElementById("nX").value="";document.getElementById("nE").value="";}return after(r,"Added to the site",r&&r.id);});
  }
};
function modPending(b,el,iid,action){
  var edit={s:val(el,"s"),x:val(el,"x"),cat:val(el,"cat"),w:val(el,"w"),d:val(el,"d")};
  if(action==="approve"&&whereBad(el,edit.w))return;
  var t=val(el,"t");if(t)edit.t=t;
  var st=val(el,"state");if(st!==null)edit.state=st;
  var en=val(el,"end");if(en!==null)edit.e=en;
  return post({action:action,id:iid,edit:edit}).then(function(r){return after(r,action==="approve"?"Published":"Rejected");});
}
document.addEventListener("click",function(ev){
  var b=ev.target.closest("[data-do]");if(!b)return;
  var f=ACT[b.getAttribute("data-do")];if(!f)return;
  ev.preventDefault();
  var el=b.closest("[data-id]"),iid=el?el.getAttribute("data-id"):"";
  b.disabled=true;
  Promise.resolve(f(b,el,iid)).then(function(){b.disabled=false;},function(){b.disabled=false;alert("That didn't work. Check your connection and try again.");});
});
document.getElementById("bakBox").addEventListener("toggle",function(){
  var box=this,out=document.getElementById("bakDays");if(!box.open||box._got)return;box._got=true;
  fetch("/admin/export?days=1").then(function(r){return r.json();}).then(function(d){
    if(!d||!d.ok){out.textContent="The list of daily copies could not be read.";box._got=false;return;}
    out.innerHTML=d.days.length?"Daily copies (the public record at the start of that day): "+d.days.map(function(x){return '<a class="dl" href="/admin/export?day='+esc(x)+'">'+esc(fmtD(x))+'</a>';}).join(" · "):"No daily copy yet. The first is made within a day of this version going live.";
  }).catch(function(){out.textContent="The list of daily copies could not be read.";box._got=false;});
});
document.getElementById("nCat").innerHTML=opt(CATS_NOTICKET,"elev");
document.getElementById("nW").innerHTML=wopt("Whole building");
// Photos sent before thumbnails existed: make a small copy here once, so the public page loads faster
function makeThumbs(){
  fetch("/admin/thumbs").then(function(r){return r.json();}).then(function(d){
    if(!d||!d.ok||!d.ids||!d.ids.length)return;
    var ids=d.ids.slice(0,80),i=0,done=0,st=document.getElementById("thumbState");
    function next(){
      if(i>=ids.length){st.textContent=done?"Made "+done+" photo previews.":"";setTimeout(function(){st.textContent="";},5000);return;}
      var iid=ids[i++];st.textContent="Making small photo previews: "+i+" of "+ids.length;
      var img=new Image();
      img.onload=function(){
        try{var s=Math.min(1,480/Math.max(img.naturalWidth,img.naturalHeight)),c=document.createElement("canvas");c.width=Math.max(1,Math.round(img.naturalWidth*s));c.height=Math.max(1,Math.round(img.naturalHeight*s));c.getContext("2d").drawImage(img,0,0,c.width,c.height);
          fetch("/admin/thumb",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:iid,data:c.toDataURL("image/jpeg",0.72)})}).then(function(r){return r.json();}).then(function(r){if(r&&r.ok)done++;next();},next);
        }catch(e){next();}
      };
      img.onerror=next;img.src="/img/"+encodeURIComponent(iid);
    }
    next();
  }).catch(function(){});
}
load().then(function(){document.getElementById("nD").value=TODAY;if(location.hash){var t=document.querySelector(location.hash);if(t)t.scrollIntoView();}setTimeout(makeThumbs,800);});
</script></body></html>`;

// ---------- email ingestion ----------
const IGNORE_SENDERS = /noreply@google\.com|forwarding-noreply|mailer-daemon|postmaster@|no-reply@cloudflare|noreply@github|@squarespace\.com|@proton\.me.*notify|noreply@atlanticstreetresidents/i;
const BUILDING = /rentcafe\.com|greystar\.com|bozzuto\.com|atlantic ?station/i;

function trustedList(env) {
  return String(env.TRUSTED_SENDERS || env.OWNER_EMAIL || "").toLowerCase().split(/[,\s]+/).filter(Boolean);
}
// Only the envelope sender counts: the From line and the forwarding headers are written by whoever sends the mail.
// Gmail's auto-forward sends as you+caf_=...@gmail.com, so a +tag is ignored.
function isTrusted(env, parsed, message) {
  const t = trustedList(env);
  const from = String(message.from || "").trim().toLowerCase().replace(/^<|>$/g, "");
  const m = /^([^@+\s]+)(?:\+[^@\s]*)?@([^@\s]+)$/.exec(from);
  return !!(t.length && m && (t.includes(m[1] + "@" + m[2]) || t.includes(from)));
}
function senderAddress(parsed, message) {
  const m = /<([^>]+)>/.exec(parsed.from || "") || /([^\s<>]+@[^\s<>]+)/.exec(parsed.from || "");
  return (m ? m[1] : (message.from || "")).toLowerCase();
}
// Unwrap a forwarded message (Gmail, Apple Mail, Outlook) into {subject, date, from, body, note}
function extractForwarded(subject, text) {
  const m = /(-{2,}\s*Forwarded message\s*-{2,}|Begin forwarded message:|-{2,}\s*Original Message\s*-{2,}|-{2,}\s*Forwarded by[^\n]*-{2,})/i.exec(text);
  const fwdSubject = /^\s*(fwd?|fw)\s*:/i.test(subject);
  if (!m && !fwdSubject) return null;
  let note = m ? text.slice(0, m.index).trim() : "";
  let rest = m ? text.slice(m.index + m[0].length) : text;
  const out = { subject: cleanSubject(subject), date: null, from: "", body: rest, note: note.slice(0, 300) };
  const lines = rest.split("\n");
  let i = 0, seen = 0;
  while (i < lines.length && i < 14) {
    const l = lines[i].trim();
    if (!l) { if (seen) break; i++; continue; }
    const h = /^(From|Date|Sent|Subject|To|Cc|Reply-To)\s*:\s*(.*)$/i.exec(l);
    if (!h) { if (seen) break; i++; continue; }
    seen++;
    const k = h[1].toLowerCase(), v = h[2].trim();
    if (k === "from") out.from = v;
    else if (k === "subject") out.subject = cleanSubject(v);
    else if (k === "date" || k === "sent") { const d = looseDate(v); if (d) out.date = d; }
    i++;
  }
  if (seen) out.body = lines.slice(i).join("\n").trim();
  return out;
}
// A forwarded "Date:" line; Gmail and Outlook give no time zone, and the time they show is New York's
function looseDate(v) {
  const s = String(v || "").replace(/ at /i, " ").replace(/\s+\(.*\)$/, "").trim();
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  if (/\b(GMT|UTC|UT|[ECMP][SD]T)\b|[+-]\d{2}:?\d{2}\b|\dZ\b/i.test(s)) return d;
  const t = d.getTime();
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(d);
  const g = k => +p.find(x => x.type === k).value;
  const offset = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - t;
  return new Date(t - offset);
}
function norm(s) { return String(s || "").toLowerCase().replace(/^\s*((fwd?|re|fw)\s*:\s*)+/i, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim(); }
function sameEvent(a, b) {
  if (!a || !b) return false;
  if (a.c && b.c && a.c !== b.c) return false;
  if (a.d && b.d && Math.abs(daysBetween(a.d, b.d)) > 1) return false;
  return norm(a.s) === norm(b.s) || similar(a.s || "", b.s || "");
}

async function ingestEmail(message, env, ctx) {
  const raw = await new Response(message.raw).text();
  const parsed = parseMime(raw);
  const sender = senderAddress(parsed, message);
  if (IGNORE_SENDERS.test(sender) || IGNORE_SENDERS.test(parsed.from || "")) return;
  const trusted = isTrusted(env, parsed, message);
  console.log("email from " + String(message.from || "?") + " trusted=" + trusted);
  const fwd = extractForwarded(parsed.subject, parsed.text);
  const origin = fwd ? fwd : { subject: cleanSubject(parsed.subject), date: parsed.date, from: parsed.from || "", body: parsed.text, note: "" };
  if (!origin.date) origin.date = parsed.date;
  const text = String(origin.body || "").slice(0, 6000);
  const subject = origin.subject || "Building notice";
  const isBuilding = BUILDING.test(origin.from + " " + (parsed.headers["x-forwarded-for"] || "") + " " + text.slice(0, 500)) || BUILDING.test(parsed.from || "");
  const sentAt = origin.date && !isNaN(origin.date.getTime()) ? origin.date : new Date();
  const date = todayNY(sentAt);
  const envelope = String(message.from || "").trim().toLowerCase().slice(0, 120);
  if (isBuilding) return ingestNotice(env, ctx, { subject: subject, text: text, sentAt: sentAt, date: date, trusted: trusted, sender: BUILDING.test(sender) && envelope ? envelope : sender, note: origin.note || "" });

  // Not a building notice: a resident (or you) writing directly
  const hay2 = (subject + " " + text.slice(0, 1200)).toLowerCase();
  const rep = { kind: "report", title: subject.slice(0, 140), text: firstSentences(text, 1200), where: reportWhere(floorsOf(hay2, classify(hay2))), cat: classify(hay2), d: date, anon: true, name: "", img: [] };
  if (trusted) {
    await mutateDoc(env, "pub", pub => {
      if (pub.reports.some(r => sameEvent({ s: r.title, d: r.d }, { s: rep.title, d: rep.d }))) return false;
      pub.reports.unshift({ id: id(), d: rep.d, title: rep.title, text: rep.text, where: rep.where, cat: rep.cat, img: [], anon: true, name: "", at: new Date().toISOString(), via: "email" });
    }, ctx);
    return;
  }
  return reviewCandidate(env, ctx, rep, sender, "", true);
}
function reportWhere(w) { return ["Floors 6–16", "Floors 17–26", "Whole building", "Garage", "Amenities", "Exterior", "Lobby"].includes(w) ? w : "Whole building"; }

// A building email: the gate decides what it is before anything reaches the public record.
//   drop: announcements (rent, parking, events, leasing) and anything naming a person, unit or car. Never posted;
//         kept in the "not posted" list with a post-anyway link.
//   restored: closes the open entry it belongs to.   update: news about an open entry (opens one if the text says it's down).
//   outage: opens an entry that stays open until restored.   scheduled: planned work, dated on the days it happens.
//   info / review: wait in the review queue.
async function ingestNotice(env, ctx, n) {
  const title = cleanTitle(n.subject);
  const body = stripBoilerplate(n.text);
  const gate = noticeKind(n.subject, n.text, n.sentAt);
  const hay = (title + " " + body.slice(0, 1200)).toLowerCase();
  const c = classify(hay);
  const f = { title: title, body: body, summary: firstSentences(body, 300), c: c, w: floorRangeText(hay) || floorsOf(hay, c), at: new Date(n.sentAt).toISOString(), g: (c === "hvac" && /boiler/.test(hay)) ? "hotwater" : "" };
  f.ref = f.at.slice(0, 19) + "|" + norm(title).slice(0, 48);
  const label = gate.kind + ": " + gate.why;
  if (gate.kind === "drop") return holdNotice(env, ctx, n, f, gate.why);
  if (!n.trusted) {
    // A resident forwarded a building notice: it waits for review, with the gate's reading attached
    const t = gate.kind === "scheduled" ? "S" : ["outage", "update", "restored"].includes(gate.kind) ? "U" : "N";
    const ev = gate.kind === "scheduled" ? eventDates(n.subject, n.text, n.sentAt) : null;
    return reviewCandidate(env, ctx, { kind: "incident", c: c, t: t, w: f.w, d: ev ? ev.d : n.date, e: ev && ev.e ? ev.e : "", s: title, x: f.summary, g: f.g, at: f.at, gk: gate.kind, gate: label, upd: keySentence(body),
      state: gate.kind === "outage" || gate.kind === "update" ? "open" : gate.kind === "restored" ? "resolved" : "" }, n.sender, n.note, true);
  }
  if (gate.kind === "restored") return noticeRestored(env, ctx, n, f);
  if (gate.kind === "update") return noticeUpdate(env, ctx, n, f, gate);
  if (gate.kind === "outage") return noticeOutage(env, ctx, n, f);
  if (gate.kind === "scheduled") return noticeScheduled(env, ctx, n, f);
  return reviewCandidate(env, ctx, { kind: "incident", c: c, t: "N", w: f.w, d: n.date, s: title, x: f.summary, g: f.g, at: f.at, via: "", gk: gate.kind, gate: label, state: "" }, "building email", "", false);
}
async function noticeRestored(env, ctx, n, f) {
  let done = false;
  await mutateDoc(env, "pub", pub => {
    done = false;
    if (seenEmail(pub, f.ref)) { done = true; return false; }
    let x = findOpenEntry(pub, f.c, f.w, n.date);
    if (x) { closeEntry(x, n.date, f.at, "Restored: " + f.title, f.ref); done = true; return; }
    // Already ended (by an earlier email, or by the same-day rule): note the restoration on it
    x = recentlyEnded(pub, f.c, f.w, n.date);
    if (x) {
      done = true;
      if ((x.updates || []).some(u => u.d === n.date && /^Restored:/.test(u.text))) return false;
      if (/no restoration notice/.test(x.dur || "")) { x.dur = ""; closeEntry(x, n.date, f.at, ""); }
      addUpdate(x, n.date, "Restored: " + f.title, f.ref);
      return;
    }
    // The end of planned work: "service restored" after a scheduled shutoff, "project complete"
    x = activePlanned(pub, f.c, f.w, n.date);
    if (x) {
      done = true;
      if ((x.updates || []).some(u => u.d === n.date && /^(Restored|Done):/.test(u.text))) return false;
      x.e = n.date;
      addUpdate(x, n.date, "Done: " + f.title, f.ref);
      return;
    }
    return false;
  }, ctx);
  if (done) return;
  return reviewCandidate(env, ctx, { kind: "incident", c: f.c, t: "U", w: f.w, d: n.date, e: n.date, s: f.title, x: f.summary, g: f.g, at: f.at, via: "", gk: "restored", gate: "restored: nothing open to close", state: "resolved" }, "building email", "", false);
}
async function noticeUpdate(env, ctx, n, f, gate) {
  const upd = "Building email: " + keySentence(f.body);
  const fresh = x => !(x.updates || []).some(u => u.d === n.date && u.text === upd.slice(0, 300));
  let done = false;
  await mutateDoc(env, "pub", pub => {
    done = false;
    if (seenEmail(pub, f.ref)) { done = true; return false; }
    let x = findOpenEntry(pub, f.c, f.w, n.date);
    if (x) {
      done = true;
      if (!fresh(x)) return false;
      addUpdate(x, n.date, upd, f.ref);
      if (x.title === undefined && !x.status && x.t === "U") x.status = "open";
      return;
    }
    // News about planned work under way ("extended through August 14th")
    x = activePlanned(pub, f.c, f.w, n.date);
    if (x) {
      done = true;
      if (!fresh(x)) return false;
      addUpdate(x, n.date, upd, f.ref);
      if (/\bextend/i.test(f.title)) { const ev = eventDates(n.subject, "", n.sentAt); if (ev && ev.d > String(x.e || x.d)) x.e = ev.d; }
      return;
    }
    // About something that just ended; if the same-day rule ended it but the building says it's still down, reopen it
    x = recentlyEnded(pub, f.c, f.w, n.date);
    if (x) {
      done = true;
      if (!fresh(x)) return false;
      if (gate.ifNoneOpen === "outage" && /no restoration notice/.test(x.dur || "")) { x.status = "open"; x.e = ""; x.dur = ""; }
      addUpdate(x, n.date, upd, f.ref);
      return;
    }
    return false;
  }, ctx);
  if (done) return;
  if (gate.ifNoneOpen === "outage") return noticeOutage(env, ctx, n, f);
  return reviewCandidate(env, ctx, { kind: "incident", c: f.c, t: "U", w: f.w, d: n.date, s: f.title, x: f.summary, g: f.g, at: f.at, via: "", gk: "update", gate: "update: nothing open to attach it to", upd: keySentence(f.body), state: "open" }, "building email", "", false);
}
async function noticeOutage(env, ctx, n, f) {
  const upd = "Building email: " + keySentence(f.body);
  await mutateDoc(env, "pub", pub => {
    if (seenEmail(pub, f.ref)) return false;
    // The same outage sent twice, or a second email about it within a day: one entry
    const dup = pub.incidents.find(x => x.c === f.c && x.t === "U" && x.src === "email" && floorsOverlap(x.w, f.w) && (norm(x.s) === norm(f.title) || similar(x.s, f.title)) &&
      (isOpenEntry(x, n.date) ? Math.abs(daysBetween(x.d, n.date)) <= 1 : (x.d === n.date && norm(x.s) === norm(f.title))));
    if (dup) {
      if (!isOpenEntry(dup, n.date) || norm(dup.s) === norm(f.title)) return false;
      addUpdate(dup, n.date, upd, f.ref);
      return;
    }
    // Already open: a long-running problem (elevator, garage door...), or a water/heat outage the building is still
    // sending news about, or the same floors within a day. The email is news about it, not a new outage.
    const open = findOpenEntry(pub, f.c, f.w, n.date);
    if (open && (!AUTO_CLOSE[f.c] || (open.updates || []).some(u => /^Building email:/.test(u.text)) || (entryWhere(open) === f.w && Date.parse(f.at) - Date.parse(open.at || f.at) < 24 * 3600000))) {
      if ((open.updates || []).some(u => u.d === n.date && u.text === upd.slice(0, 300))) return false;
      addUpdate(open, n.date, upd, f.ref);
      return;
    }
    pub.incidents.unshift({ id: id(), d: n.date, e: "", c: f.c, t: "U", s: f.title, x: f.summary, w: f.w, g: f.g, dur: "", src: "email", img: [], status: "open", at: f.at, confirmed: n.date, ref: f.ref });
  }, ctx);
}
async function noticeScheduled(env, ctx, n, f) {
  const ev = eventDates(n.subject, n.text, n.sentAt);
  let parts = null;
  if (ev && ev.windows > 1) {
    // "October 22–23: floors 26 through 14 · October 29–30: floors 12 through 6" becomes one entry per window
    parts = ev.list.map((wi, k) => ({ d: wi.d, e: wi.e, w: floorRangeText(ev.text.slice(wi.at, k + 1 < ev.list.length ? ev.list[k + 1].at : wi.end + 120)) }));
    if (!parts.every(p => p.w) || new Set(parts.map(p => p.w)).size !== parts.length) parts = null;
  }
  if (!ev || (ev.windows > 1 && !parts)) {
    return reviewCandidate(env, ctx, { kind: "incident", c: f.c, t: "S", w: f.w, d: ev ? ev.d : n.date, e: ev && ev.e ? ev.e : "", s: f.title, x: f.summary, g: "", at: f.at, via: "", gk: "scheduled",
      gate: ev ? "planned work on more than one date: approve one window and add the others" : "planned work: the email gives no date", state: "" }, "building email", "", false);
  }
  if (!parts) parts = [{ d: ev.d, e: ev.e, w: f.w }];
  const titleHasFloors = /floors?\s*\d/i.test(f.title);
  await mutateDoc(env, "pub", pub => {
    let changed = false;
    for (const p of parts) {
      const end = p.e && p.e > p.d ? p.e : p.d;
      const dup = pub.incidents.find(x => x.t === "S" && x.c === f.c && x.d === p.d && floorsOverlap(x.w, p.w));
      if (dup) { if ((!dup.e || dup.e === dup.d) && end > dup.d) { dup.e = end; changed = true; } continue; }
      pub.incidents.unshift({ id: id(), d: p.d, e: end, c: f.c, t: "S", s: parts.length > 1 && !titleHasFloors ? f.title + " – " + p.w : f.title, x: f.summary, w: p.w, g: "", dur: "", src: "email", img: [], at: f.at, ref: f.ref });
      changed = true;
    }
    return changed ? undefined : false;
  }, ctx);
}
async function holdNotice(env, ctx, n, f, why) {
  const hid = id();
  let added = false;
  await mutateDoc(env, "held", list => {
    added = false;
    if (list.some(h => h.d === n.date && norm(h.s) === norm(f.title))) return false;
    list.unshift({ id: hid, d: n.date, at: f.at, s: f.title, why: why, x: f.summary, cand: { c: f.c, t: "N", w: f.w, x: f.summary, g: f.g, at: f.at } });
    if (list.length > 200) list.length = 200;
    added = true;
  }, ctx);
  if (!added) return;
  try {
    const post = await link(env, "/g", { p: "held", id: hid }, 45);
    await sendMail(env, "[Not posted] " + f.title, "This building email was kept off the site: " + why + ".\n\n" + f.title + "\n" + f.summary + "\n\nIf it belongs on the site, post it: " + post + "\n\nEmails kept off the site are also listed on the review page: " + env.API_ORIGIN + "/admin\n");
  } catch (e) { console.log("held notice mail failed: " + (e && e.message)); }
}

// Review queue: one item per distinct notice; residents' duplicate copies only bump a counter
// A restoration or an update is news about an entry, not a copy of it, so it is matched on its kind as well
function newsKind(x) { return x && (x.gk === "restored" || x.gk === "update") ? x.gk : ""; }
async function reviewCandidate(env, ctx, item, sender, note, fromResident) {
  const key = { s: item.s || item.title, d: item.d, c: item.c || "" };
  const news = item.kind === "incident" ? newsKind(item) : "";
  const newsText = news ? String(news === "restored" ? "Restored: " + item.s : "Building email: " + (item.upd || item.x || item.s)).replace(/\s+/g, " ").trim().slice(0, 300) : "";
  let onSite = false;
  await mutateDoc(env, "pub", pub => {
    onSite = false;
    // News is on the site once it has been applied to an entry (by the building's own copy, or an earlier approval)
    const m = news
      ? pub.incidents.concat(pub.reports).find(x => (x.updates || []).some(u => u.d === String(item.d).slice(0, 10) && u.text === newsText))
      : item.kind === "incident"
        ? pub.incidents.find(x => sameEvent({ s: x.s, d: x.d, c: x.c }, key))
        : pub.reports.find(x => sameEvent({ s: x.title, d: x.d }, { s: key.s, d: key.d }));
    if (!m) return false;
    onSite = true;
    if (!fromResident) return false;
    m.copies = (m.copies || 1) + 1;
  }, ctx);
  if (onSite) return;
  const rej = await readListDoc(env, "rej");
  if (rej.some(r => newsKind(r) === news && sameEvent({ s: r.s, d: r.d, c: r.c }, key))) return;
  if ((await readListDoc(env, "pend")).length >= PEND_MAX) { console.log("review queue full; not queued: " + key.s); return; }
  item.id = id(); item.at = item.at || new Date().toISOString(); item.status = "pending"; item.img = item.img || []; item.copies = 1;
  item.contact = String(sender || "").slice(0, 120); item.note = String(note || "").slice(0, 300); item.stack = ""; item.cat = item.cat || item.c || "other";
  let created = false;
  await mutateDoc(env, "pend", pend => {
    created = false;
    const pm = pend.find(x => x.kind === item.kind && newsKind(x) === news && sameEvent({ s: x.s || x.title, d: x.d, c: x.c || "" }, key));
    if (pm) {
      if (!fromResident) return false;
      pm.copies = (pm.copies || 1) + 1;
      if (sender && pm.contact && pm.contact.indexOf(sender) < 0) pm.contact = (pm.contact + ", " + sender).slice(0, 300);
      return;
    }
    pend.unshift(Object.assign({}, item));
    created = true;
  }, ctx);
  if (!created) return;
  try {
    const approve = env.API_ORIGIN + "/a?id=" + item.id + "&act=approve&t=" + encodeURIComponent(await sign(env, { p: "act", id: item.id, act: "approve", exp: Date.now() + 30 * 86400000 }));
    const reject = env.API_ORIGIN + "/a?id=" + item.id + "&act=reject&t=" + encodeURIComponent(await sign(env, { p: "act", id: item.id, act: "reject", exp: Date.now() + 30 * 86400000 }));
    const what = item.kind === "incident" ? "forwarded notice" : "emailed report";
    const typeWord = { U: "outage", S: "planned work", N: "announcement" }[item.t] || "";
    const head = fromResident
      ? "A resident emailed a " + what + " that is waiting for review.\n\nFrom: " + sender + (item.note ? "\nTheir note: " + item.note : "") + (item.gate ? "\nThe automatic reading: " + item.gate : "") + "\n\n"
      : "A building email is waiting for review instead of being posted automatically.\nWhy: " + (item.gate || "") + "\n\n";
    await sendMail(env, "[Review] " + (fromResident ? "New " + what : "Building email") + ": " + key.s,
      head + "What: " + key.s + "\nDate: " + item.d + (item.e && item.e !== item.d ? " to " + item.e : "") + "\nCategory: " + (item.c || item.cat) + (typeWord ? "\nType: " + typeWord : "") + "\nWhere: " + (item.w || item.where) + "\n\n" + (item.x || item.text) + "\n\nApprove: " + approve + "\nReject: " + reject + "\n\n" + (fromResident ? "If more residents forward the same notice, it will not create another review; the count is shown on the review page: " : "To edit it before approving, use the review page: ") + env.API_ORIGIN + "/admin\n");
  } catch (e) { console.log("notify failed: " + (e && e.message)); }
}

// ---------- open / resolved ----------
// Water, heat and fire-alarm outages end the same day when no restoration email arrives (the building usually sends
// one); everything else (elevators, garage doors, trash chutes, amenities...) stays open until a restoration email,
// a check-in answer or the review page closes it.
const AUTO_CLOSE = { water: 1, hvac: 1, fire: 1 };
const AUTO_CLOSE_HOURS = 36;
function entryCat(x) { return x.title !== undefined ? x.cat : x.c; }
function entryWhere(x) { return x.title !== undefined ? x.where : x.w; }
function isOpenEntry(x, date) {
  if (!x || x.c === "you") return false;
  if (x.status === "open") return true;
  if (x.status) return false;
  // Entries from before statuses existed: an unplanned building-email outage with no end, from the last 3 days
  return x.title === undefined && x.t === "U" && !x.e && x.src === "email" && (!date || (daysBetween(x.d, date) >= 0 && daysBetween(x.d, date) <= 3));
}
function newestFirst(a, b) { return String(b.d) > String(a.d) ? 1 : String(b.d) < String(a.d) ? -1 : String(b.at || "").localeCompare(String(a.at || "")); }
function findOpenEntry(pub, c, w, date) {
  const maxDays = AUTO_CLOSE[c] ? 3 : 400;
  return (pub.incidents || []).concat(pub.reports || [])
    .filter(x => x && entryCat(x) === c && isOpenEntry(x, date) && daysBetween(x.d, date) >= -1 && daysBetween(x.d, date) <= maxDays && floorsOverlap(entryWhere(x), w))
    .sort(newestFirst)[0] || null;
}
function recentlyEnded(pub, c, w, date) {
  return (pub.incidents || []).filter(x => x && x.c === c && x.t === "U" && (x.status === "resolved" || (!x.status && x.e)) && daysBetween(x.d, date) >= 0 && daysBetween(String(x.e || x.d).replace(/^~/, ""), date) >= 0 && daysBetween(String(x.e || x.d).replace(/^~/, ""), date) <= 2 && floorsOverlap(x.w, w))
    .sort(newestFirst)[0] || null;
}
// Planned work under way in the same category and floors (long jobs like the driveway: up to 30 days past the planned end)
function activePlanned(pub, c, w, date) {
  const slack = AUTO_CLOSE[c] ? 0 : 30;
  return (pub.incidents || []).filter(x => x && x.t === "S" && x.c === c && /^\d{4}-\d{2}-\d{2}$/.test(String(x.d)) && x.d <= date && date <= addDays(String(x.e || x.d).replace(/^~/, "") || x.d, slack) && floorsOverlap(x.w, w))
    .sort(newestFirst)[0] || null;
}
function seenEmail(pub, ref) {
  if (!ref) return false;
  for (const x of (pub.incidents || []).concat(pub.reports || [])) {
    if (x.ref === ref) return true;
    for (const u of x.updates || []) if (u.ref === ref) return true;
  }
  return false;
}
function closeEntry(x, date, atIso, label, ref) {
  const start = String(x.d).slice(0, 10);
  x.status = "resolved";
  x.e = date < start ? start : date;
  if (x.title === undefined && (!x.dur || /^same day/.test(x.dur))) {
    const ms = x.at && atIso ? Date.parse(atIso) - Date.parse(x.at) : 0;
    const n = daysBetween(start, x.e);
    x.dur = hoursLabel(ms) || (n <= 0 ? "same day" : "≈" + n + " day" + (n === 1 ? "" : "s"));
  }
  if (label) addUpdate(x, date, label, ref);
  return x;
}
function addUpdate(x, date, text, ref) {
  x.updates = Array.isArray(x.updates) ? x.updates : [];
  text = String(text || "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (!text) return;
  const same = x.updates.find(u => u.d === date && u.text === text);
  if (!same) x.updates.push(ref ? { d: date, text: text, ref: ref } : { d: date, text: text });
  else if (ref && !same.ref) same.ref = ref;
  x.updates.sort((a, b) => String(a.d).localeCompare(String(b.d)));
  if (x.updates.length > 30) x.updates = x.updates.slice(-30);
  if (x.status !== "resolved" && (!x.confirmed || x.confirmed < date)) x.confirmed = date;
}
// The sentence of a building update that carries the news ("awaiting a part", "expected Friday"), not the greeting
function keySentence(body) {
  const t = String(body || "").replace(/\s+/g, " ").trim();
  const sents = (t.match(/[^.!?]+(?:[.!?]+|$)/g) || []).map(s => s.trim()).filter(s => s.length > 20);
  const FILLER = /\b(writing to (provide|share|inform|update)|provide (you with )?(an|a quick|this) update|we understand|inconvenience|appreciate your (continued )?(patience|understanding|cooperation)|thank you|apologi[sz]e|do not hesitate|reach out|have an? (great|wonderful|excellent|good))\b/i;
  const KEY = /\b(parts?|expect\w*|eta|estimated|anticipat\w*|schedul\w*|technician|vendor|contractor|company|complet\w*|restor\w*|await\w*|waiting|deliver\w*|inspect\w*|repair\w*|replac\w*|order\w*|tomorrow|today|tonight|next week|this week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hours?|days?)\b/i;
  const good = sents.filter(s => !FILLER.test(s));
  const pick = good.filter(s => KEY.test(s)).slice(0, 2);
  let out = (pick.length ? pick : good.slice(0, 1)).join(" ")
    .replace(/^(please (know|note|be advised) that|we (would like to|want to|wanted to) (inform you|let you know) that|we are pleased to (share|inform you) that)\s+/i, "");
  if (!out) out = firstSentences(t, 220);
  out = out.charAt(0).toUpperCase() + out.slice(1);
  return out.length > 240 ? out.slice(0, 238).replace(/\s+\S*$/, "") + "…" : out;
}

// ---------- the gate ----------
const G_SERVICE = /\b(hot water|cold water|water|heat(ing)?|hvac|boiler|thermostat|air condition\w*|a\/c|elevators?|fire alarm|sprinkler|smoke (alarm|detector)s?|life safety|trash chute|chute|(parking )?garage|gate arms?|plumbing|riser|leak|outage|interruption|shut-? ?off|out of service|maintenance|repair|inspection|testing|discolou?r\w*|power|electric\w*|generator|pool heater)\b/i;
const G_ADMIN = new RegExp([
  "\\brent\\b", "\\bpayments?\\b", "\\bleas(e|ing)\\b", "renewal", "office hours", "holiday (office )?hours", "office (will be )?clos",
  "\\bevents?\\b", "happy hour", "\\bpart(y|ies)\\b", "celebrat", "open house", "\\btoast\\b", "lounge (is )?reserved", "reserved from",
  "golf lounge", "fresh ?& ?co", "backpacks?", "donation", "fundrais", "\\bsurvey\\b", "newsletter", "introducing",
  "parking (reminder|violation|polic)", "no parking in", "\\btowed\\b", "unauthori[sz]ed vehicle", "move (your |the )?vehicle",
  "pick ?up\\/drop ?off", "drop ?off maximum", "community reminder", "friendly reminder", "gate reminder", "package (room )?(polic|reminder|hours)",
  "move-?in|move-?out", "welcome (to )?our new"
].join("|"), "i");
const G_PRIVATE = /\b(license plate|licen[cs]e|plate\b|[A-Z]{2}-\d{4,6}|vehicle owner|owner of a)\b|\bunit\s*#?\s*\d{1,2}[A-Z]\b|\bapartment\s+\d{1,2}[A-Z]\b/i;
const G_RESTORED_SUBJ = /\b(restored|resumed|resolved|back (in service|on ?line|up and running)|is back|reopened|complete[d!]?|fixed)\b/i;
const G_RESTORED_BODY = /\b(has|have) (now )?been (fully )?(restored|resolved|repaired|completed)\b|\bis now (fully )?restored\b|\bfully restored\b|\bis back in service\b|\brepairs? (are|is|have been) complete/i;
const G_NOT_YET = /\b(to be|will be|should be|expected to be|anticipate[sd]?( (it|service|water) (will )?(being|be))?|until|once|before it is)\s+(fully\s+)?(restored|resumed|completed?|back)\b|\brestored soon\b|\bwaiting for\b/i;
const G_UPDATE_SUBJ = /\b(update|eta|extended|still)\b/i;
const G_OUTAGE = /\b(interruption|outage|shut-? ?off|shut off|turned off|out of service|leak|discolou?r\w*|no (hot |cold )?water|not working|malfunction\w*|failure|failed|broken|challenges with|waiting for the hot water|pause[d]? (hot )?water|unexpected|emergency|false alarms?|alarm activations?|alarm alerts?|repeated (fire )?alarms?|alarms? (kept|keeps?) (sounding|going off)|tampered with)\b/i;
const G_SCHEDULED = /\b(schedul\w*|planned|test(ing)?\b|inspections?|preventa?tive maintenance|proactive|repair (work|project)|work will be taking place|will be (temporarily )?(shut|turned|closed|off|unavailable|interrupted|conduct\w*|perform\w*|tak\w*)|tomorrow|beginning (on )?(mon|tues|wednes|thurs|fri|satur|sun)day)\b/i;
const G_CURRENT = /\b(currently|right now|this morning|earlier today|due to (a|an) (leak|issue|emergency)|have had to|has been temporarily shut off|is temporarily shut off|unfortunately|unexpected|emergency)\b/i;
const G_INFO = /\b(cooling towers?|seasonal|heating season|winter weather|weather advisory|advisory|activated|activation of|garage doors|gate arms|infrastructure|improvement project)\b/i;
const G_INFO_SUBJ = /\b(weather|advisory|seasonal|cooling towers?|heating season)\b/i;
const G_RECAP = /\b(we want(ed)? to (take a moment to )?acknowledge|in each instance|over the past (few )?(days|weeks?))\b/i;

function stripBoilerplate(t) {
  return String(t || "")
    .replace(/\s*\^?\s*355 Atlantic Street\s*[|,.]?\s*Stamford[^\n|]{0,40}/gi, " ")
    .replace(/\s*THE INFORMATION CONTAINED IN THIS MESSAGE[\s\S]*$/, "")
    .replace(/\s*(©|This (e-?mail|message) was sent to|Unsubscribe from|Click here to unsubscribe)[\s\S]*$/i, "")
    .replace(/\|/g, " ")
    .replace(/^\s*(atlantic-station\s*)?(welcome to atlantic station( west)?!?\s*)?(atlantic sta(tion|ton)\s*)?(\bAS\b\s*)?\.?\s*/i, "")
    .replace(/^(dear|good (morning|afternoon|evening)|hello|hi)\b[^,.:!]{0,60}[,.:!]\s*/i, "")
    .replace(/\s+/g, " ")
    .replace(/\s*\(?\b\d{3}\)?[\s.-]*\d{3}[\s.-]\d{4}\s*$/, "")
    .trim();
}
function cleanSubject(s) { return String(s || "Building notice").replace(/^\s*((fwd?|re|fw)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim(); }
function cleanTitle(s) {
  s = String(s || "Building notice").replace(/^\s*((fwd?|re|fw)\s*:\s*)+/i, "").replace(/^\s*subject\s*:\s*/i, "").replace(/^\s*atlantic\s+station\s*(?::|-|–|—)\s*/i, "").replace(/\s+/g, " ").trim();
  const shouted = v => { const letters = v.replace(/[^A-Za-z]/g, ""), upper = v.replace(/[^A-Z]/g, ""); return letters.length >= 6 && upper.length / letters.length > 0.7; };
  const calm = v => {
    let x = v.toLowerCase();
    x = x.replace(/\b(hvac|ev|rxo|otis|pm|am|ph|g[1-5])\b/g, m => m.toUpperCase());
    x = x.replace(/\b(january|february|march|april|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan|feb|apr|jun|jul|aug|sept?|oct|nov|dec)\b/g, m => m.charAt(0).toUpperCase() + m.slice(1));
    x = x.replace(/\bmay(?=\s*\d)/g, "May").replace(/\batlantic station\b/g, "Atlantic Station").replace(/\bstamford\b/g, "Stamford").replace(/\bfloors?(?=\s*\d)/g, m => m.charAt(0).toUpperCase() + m.slice(1));
    return x.charAt(0).toUpperCase() + x.slice(1);
  };
  if (shouted(s)) s = calm(s);
  s = s.replace(/(\d)\s*-\s*(\d)/g, "$1–$2").replace(/\s+-\s+/g, " – ").replace(/\s*!+$/, "");
  // Capitals in only the first half ("SMELL OF SMOKE ON 17TH FLOOR – Immediately cease smoking") are calmed there
  if (s.indexOf(" – ") > 0) { const k = s.indexOf(" – "), a = s.slice(0, k); if (shouted(a)) s = calm(a) + s.slice(k); }
  // Two sentences in one subject: the second starts with a capital too, except the building's usual tail
  s = s.replace(/\s*\.\s*(to be restored (?:soon|shortly|momentarily))$/i, (m, a) => ": " + a.toLowerCase()).replace(/([a-z]{3,}[.!?] +)([a-z])/g, (m, a, b) => a + b.toUpperCase());
  const lead = s.replace(/^(reminder|important( notice)?|attention|notice)\s*[:\-–—]\s*/i, "");
  if (lead.length >= 8) s = lead;
  const tail = s.replace(/[\s,;:!.\-–—]*(please (review|read|note|see below)|important)[!.]*$/i, "");
  if (tail.length >= 8) s = tail;
  s = s.charAt(0).toUpperCase() + s.slice(1);
  return s.slice(0, 140) || "Building notice";
}
function noticeKind(subject, text, sentAt) {
  const s = cleanTitle(subject), body = stripBoilerplate(text), lead = body.slice(0, 260);
  const all = s + " " + body.slice(0, 1200);
  const svcSubject = G_SERVICE.test(s);
  if (G_PRIVATE.test(all)) return { kind: G_ADMIN.test(all) || /parking|vehicle/i.test(all) ? "drop" : "review", why: "names a person, unit or vehicle" };
  if (G_ADMIN.test(s) && !(svcSubject && !/\b(rent|event|lounge|parking|leasing)\b/i.test(s))) return { kind: "drop", why: "announcement (" + (G_ADMIN.exec(s) || [""])[0].toLowerCase() + ")" };
  if (!svcSubject && G_ADMIN.test(lead) && !G_OUTAGE.test(lead)) return { kind: "drop", why: "announcement (" + (G_ADMIN.exec(lead) || [""])[0].toLowerCase() + ")" };
  const restoredSubj = G_RESTORED_SUBJ.test(s) && !G_NOT_YET.test(s);
  const restoredBody = G_RESTORED_BODY.test(lead) && !G_NOT_YET.test(lead.slice(0, 160)) && !/\bupdate\b/i.test(s.replace(/service update$/i, ""));
  if (restoredSubj || restoredBody) return { kind: "restored", why: restoredSubj ? "restored, per the subject" : "restored, per the first lines" };
  if (/\breminder\b/i.test(s) && !G_OUTAGE.test(s) && !G_SCHEDULED.test(all)) return { kind: "drop", why: "reminder with no service impact" };
  if (G_INFO_SUBJ.test(s) && !G_OUTAGE.test(s)) return { kind: "info", why: "building operations, no outage" };
  const recap = G_RECAP.test(lead) && !/\b(currently|right now|this morning|earlier today|is (temporarily )?(shut|out|off|down))\b/i.test(lead);
  if (G_UPDATE_SUBJ.test(s) && G_SERVICE.test(all)) {
    if (G_INFO.test(all) && !G_OUTAGE.test(lead)) return { kind: "info", why: "operations update, no outage" };
    return { kind: "update", why: recap ? "looks back on recent outages" : "update on a service", ifNoneOpen: !recap && (G_OUTAGE.test(lead) || /currently|awaiting|remains|still/i.test(lead)) ? "outage" : "review" };
  }
  if (sentAt && G_OUTAGE.test(s)) { const ev = eventDates(subject, "", sentAt); if (ev && ev.d > todayNY(new Date(sentAt))) return { kind: "scheduled", why: "planned work (the subject names a later day)" }; }
  if (recap) return { kind: "update", why: "looks back on recent outages", ifNoneOpen: "review" };
  const sched = G_SCHEDULED.test(all), now = G_CURRENT.test(lead) || (G_OUTAGE.test(s) && !sched);
  if (G_OUTAGE.test(all) && (now || !sched)) return { kind: "outage", why: "a service is down now" };
  if (sched && G_SERVICE.test(all)) return { kind: "scheduled", why: "planned work" };
  if (G_INFO.test(all)) return { kind: "info", why: "building operations, no outage" };
  if (G_OUTAGE.test(all)) return { kind: "outage", why: "a service is down" };
  return { kind: "review", why: "no rule matched" };
}
// Floors as a numeric range; reversed ranges and stack letters normalised ("26 through 14" -> 14–26, "17M-26M" -> 17–26)
function floorRangeText(h) {
  h = String(h || "");
  const m = /floors?\s*:?\s*(\d{1,2})[a-z]?\s*(?:through|thru|to|-|–|—)\s*(\d{1,2})[a-z]?\b/i.exec(h);
  if (m) { const a = +m[1], b = +m[2]; return "Floors " + Math.min(a, b) + "–" + Math.max(a, b); }
  const l = /floors?\s*:?\s*(\d{1,2}(?:\s*(?:,|and|&)\s*\d{1,2})+)\b/i.exec(h);
  if (l) { const ns = l[1].split(/\s*(?:,|and|&)\s*/).map(Number).filter(n => n >= 1 && n <= 40); if (ns.length >= 2) return "Floors " + Math.min.apply(null, ns) + "–" + Math.max.apply(null, ns); }
  return "";
}
function floorRangeOf(w) {
  w = String(w || "");
  if (/whole building|all units|all floors/i.test(w)) return { lo: 6, hi: 26 };
  const m = /(\d{1,2})\s*[–—-]\s*(\d{1,2}|P2|PH)\b/i.exec(w);
  if (m) { const a = +m[1], b = /^\d+$/.test(m[2]) ? +m[2] : 27; return { lo: Math.min(a, b), hi: Math.max(a, b) }; }
  const s = /\b(\d{1,2})(?:st|nd|rd|th)\s+floor/i.exec(w); if (s) return { lo: +s[1], hi: +s[1] };
  if (/upper floors/i.test(w)) return { lo: 17, hi: 26 };
  return null;
}
// Same part of the building? Floor ranges must overlap; named places (Pool, Trash Chute, Driveway...) must match,
// except the catch-alls "Amenities" and "Exterior"; a floor range and a named place count as overlapping.
function floorsOverlap(a, b) {
  const fa = floorRangeOf(a), fb = floorRangeOf(b);
  if (fa && fb) return fa.lo <= fb.hi && fb.lo <= fa.hi;
  if (fa || fb) return true;
  const x = String(a || "").trim().toLowerCase(), y = String(b || "").trim().toLowerCase();
  return !x || !y || x === y || x === "amenities" || y === "amenities" || x === "exterior" || y === "exterior";
}
const G_MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];
// Dates the work happens on: "October 22–23", "OCTOBER 22nd-OCTOBER 23rd", "Friday, September 25", "2/5 and Friday, 2/6", "tomorrow"
function eventDates(subject, text, sentAt) {
  const base = new Date(todayNY(sentAt ? new Date(sentAt) : new Date()) + "T12:00:00Z"), year = base.getUTCFullYear();
  const iso = d => d.toISOString().slice(0, 10);
  // A date with no year is the one nearest the day the notice was sent: "January 5" in a December notice is next
  // January, and "December 30" in a January notice is the one just past (not eleven months ahead)
  const mk = (mo, da, yr) => {
    if (yr) return new Date(Date.UTC(yr, mo, da, 12));
    let d = new Date(Date.UTC(year, mo, da, 12));
    if (d < new Date(base.getTime() - 60 * 86400000)) d = new Date(Date.UTC(year + 1, mo, da, 12));
    else if (d > new Date(base.getTime() + 305 * 86400000)) d = new Date(Date.UTC(year - 1, mo, da, 12));
    return d;
  };
  const h = cleanTitle(subject) + " " + stripBoilerplate(text).slice(0, 1500);
  const found = [], windows = [];
  const mon = "(" + G_MONTHS.join("|") + "|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)";
  const wday = "(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\\s+)?";
  const reRange = new RegExp("\\b" + mon + "\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:\\s*(?:-|–|—|to|through|and|&)\\s*" + wday + "(?:" + mon + "\\.?\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\b)?", "ig");
  let m;
  while ((m = reRange.exec(h))) {
    const mi = G_MONTHS.findIndex(x => x.startsWith(m[1].toLowerCase().slice(0, 3)));
    const m2 = m[3] ? G_MONTHS.findIndex(x => x.startsWith(m[3].toLowerCase().slice(0, 3))) : mi;
    if (+m[2] < 1 || +m[2] > 31) continue;
    const a = mk(mi, +m[2]); found.push(a);
    const b = m[4] && +m[4] >= 1 && +m[4] <= 31 ? mk(m2, +m[4]) : a; if (b !== a) found.push(b);
    windows.push({ d: iso(a), e: iso(b < a ? a : b), at: m.index, end: m.index + m[0].length });
  }
  const reNum = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g;
  while ((m = reNum.exec(h))) {
    const mo = +m[1] - 1, da = +m[2], yr = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : m[3].length === 4 ? +m[3] : 0) : 0;
    if (mo >= 0 && mo < 12 && da >= 1 && da <= 31) found.push(mk(mo, da, yr >= year - 1 && yr <= year + 1 ? yr : 0));
  }
  const wd = /\b(this |next )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.exec(h);
  if (!found.length && wd) { const want = ["sunday","monday","tuesday","wednesday","thursday","friday","saturday"].indexOf(wd[2].toLowerCase()); let k = (want - base.getUTCDay() + 7) % 7; if (wd[1] && /next/i.test(wd[1])) k += 7; found.push(new Date(base.getTime() + k * 86400000)); }
  if (/\btomorrow\b/i.test(h)) found.push(new Date(base.getTime() + 86400000));
  if (/\btoday\b/i.test(h) && !found.length) found.push(base);
  const future = found.filter(d => d >= new Date(base.getTime() - 86400000)).sort((a, b) => a - b);
  if (!future.length) return null;
  let list = windows.filter(w => w.d >= iso(new Date(base.getTime() - 86400000)));
  list = list.filter((w, i) => list.findIndex(x => x.d === w.d && x.e === w.e) === i);
  list = list.filter(w => !list.some(x => x !== w && x.d <= w.d && x.e >= w.e));
  return { d: iso(future[0]), e: future.length > 1 ? iso(future[future.length - 1]) : "", windows: list.length, list: list, text: h };
}

function similar(a, b) { a = String(a || "").toLowerCase().replace(/[^a-z0-9 ]/g, ""); b = String(b || "").toLowerCase().replace(/[^a-z0-9 ]/g, ""); if (!a || !b) return false; const wa = new Set(a.split(/\s+/)); const wb = b.split(/\s+/); let hit = 0; wb.forEach(x => { if (wa.has(x)) hit++; }); return hit / Math.max(wa.size, wb.length) >= 0.5; }
function classify(h) {
  if (/preventa?tive maintenance|apartment inspection|unit inspection|unit entry|access to all units|entry (in)?to (all|every|each) (unit|apartment)/.test(h)) return "pm";
  if (/cleaning|cleaners|janitorial|housekeeping|cleaning service/.test(h) && !/water/.test(h)) return "clean";
  if (/hot water|water (service|shut|outage|interruption|main|pressure|discolor|line|supply)|plumbing|riser|no water|water (is|will be) (off|shut)/.test(h)) return "water";
  if (/elevator/.test(h)) return "elev";
  if (/fire alarm|sprinkler|life safety|smoke detector|alarm test|fire marshal|fire inspection/.test(h)) return "fire";
  if (/boiler|heat(ing)?\b|cooling|hvac|air condition|thermostat|winter weather|cooling tower/.test(h)) return "hvac";
  if (/window|scaffold|rigging|exterior|bucket truck|caulk|facade|crane/.test(h)) return "win";
  if (/pool|sky terrace|amenit|package|ev charg|trash chute|gym|fitness|yoga|concierge/.test(h)) return "amen";
  if (/garage|driveway|cobblestone|parking|gate|street|corridor|entrance|lobby|construction/.test(h)) return "garage";
  return "other";
}
function floorsOf(h, c) {
  const m = /floors?\s*(\d{1,2})\s*(?:through|thru|to|-|–|—)\s*(\d{1,2}|p2|ph|penthouse)/i.exec(h);
  if (m) { const b = /^\d+$/.test(m[2]) ? m[2] : "P2"; return "Floors " + m[1] + "–" + b; }
  const single = /(\d{1,2})(st|nd|rd|th) floor/i.exec(h);
  if (/entire building|whole building|all floors|building-wide|all residents/.test(h)) return "Whole building";
  if (single && c !== "water") return single[1] + single[2] + " floor";
  if (c === "amen") { const k = /pool|sky terrace|package|garage|gym|yoga|lobby|trash chute/.exec(h); return k ? k[0].replace(/\b\w/g, x => x.toUpperCase()) : "Amenities"; }
  if (c === "garage") { const k = /garage|driveway|lobby|entrance|street|corridor/.exec(h); return k ? k[0].replace(/\b\w/g, x => x.toUpperCase()) : "Garage"; }
  if (c === "win") return "Exterior";
  if (c === "pm") return "All units";
  return "Whole building";
}
function firstSentences(text, max) {
  let t = String(text || "").replace(/^(dear|hello|hi)[^\n,.:]*[,.:]?\s*/i, "").replace(/\s+/g, " ").trim();
  t = t.replace(/(thank you|sincerely|best regards|warm regards|kind regards|the atlantic station team|atlantic station management)[\s\S]*$/i, "").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "));
  return (end > 80 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, "") + "…");
}

// ---------- schedule: end water/heat outages that never got a restoration email; check in on anything still open ----------
let LAST_SWEEP = 0;
// The same sweep runs (without emails) from page loads, so it still happens if the cron trigger is ever missing
function sweepSoon(env, ctx) {
  if (Date.now() - LAST_SWEEP < 30 * 60000) return;
  LAST_SWEEP = Date.now();
  const p = runSchedule(env, ctx, false).catch(e => console.log("sweep failed: " + (e && e.message)));
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
}
async function runSchedule(env, ctx, withMail) {
  const today = todayNY(), now = Date.now();
  await mutateDoc(env, "pub", pub => {
    let changed = false;
    for (const x of pub.incidents) {
      // Only an outage nobody has said anything more about: building updates on a later day, a resident or the
      // review page confirming it keep it open (the check-ins take over from there)
      if (x.status !== "open" || !AUTO_CLOSE[x.c] || (x.confirmed && x.confirmed > String(x.d).slice(0, 10)) || x.checkedAt || x.src === "admin") continue;
      const opened = x.at ? Date.parse(x.at) : Date.parse(String(x.d).slice(0, 10) + "T12:00:00-04:00");
      if (now - opened > AUTO_CLOSE_HOURS * 3600000) {
        x.status = "resolved"; x.e = String(x.d).slice(0, 10);
        if (!x.dur) x.dur = "same day (no restoration notice)";
        changed = true;
      }
    }
    return changed ? undefined : false;
  }, ctx);
  if (!withMail) return;
  try { await backupDaily(env, ctx, today); } catch (e) { console.log("daily copy failed: " + (e && e.message)); }
  if (hourNY() < 9) return;
  let go = false;
  await mutateDoc(env, "sys", sys => { go = false; if (sys.lastCheckin === today) return false; sys.lastCheckin = today; go = true; }, ctx);
  if (!go) return;
  const due = [];
  await mutateDoc(env, "pub", pub => {
    due.length = 0;
    for (const x of pub.incidents.concat(pub.reports)) {
      if (x.status !== "open") continue;
      if (due.length >= 10) break;   // the rest wait for tomorrow's check-in
      let last = String(x.d).slice(0, 10);
      for (const v of [x.confirmed, x.checkedAt].concat((x.updates || []).map(u => u.d))) if (v && v > last) last = v;
      // Every 3 days for the first two weeks, then weekly
      if (daysBetween(last, today) >= (daysBetween(String(x.d).slice(0, 10), today) >= 14 ? 7 : 3)) { x.checkedAt = today; due.push({ id: x.id, title: x.s || x.title, d: String(x.d).slice(0, 10), w: x.w || x.where || "", confirmed: x.confirmed || String(x.d).slice(0, 10) }); }
    }
    return due.length ? undefined : false;
  }, ctx);
  for (const it of due) {
    try {
      const still = await link(env, "/s", { p: "status", id: it.id, act: "still" }, 21);
      const fixed = await link(env, "/s", { p: "status", id: it.id, act: "fixed" }, 21);
      const days = daysBetween(it.d, today) + 1;
      await sendMail(env, "[Check] Still out? " + it.title + " (day " + days + ")",
        "The site shows this as still going:\n\n" + it.title + (it.w ? " (" + it.w + ")" : "") + "\nSince " + it.d + ", day " + days + ". Last confirmed " + it.confirmed + ".\n\nStill out: " + still + "\nFixed (pick the date): " + fixed + "\n\nIf nobody answers, it stays on the site as still going; after two weeks without news it also reads \"last confirmed " + it.confirmed + "\".\n");
    } catch (e) { console.log("check-in mail failed: " + (e && e.message)); }
  }
}

// ---------- feeds: a calendar of outages and planned work, and a news feed of new problems and fixes ----------
function noCtl(s) { return String(s || "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ""); }
function icsEsc(s) { return noCtl(s).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n"); }
function icsFold(line) { const out = []; let s = line; while (new TextEncoder().encode(s).length > 74) { let n = 74; while (new TextEncoder().encode(s.slice(0, n)).length > 74) n--; out.push(s.slice(0, n)); s = " " + s.slice(n); } out.push(s); return out.join("\r\n"); }
function typeWordEn(x) { return x.title !== undefined ? "Building issue" : x.t === "S" ? "Planned work" : x.t === "U" ? "Outage" : x.t === "R" ? "Resident ticket" : "Announcement"; }
function feedTitle(x) { return x.title !== undefined ? String(x.title || "") : cleanTitle(x.s); }
async function feedIcs(env) {
  const pub = await readDoc(env, "pub"), today = todayNY(), from = addDays(today, -60);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//355 Atlantic Street residents//maintenance record//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:355 Atlantic Street: outages and planned work", "X-WR-TIMEZONE:America/New_York", "REFRESH-INTERVAL;VALUE=DURATION:PT1H", "X-PUBLISHED-TTL:PT1H"];
  const items = pub.incidents.filter(x => validDate(x.d) && (x.t === "S" || x.t === "U") && (x.status === "open" || String(x.e || x.d).replace(/^~/, "") >= from))
    .concat(pub.reports.filter(x => x.status === "open" && validDate(x.d)));
  for (const x of items) {
    const open = x.status === "open";
    let end = open ? today : (String(x.e || "").replace(/^~/, "") || x.d);
    if (!validDate(end) || end < x.d) end = x.d;
    const title = (open ? "Still out: " : typeWordEn(x) + ": ") + feedTitle(x);
    const desc = [x.w || x.where || "", String(x.x || x.text || "").slice(0, 400), open ? "Still going as of " + today + "." : (x.dur ? "Duration: " + x.dur + "." : "")].filter(Boolean).join("\n");
    lines.push("BEGIN:VEVENT", "UID:" + x.id + "@atlanticstreetresidents.com", "DTSTAMP:" + stamp, "DTSTART;VALUE=DATE:" + x.d.replace(/-/g, ""), "DTEND;VALUE=DATE:" + addDays(end, 1).replace(/-/g, ""),
      icsFold("SUMMARY:" + icsEsc(title)), icsFold("DESCRIPTION:" + icsEsc(desc)), "URL:" + env.SITE_ORIGIN + "/entry/" + encodeURIComponent(x.id), "TRANSP:TRANSPARENT", "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return new Response(lines.join("\r\n") + "\r\n", { headers: { "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "public, max-age=900", "Access-Control-Allow-Origin": "*", "Content-Disposition": "inline; filename=\"atlantic-street.ics\"" } });
}
function xmlEsc(s) { return noCtl(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function rssDate(d, at) { const t = at ? Date.parse(at) : Date.parse(String(d).slice(0, 10) + "T12:00:00-04:00"); return new Date(isNaN(t) ? Date.now() : t).toUTCString(); }
async function feedRss(env) {
  const pub = await readDoc(env, "pub");
  const items = [];
  for (const x of pub.incidents.filter(x => x.t !== "N" && x.c !== "you" && validDate(x.d))) {
    items.push({ key: x.at || x.d, guid: x.id, title: typeWordEn(x) + ": " + feedTitle(x), link: "entry/" + encodeURIComponent(x.id), desc: [x.w, x.x].filter(Boolean).join(". "), date: rssDate(x.d, x.at) });
    const xe = String(x.e || "").replace(/^~/, "");
    if (x.status === "resolved" && validDate(xe)) items.push({ key: xe + "T23", guid: x.id + "-resolved", title: "Resolved: " + feedTitle(x), link: "entry/" + encodeURIComponent(x.id), desc: "Resolved " + x.e + (x.dur ? " (" + x.dur + ")" : "") + ".", date: rssDate(xe) });
  }
  for (const x of pub.reports.filter(x => validDate(x.d))) {
    items.push({ key: x.at || x.d, guid: x.id, title: "Building issue: " + feedTitle(x), link: "entry/" + encodeURIComponent(x.id), desc: [x.where, x.text].filter(Boolean).join(". "), date: rssDate(x.d, x.at) });
    const xe = String(x.e || "").replace(/^~/, "");
    if (x.status === "resolved" && validDate(xe)) items.push({ key: xe + "T23", guid: x.id + "-resolved", title: "Resolved: " + feedTitle(x), link: "entry/" + encodeURIComponent(x.id), desc: "Resolved " + x.e + ".", date: rssDate(xe) });
  }
  items.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  const body = '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>' +
    "<title>355 Atlantic Street: outages and repairs</title><link>" + xmlEsc(env.SITE_ORIGIN) + "/</link><description>New outages, planned work, restorations and resident reports at 355 Atlantic Street, Stamford.</description><language>en-us</language>" +
    '<atom:link href="' + xmlEsc(env.API_ORIGIN) + '/feed.xml" rel="self" type="application/rss+xml"/>' +
    items.slice(0, 50).map(i => "<item><title>" + xmlEsc(i.title) + "</title><link>" + xmlEsc(env.SITE_ORIGIN + "/" + i.link) + '</link><guid isPermaLink="false">' + xmlEsc(i.guid) + "</guid><pubDate>" + i.date + "</pubDate><description>" + xmlEsc(String(i.desc).slice(0, 600)) + "</description></item>").join("") +
    "</channel></rss>";
  return new Response(body, { headers: { "Content-Type": "application/rss+xml; charset=utf-8", "Cache-Control": "public, max-age=600", "Access-Control-Allow-Origin": "*" } });
}

// ---------- one tap from the site: "still out" or "it's fixed" on an active entry ----------
// Anyone can tap, so a tap changes nothing by itself: it becomes one item in the review queue (more taps for the
// same answer only raise its count), and the owner gets one email with approve and reject links.
function isAskable(x, today) {
  if (!x || x.c === "you" || !(x.title !== undefined || x.t === "U") || !validDate(String(x.d).slice(0, 10))) return false;
  const age = daysBetween(String(x.d).slice(0, 10), today);
  if (age < 0 || x.banner === "hide") return false;
  if (x.status === "open" || (x.banner === "pin" && (!x.pinUntil || x.pinUntil >= today))) return true;
  return !x.status && !x.e && age <= (x.title !== undefined ? 7 : 3);
}
async function confirmTap(request, env, ctx) {
  const ip = request.headers.get("CF-Connecting-IP") || "0";
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "The answer could not be read." }, 400, request); }
  const ref = String(body.id || "").slice(0, 80);
  const state = body.state === "resolved" ? "resolved" : body.state === "open" ? "open" : "";
  if (!ref || !state) return json({ ok: false, error: "The answer could not be read." }, 400, request);
  const today = todayNY();
  // One answer per connection, per entry, per day; a repeat is thanked and dropped
  const seenKey = "cf:" + (await sha(ip + "|" + ref)).slice(0, 32) + ":" + today;
  if (await env.DB.get(seenKey)) return json({ ok: true }, 200, request);
  const rlKey = "cfr:" + ip + ":" + new Date().toISOString().slice(0, 13);
  const count = parseInt((await env.DB.get(rlKey)) || "0", 10);
  if (count >= 12) return json({ ok: false, error: "Too many answers from this connection. Try again in an hour." }, 429, request);
  const x = findAnywhere(await readDoc(env, "pub"), ref);
  if (!isAskable(x, today)) return json({ ok: false, error: "That entry is not waiting on an answer." }, 404, request);
  await env.DB.put(rlKey, String(count + 1), { expirationTtl: 3600 });
  await env.DB.put(seenKey, "1", { expirationTtl: 2 * 86400 });
  const title = (state === "resolved" ? "Fixed: " : "Still out: ") + (x.s || x.title || "");
  let made = null, full = false;
  await mutateDoc(env, "pend", pend => {
    made = null; full = false;
    const same = pend.find(p => p.kind === "confirm" && p.ref === ref && p.state === state);
    if (same) { same.copies = (same.copies || 1) + 1; same.d = today; same.at = new Date().toISOString(); return; }
    if (pend.length >= PEND_MAX) { full = true; return false; }
    made = { id: id(), kind: "confirm", ref: ref, state: state, s: title.slice(0, 160), d: today, at: new Date().toISOString(), status: "pending", copies: 1, img: [], ip: ip.slice(0, 64) };
    pend.unshift(made);
  }, ctx);
  if (full) return json({ ok: false, error: "The review queue is full. Try again tomorrow." }, 503, request);
  if (made) {
    try {
      const approve = env.API_ORIGIN + "/a?id=" + made.id + "&act=approve&t=" + encodeURIComponent(await sign(env, { p: "act", id: made.id, act: "approve", exp: Date.now() + 30 * 86400000 }));
      const reject = env.API_ORIGIN + "/a?id=" + made.id + "&act=reject&t=" + encodeURIComponent(await sign(env, { p: "act", id: made.id, act: "reject", exp: Date.now() + 30 * 86400000 }));
      await sendMail(env, "[Review] A resident says " + (state === "resolved" ? "it's fixed: " : "it's still out: ") + (x.s || x.title || ""),
        "Someone tapped \"" + (state === "resolved" ? "It's fixed" : "Still out") + "\" on the site for:\n\n" + (x.s || x.title || "") + " (on the site since " + String(x.d).slice(0, 10) + ")\n\n" +
        (state === "resolved" ? "Approving marks it resolved on " + today + "." : "Approving keeps it open and adds the update \"Residents confirm it is still out.\" dated " + today + ".") +
        "\n\nApprove: " + approve + "\nReject: " + reject + "\n\nMore taps for the same answer raise the count on the review page instead of sending another email: " + env.API_ORIGIN + "/admin\n");
    } catch (e) { console.log("notify failed: " + (e && e.message)); }
  }
  return json({ ok: true }, 200, request);
}
async function sha(text) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(b)).map(v => v.toString(16).padStart(2, "0")).join("");
}

// ---------- email alerts: off unless the ALERTS variable is set to "on" ----------
// An alert goes to people's own addresses, which the owner-only EMAIL binding cannot do. Turning this on needs
// Cloudflare Email Sending for the domain (a paid Workers feature) and an EMAIL binding that is not limited to one
// destination; then set the variable ALERTS to "on". While it is off the site hides the sign-up and /alerts refuses.
// Addresses live in the "subs" record (never on the public record): { h: hash, email, lang, at, ok }.
function alertsOn(env) { return env.ALERTS === "on"; }
const SUBS_MAX = 500, ALERT_BATCH = 40;
const AW = {
  en: { confirmSubject: "Confirm email alerts for 355 Atlantic Street", confirmBody: "Someone asked for email alerts from the residents' maintenance record at 355 Atlantic Street to be sent to this address.\n\nTo start them, confirm here:\n{link}\n\nIf that wasn't you, ignore this email and nothing more will be sent.\n",
    askH: "Start the email alerts?", askP: "You get an email when a new outage is posted and when it is fixed.", askB: "Yes, start them", doneH: "Email alerts are on.", stopH: "Stop the email alerts?", stopB: "Stop the alerts", stoppedH: "Email alerts are off for this address.", badH: "That link is invalid or has expired.", backA: "Back to the record",
    newS: "Outage: {title}", fixedS: "Resolved: {title}", fixedL: "Resolved {date}{dur}.", foot: "You asked for these alerts at atlanticstreetresidents.com. To stop them:\n{link}\n" },
  es: { confirmSubject: "Confirme las alertas por correo de 355 Atlantic Street", confirmBody: "Alguien pidió que las alertas por correo del registro de mantenimiento de los residentes de 355 Atlantic Street se envíen a esta dirección.\n\nPara activarlas, confirme aquí:\n{link}\n\nSi no fue usted, ignore este correo y no se enviará nada más.\n",
    askH: "¿Activar las alertas por correo?", askP: "Recibirá un correo cuando se publique una nueva interrupción y cuando se resuelva.", askB: "Sí, activarlas", doneH: "Las alertas por correo están activadas.", stopH: "¿Dejar de recibir las alertas por correo?", stopB: "Detener las alertas", stoppedH: "Las alertas por correo están desactivadas para esta dirección.", badH: "Ese enlace no es válido o ya venció.", backA: "Volver al registro",
    newS: "Interrupción: {title}", fixedS: "Resuelto: {title}", fixedL: "Resuelto el {date}{dur}.", foot: "Usted pidió estas alertas en atlanticstreetresidents.com. Para dejar de recibirlas:\n{link}\n" }
};
function aw(lang, k, v) { let s = (AW[lang === "es" ? "es" : "en"])[k]; if (v) s = s.replace(/\{(\w+)\}/g, (m, n) => v[n] != null ? v[n] : m); return s; }
async function sendTo(env, to, subject, text) { await env.EMAIL.send({ from: env.FROM_EMAIL, to: to, subject: subject.replace(/[\r\n]/g, " "), text: text }); }
async function alertsSignup(request, env, ctx) {
  if (!alertsOn(env)) return json({ ok: false, error: "Email alerts are not switched on." }, 503, request);
  const ip = request.headers.get("CF-Connecting-IP") || "0";
  const rlKey = "alr:" + ip + ":" + new Date().toISOString().slice(0, 13);
  const count = parseInt((await env.DB.get(rlKey)) || "0", 10);
  if (count >= 5) return json({ ok: false, error: "Too many sign-ups from this connection. Try again in an hour." }, 429, request);
  await env.DB.put(rlKey, String(count + 1), { expirationTtl: 3600 });
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "The sign-up could not be read." }, 400, request); }
  const email = String(body.email || "").trim();
  if (email.length > 120 || !/^[^@\s<>"',;:\\()\[\]]+@[^@\s<>"',;:\\()\[\]]+\.[A-Za-z]{2,}$/.test(email)) return json({ ok: false, error: "That doesn't look like an email address." }, 400, request);
  const lang = body.lang === "es" ? "es" : "en", h = await sha("sub|" + email.toLowerCase()), now = Date.now();
  let send = false, full = false;
  await mutateDoc(env, "subs", subs => {
    send = false; full = false;
    const s = subs.find(v => v.h === h);
    if (s) {
      // Already on the list: say nothing different (so nobody can test who is subscribed), and don't re-send within 10 minutes
      if (s.ok || (s.sent && now - s.sent < 600000)) return false;
      s.sent = now; s.lang = lang; send = true; return;
    }
    if (subs.length >= SUBS_MAX) { full = true; return false; }
    subs.push({ h: h, email: email, lang: lang, at: new Date(now).toISOString(), ok: false, sent: now });
    send = true;
  }, ctx);
  if (full) return json({ ok: false, error: "The alerts list is full." }, 503, request);
  if (send) {
    try { await sendTo(env, email, aw(lang, "confirmSubject"), aw(lang, "confirmBody", { link: await link(env, "/alerts/confirm", { p: "sub", h: h }, 7) })); }
    catch (e) { console.log("alerts: confirmation not sent: " + (e && e.message)); return json({ ok: false, error: "The confirmation email could not be sent." }, 502, request); }
  }
  return json({ ok: true }, 200, request);
}
// The links in those emails. Each opens a page with one button, so a mail scanner that only follows links changes nothing.
async function alertsLink(url, env, request, ctx, stop) {
  const p = await verify(env, url.searchParams.get("t"));
  const subs = p && (p.p === (stop ? "unsub" : "sub")) && p.h ? await readListDoc(env, "subs") : [];
  const s = p ? subs.find(v => v.h === p.h) : undefined;
  const lang = s ? s.lang : (url.searchParams.get("lang") === "es" ? "es" : "en");
  const back = "<p><a href='" + esc(env.SITE_ORIGIN) + "/'>" + esc(aw(lang, "backA")) + "</a></p>";
  if (!s) return html(page(aw(lang, stop ? "stoppedH" : "badH"), back), stop ? 200 : 400);
  if (request.method === "GET") return html(page(aw(lang, stop ? "stopH" : "askH"), (stop ? "" : "<p>" + esc(aw(lang, "askP")) + "</p>") + "<form method=post><button>" + esc(aw(lang, stop ? "stopB" : "askB")) + "</button></form>" + back));
  await mutateDoc(env, "subs", list => {
    const i = list.findIndex(v => v.h === p.h); if (i < 0) return false;
    if (stop) list.splice(i, 1); else { if (list[i].ok) return false; list[i].ok = true; delete list[i].sent; }
  }, ctx);
  return html(page(aw(lang, stop ? "stoppedH" : "doneH"), back));
}

// ---------- telling the world what changed: search engines (IndexNow) and, when alerts are on, subscribers ----------
// sys.known remembers each published entry as "status|end|updates"; whatever differs since the last look is news.
const INDEXNOW_KEY = "dc6d40d45a6b92e224bbc1699e653848";   // also served as /<key>.txt on the site, which is how IndexNow checks it
async function pingIndexNow(env, ids) {
  const site = env.SITE_ORIGIN;
  const urls = [site + "/"].concat([...new Set(ids)].slice(0, 2000).map(i => site + "/entry/" + encodeURIComponent(i)));
  const body = JSON.stringify({ host: new URL(site).hostname, key: INDEXNOW_KEY, keyLocation: site + "/" + INDEXNOW_KEY + ".txt", urlList: urls });
  // The shared endpoint first; when it is busy (429) or down, Bing's own, which passes the list on the same way
  for (const api of ["https://api.indexnow.org/indexnow", "https://www.bing.com/indexnow"]) {
    try {
      const r = await fetch(api, { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body: body });
      console.log("indexnow: " + r.status + " from " + new URL(api).hostname + " for " + urls.length + " addresses");
      if (r.status >= 200 && r.status < 300) return true;
      if (r.status !== 429 && r.status < 500) return false;
    } catch (e) { console.log("indexnow failed: " + (e && e.message)); }
  }
  return false;
}
async function announce(env, ctx) {
  const pub = await readDoc(env, "pub"), today = todayNY();
  const mark = x => (x.status || "") + "|" + (x.e || "") + "|" + ((x.updates || []).length);
  let changed = [], jobs = [], pages = false, home = false, allSent = true, tries = 0;
  await mutateDoc(env, "sys", sys => {
    changed = []; jobs = []; pages = !!sys.pages; home = !!sys.home; allSent = !!sys.pagesTold; tries = sys.pagesTries || 0;
    const first = !sys.known, known = sys.known || {}, told = sys.told || {}, next = {}, nextTold = {};
    for (const x of pub.incidents.concat(pub.reports)) {
      if (!x || !x.id) continue;
      const m = mark(x), was = known[x.id];
      next[x.id] = m;
      if (told[x.id] && x.status !== "resolved") nextTold[x.id] = told[x.id];
      if (was === m) continue;
      changed.push(x.id);
      if (first || x.title !== undefined || x.t !== "U" || x.c === "you") continue;
      const start = String(x.d).slice(0, 10);
      if (was === undefined && x.status !== "resolved" && validDate(start) && daysBetween(start, today) >= 0 && daysBetween(start, today) <= 2) { jobs.push({ k: "new", id: x.id, n: 0 }); nextTold[x.id] = today; }
      else if (told[x.id] && x.status === "resolved") jobs.push({ k: "fixed", id: x.id, n: 0 });
    }
    const gone = Object.keys(known).some(k => !(k in next));
    if (!first && !changed.length && !gone) return false;
    sys.known = next; sys.told = nextTold;
    if (jobs.length && alertsOn(env)) sys.outbox = (sys.outbox || []).concat(jobs).slice(-50);
    if (first) changed = [];
  }, ctx);
  if (pages) {
    // The site's pages are in use: bring their copy of the record up to date here, so a visitor's request doesn't have to
    // (no ctx: wait until the copy is stored before going on to the homepage, which takes longer)
    let R = null;
    try { REC_CACHE = null; R = await siteRecord(env, "en", null); } catch (e) { console.log("site record not refreshed: " + (e && e.message)); }
    if (home) { try { await keepHome(env); } catch (e) { console.log("homepage not kept: " + (e && e.message)); } }
    if (!allSent && R && tries < 24) {
      // Search engines haven't been given the full list of entry pages yet (the first try can be turned away): once an hour, up to a day
      const ok = await pingIndexNow(env, R.ord);
      await mutateDoc(env, "sys", sys => { if (ok) { sys.pagesTold = today; delete sys.pagesTries; } else sys.pagesTries = (sys.pagesTries || 0) + 1; }, ctx);
    } else if (changed.length) await pingIndexNow(env, changed);
  }
  await sendAlerts(env, ctx);
}
// Work through the outbox a batch at a time (the hourly schedule and page loads pick up where this stops).
// A batch is marked as sent before it is sent: a failure drops an email, it never sends one twice.
async function sendAlerts(env, ctx) {
  if (!alertsOn(env)) return;
  if (!((await readDoc(env, "sys")).outbox || []).length) return;
  const subs = (await readListDoc(env, "subs")).filter(s => s.ok && s.email);
  const pub = await readDoc(env, "pub");
  let left = ALERT_BATCH;
  while (left > 0) {
    let job = null, from = 0, to = 0;
    await mutateDoc(env, "sys", sys => {
      job = null;
      const box = sys.outbox || [];
      if (!box.length) return false;
      job = Object.assign({}, box[0]); from = job.n || 0; to = Math.min(subs.length, from + left);
      if (to >= subs.length) box.shift(); else box[0].n = to;
      sys.outbox = box;
    }, ctx);
    if (!job) break;
    const x = findAnywhere(pub, job.id);
    if (x) for (const s of subs.slice(from, to)) {
      try {
        const title = feedTitle(x), where = x.w || x.where || "", stop = await link(env, "/alerts/stop", { p: "unsub", h: s.h }, 3650);
        const url = env.SITE_ORIGIN + "/entry/" + encodeURIComponent(x.id) + (s.lang === "es" ? "?lang=es" : "");
        const text = job.k === "fixed"
          ? title + "\n" + aw(s.lang, "fixedL", { date: String(x.e || "").replace(/^~/, "") || todayNY(), dur: x.dur ? " (" + x.dur + ")" : "" }) + "\n\n" + url + "\n\n" + aw(s.lang, "foot", { link: stop })
          : title + "\n" + [where, String(x.d).slice(0, 10)].filter(Boolean).join(" · ") + "\n\n" + String(x.x || "").slice(0, 600) + "\n\n" + url + "\n\n" + aw(s.lang, "foot", { link: stop });
        await sendTo(env, s.email, aw(s.lang, job.k === "fixed" ? "fixedS" : "newS", { title: title }), text);
      } catch (e) { console.log("alert not sent: " + (e && e.message)); }
    }
    left -= Math.max(1, to - from);
  }
}

// ---------- the site's own pages: a page per entry, the archive by year, the water report, the sitemap, the homepage ----------
// The site is static files on GitHub Pages. A few routes on its own address point at this Worker instead (Cloudflare
// dashboard: Workers & Pages > asr-api > Settings > Domains & Routes; a route matches the query string too, hence the *):
//   atlanticstreetresidents.com/entry/*               one page per entry, so each has its own address, title and link preview
//   atlanticstreetresidents.com/archive*              every entry, by year, as plain links (archivePage)
//   atlanticstreetresidents.com/water-interruptions*  the water report (waterPage)
//   atlanticstreetresidents.com/sitemap.xml           every page above, for search engines
//   atlanticstreetresidents.com/index.html*           sent for good to /, with whatever followed the ? kept
//   atlanticstreetresidents.com/                      optional: the homepage with the record already written into it (keptHome)
// Plain http on any of these goes for good to the same address on https. Anything else on that address, and anything
// that goes wrong here, goes straight through to GitHub Pages. The site works the same with or without these routes;
// without them it draws a moment later and search engines see less.
function isSiteHost(request, env) {
  try { return new URL(request.url).hostname === new URL(env.SITE_ORIGIN).hostname; } catch (e) { return false; }
}
async function sitePages(request, env, ctx) {
  if (ctx && ctx.passThroughOnException) ctx.passThroughOnException();
  if (request.method === "GET" || request.method === "HEAD") {
    try {
      const url = new URL(request.url), path = url.pathname;
      // One address per page
      const to = path === "/index.html" ? "/" : (path === "/archive" || path === "/water-interruptions") ? path + "/" : path;
      if (url.protocol === "http:" || to !== path) return new Response(null, { status: 301, headers: { "Location": "https://" + url.host + to + url.search, "Cache-Control": "public, max-age=3600" } });
      let res = null;
      if (path === "/") res = await keptHome(env, ctx, url);
      else if (path.startsWith("/entry/")) res = await entryPage(env, ctx, url);
      else if (path === "/archive/") res = await archivePage(env, ctx, url);
      else if (path === "/water-interruptions/") res = await waterPage(env, ctx, url);
      else if (path === "/sitemap.xml") res = await siteMap(env, ctx);
      if (res) {
        notePages(env, ctx);
        try { res.headers.set("X-Content-Type-Options", "nosniff"); res.headers.set("X-Frame-Options", "SAMEORIGIN"); res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin"); } catch (e) { /* sent as it is */ }
        return res;
      }
    } catch (e) { console.log("site page failed, passing through: " + (e && e.message)); }
  }
  return fetch(request);
}
// The first time one of these pages is served, remember that the site has them (announce() only tells search
// engines about entry pages once they exist), and tell the search engines about all of them once.
let PAGES_NOTED = false;
function notePages(env, ctx) {
  if (PAGES_NOTED) return;
  PAGES_NOTED = true;
  const p = (async () => {
    let fresh = false;
    await mutateDoc(env, "sys", sys => { fresh = false; if (sys.pages) return false; sys.pages = todayNY(); fresh = true; }, ctx);
    if (fresh) {
      const pub = await readDoc(env, "pub");
      const ok = await pingIndexNow(env, pub.incidents.concat(pub.reports).map(x => x.id).concat((await baseRows(env)).map((r, i) => r.id || "b" + i)));
      if (ok) await mutateDoc(env, "sys", sys => { sys.pagesTold = todayNY(); }, ctx);   // otherwise announce() tries again each hour
    }
  })().catch(e => console.log("notePages failed: " + (e && e.message)));
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
}

// The archived rows (data/incidents.json on the site) and the homepage file, each kept in memory for a short while
let BASE_CACHE = null;
let HOME_CACHE = null;
async function baseRows(env) {
  if (BASE_CACHE && Date.now() - BASE_CACHE.at < 300000) return BASE_CACHE.rows;
  try {
    const r = await fetch(env.SITE_ORIGIN + "/data/incidents.json");
    if (!r.ok) throw new Error("archive: status " + r.status);
    const rows = await r.json();
    if (!Array.isArray(rows)) throw new Error("archive: not a list");
    BASE_CACHE = { at: Date.now(), rows: rows };
    return rows;
  } catch (e) {
    if (BASE_CACHE) return BASE_CACHE.rows;   // a stale copy beats no page
    throw e;
  }
}
async function originHome(env) {
  if (HOME_CACHE && Date.now() - HOME_CACHE.at < 60000) return HOME_CACHE.html;
  try {
    // Asked for with something after the ?, which the route for the bare / does not match: the answer is the file on
    // GitHub Pages. The hourly job doesn't run on the site's own address, so a plain / from it is an ordinary visit
    // and comes back through that route as the kept page itself, which is not the file.
    const r = await fetch(env.SITE_ORIGIN + "/?file=index", { headers: { "Accept": "text/html" } });
    if (!r.ok) throw new Error("homepage: status " + r.status);
    const text = await r.text();
    if (text.indexOf("</html>") < 0) throw new Error("homepage: incomplete");
    if (text.indexOf('<script id="asr-data"') >= 0) throw new Error("homepage: got a kept page, not the file");
    HOME_CACHE = { at: Date.now(), html: text };
    return text;
  } catch (e) {
    if (HOME_CACHE) return HOME_CACHE.html;
    throw e;
  }
}
// What the API can do for the page: the page shows the still out / fixed buttons and the alerts sign-up only when told
function caps(env) { return { confirm: true, alerts: alertsOn(env) }; }
function safeJson(v) { return JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029"); }
function sitePub(pub) { const live = { incidents: pub.incidents, reports: pub.reports }; if (pub.banner) live.banner = pub.banner; return live; }
// New York's calendar date without Intl. Building a time-zone formatter costs several milliseconds the first time in
// a new isolate, which the site's pages can't spare on the free plan. US rule since 2007: daylight time runs from
// the second Sunday of March, 2:00, to the first Sunday of November, 2:00.
function nyDate(ms) {
  const t = ms == null ? Date.now() : ms, y = new Date(t).getUTCFullYear();
  const sunday = (month, n) => 1 + ((7 - new Date(Date.UTC(y, month, 1)).getUTCDay()) % 7) + 7 * (n - 1);
  const start = Date.UTC(y, 2, sunday(2, 2), 7), end = Date.UTC(y, 10, sunday(10, 1), 6);   // 2:00 EST is 07:00 UTC; 2:00 EDT is 06:00 UTC
  return new Date(t - (t >= start && t < end ? 4 : 5) * 3600000).toISOString().slice(0, 10);
}
// The record as the site's pages see it: archived rows plus live ones, through the page's own normalize().
// Working that out in a new isolate takes more processor time than the free plan allows a request (measured: 11 to
// 25 ms against a limit of 10), so the result is kept in KV under "site:rec", stamped with the version of the live
// record (the D1 row's ver) and the day. A request then reads the stamp and the kept copy and draws its page; the
// working-out happens once per change to the record and once a day, normally in the background (announce() does it
// after every change and every hour). The rows come out the same in both languages, so one copy serves both.
// In memory it is reused for 30 seconds. "full" is for the homepage, which also needs the raw record.
// Each row also carries pd and md, the dates it reached the site and last changed, where those are on record.
let REC_CACHE = null;
const SITE_FRESH_MS = 30000;
const REC_KEY = "site:rec", REC_FORMAT = 2;
function byTime(a, b) { return (a.ts - b.ts) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) || (a.i - b.i); }
async function siteRecord(env, lang, ctx, full) {
  const today = nyDate(), L = lang === "es" ? "es" : "en", key = today + "|" + L;
  const hit = REC_CACHE && REC_CACHE[key];
  if (hit && Date.now() - hit.at < SITE_FRESH_MS && (!full || hit.v.pub)) return hit.v;
  const TODAY = Date.parse(today + "T00:00:00Z"), C = siteCore(TODAY, L);
  let v = null;
  if (!full && env.SQL) {
    try {
      const [row, kept] = await Promise.all([env.SQL.prepare("SELECT ver FROM docs WHERE id = ?").bind("pub").first(), env.DB.get(REC_KEY, "json")]);
      if (row && kept && kept.f === REC_FORMAT && kept.k === row.ver + "|" + today && Array.isArray(kept.rows) && Array.isArray(kept.reps) && Array.isArray(kept.ord))
        v = { C: C, rows: kept.rows, reps: kept.reps, ord: kept.ord, pages: !!kept.pages, ver: row.ver, today: today, TODAY: TODAY };
    } catch (e) { v = null; }   // no table yet, or a damaged copy: work it out below
  }
  if (!v) {
    const [base, doc] = await Promise.all([baseRows(env), getDoc(env, "pub")]), pub = doc.body;
    const ids = new Set(pub.incidents.filter(r => r && r.id).map(r => r.id));
    const old = base.filter(r => !(r.id && ids.has(r.id))), src = old.concat(pub.incidents), rsrc = pub.reports.filter(r => r && r.d);
    const rows = C.normalize(src), reps = C.normReports(rsrc);
    const dated = (o, x, isBase) => { const d = pageDates(x, o.id, isBase); if (d.pd) o.pd = d.pd; if (d.md) o.md = d.md; };
    rows.forEach((o, i) => dated(o, src[i], i < old.length));
    reps.forEach((o, i) => dated(o, rsrc[i], false));
    const ord = rows.concat(reps).sort(byTime).map(r => r.id);   // oldest first: each entry page links to its neighbours
    v = { C: C, base: base, pub: pub, rows: rows, reps: reps, ord: ord, pages: false, ver: doc.ver, today: today, TODAY: TODAY };
    if (env.SQL && doc.ver >= 0) {
      const keep = (async () => {
        const sys = await readDoc(env, "sys");
        await env.DB.put(REC_KEY, JSON.stringify({ f: REC_FORMAT, k: doc.ver + "|" + today, at: Date.now(), pages: !!sys.pages, rows: rows, reps: reps, ord: ord }));
      })().catch(e => console.log("site record not kept: " + (e && e.message)));
      if (ctx && ctx.waitUntil) ctx.waitUntil(keep); else await keep;
    }
  }
  if (v.pages) PAGES_NOTED = true;   // already on record that the site serves these pages: notePages() has nothing to do
  if (!REC_CACHE || !Object.keys(REC_CACHE).every(k => k.slice(0, 10) === today)) REC_CACHE = {};
  REC_CACHE[key] = { at: Date.now(), v: v };
  return v;
}

// >>> copied from index.html by api/gen-site.mjs: change index.html and run it again, never edit this block by hand
function siteCore(TODAY, LANG) {
var DAY=86400000;
var I18N={"en":{"skip":"Skip to the record","hero.kicker":"355 Atlantic Street, Stamford, CT 06901","hero.h1":"Outages and repairs at Atlantic Station in Stamford","hero.nothing":"Nothing active right now. No outage or open building issue has been reported recently.","hero.more":"and {n} more in the log","hero.add":"Add your ticket or report","hero.browse":"Browse the log","hero.updated":"Last updated {date}. Building notices post within minutes of arriving.","lang.other":"Español","since":"since {date}","dayN":"day {n}","started":"started {date}","updateOn":"update {date}: {text}","lastConfirmed":"last confirmed {date}","nowThrough":"now through {date}","stillGoing":"Still going","resolvedOn":"Resolved {date}","resolved":"Resolved","toDate":"to {date}","aboutDate":"about {date}","facts.upper":"Upper floors (17–26), water or hot water: last interrupted {when}","facts.lower":"Floors 6–16: last interrupted {when}","ago.today":"today","ago.yesterday":"yesterday","ago.days":"{n} days ago","never":"never","stats.problems":"outages and problems on record","stats.water":"unplanned water and plumbing incidents","stats.recent":"new outages and problems in the last 30 days","cal.stat":"Each square is a day. Water or hot water was interrupted on the upper floors on {n} separate days, {u} of them unplanned; across all floors, {a} days.","type.U":"Outage","type.S":"Planned work","type.N":"Announcement","type.R":"Resident ticket","type.Rs":"Ticket","type.report":"Building issue","rp.anon":"anonymous","rp.by":"by {name}","rp.photoAlt":"Photo: {t}","rp.add":"Report a building issue","tk.add":"Add a ticket from your apartment","lineOf":"{x} line","forwardedBy":"forwarded by {n}","th.date":"Date","th.cat":"Category","th.where":"Where","th.type":"Type","meth.keep.p1":"Resident tickets and reports are self-reported. They describe lived experience in the words of the person who submitted them and are not verified by the building or by anyone else. They can contain mistakes, duplicates, and opinions, and they are reviewed only for relevance and privacy before they appear here, not for accuracy.","meth.keep.p2":"Entries drawn from the residents' Discord are summaries of what people said in the chat, with names, unit numbers, and anything identifying removed. Where the chat described an event the building had also announced, the entry appears as a report alongside the notice rather than as a second incident, so nothing is counted twice.","meth.keep.p3":"The building's own notices on file go back to late 2020; anything earlier appears only where residents have added it.","meth.keep.p4":"Building notices are summarized, not reproduced. The automatic reading of new notices can file something under the wrong category, miss the floors, or leave out a notice that mattered; those errors are corrected as they are noticed.","meth.keep.p5":"This site is run by residents and has no connection to the building's ownership or management. Corrections and missed notices are welcome through the report form.","foot.p3":"About the building: Atlantic Station is the apartment tower at 355 Atlantic Street, Stamford, Connecticut 06901, in downtown Stamford near the Stamford Transportation Center, with residences on floors 6 through 26. It is managed by Bozzuto and was previously managed by Greystar and AVE for its owner, RXR. This independent, resident-run site records maintenance at Atlantic Station: hot water and heating outages, water shutoffs, elevator and garage problems, and other building issues at 355 Atlantic Street, drawn from the building's own notices and from residents' reports.","doc.title":"Atlantic Station Stamford | 355 Atlantic Street Resident Log","doc.desc":"Explore the resident-run maintenance log for Atlantic Station at 355 Atlantic Street in Stamford, CT. See water outages, elevator repairs and planned work.","nav.log":"Full log","showing":"Showing {a} of {b}","scope.water":"Water interruptions report","scope.archive":"All entries by year","meth.count.l1":"An incident is an “outage” when the building called it an emergency, an outage, a failure, or a leak, and “planned work” when it was announced in advance. Everything else is an announcement.","meth.count.l2":"Floors come from the notice. When a notice named no floors, the incident is counted for the whole building.","meth.count.l3":"An outage stays “still going” until the building announces it is fixed, or a resident or the site's editor marks it resolved. Water and heat outages with no restoration notice are assumed to have ended the same day, and end dates marked “about” are estimates.","meth.count.l4":"Durations for water incidents come from the timestamps of the building's own emails. Where the building said cold water was back but hot water was not, the hot water date is the one used."},"es":{"skip":"Ir al registro","hero.kicker":"355 Atlantic Street, Stamford, CT 06901","hero.h1":"Interrupciones y reparaciones en Atlantic Station, Stamford","hero.nothing":"Nada activo en este momento. No se ha reportado recientemente ninguna interrupción ni problema abierto.","hero.more":"y {n} más en el registro","hero.add":"Agregar su solicitud o reporte","hero.browse":"Ver el registro","hero.updated":"Última actualización: {date}. Los avisos del edificio se publican minutos después de llegar.","lang.other":"English","since":"desde el {date}","dayN":"día {n}","started":"comenzó el {date}","updateOn":"novedad del {date}: {text}","lastConfirmed":"confirmado por última vez el {date}","nowThrough":"ahora, hasta el {date}","stillGoing":"Continúa","resolvedOn":"Resuelto el {date}","resolved":"Resuelto","toDate":"hasta el {date}","aboutDate":"aprox. {date}","facts.upper":"Pisos altos (17–26), agua o agua caliente: última interrupción {when}","facts.lower":"Pisos 6–16: última interrupción {when}","ago.today":"hoy","ago.yesterday":"ayer","ago.days":"hace {n} días","never":"nunca","stats.problems":"interrupciones y problemas registrados","stats.water":"incidentes imprevistos de agua y plomería","stats.recent":"interrupciones y problemas nuevos en los últimos 30 días","cal.stat":"Cada cuadro es un día. El agua o el agua caliente se interrumpió en los pisos altos durante {n} días distintos, {u} de ellos de forma imprevista; en todos los pisos, {a} días.","type.U":"Interrupción","type.S":"Trabajo programado","type.N":"Anuncio","type.R":"Solicitud de residente","type.Rs":"Solicitud","type.report":"Problema del edificio","rp.anon":"anónimo","rp.by":"por {name}","rp.photoAlt":"Foto: {t}","rp.add":"Reportar un problema del edificio","tk.add":"Agregar una solicitud de su apartamento","lineOf":"línea {x}","forwardedBy":"reenviado por {n}","th.date":"Fecha","th.cat":"Categoría","th.where":"Dónde","th.type":"Tipo","meth.keep.p1":"Las solicitudes y reportes de residentes son autorreportados. Describen la experiencia vivida con las palabras de quien los envió y no los verifica el edificio ni nadie más. Pueden contener errores, duplicados y opiniones, y se revisan solo por pertinencia y privacidad antes de publicarse, no por exactitud.","meth.keep.p2":"Las entradas tomadas del Discord de los residentes son resúmenes de lo que se dijo en el chat, sin nombres, números de apartamento ni nada que identifique a alguien. Cuando el chat describió un evento que el edificio también anunció, la entrada aparece como reporte junto al aviso y no como un segundo incidente, para no contar nada dos veces.","meth.keep.p3":"Los avisos del edificio en archivo se remontan a finales de 2020; cualquier cosa anterior aparece solo donde los residentes la agregaron.","meth.keep.p4":"Los avisos del edificio se resumen, no se reproducen. La lectura automática de los avisos nuevos puede archivar algo en la categoría equivocada, omitir los pisos o dejar fuera un aviso importante; esos errores se corrigen a medida que se notan.","meth.keep.p5":"Este sitio lo mantienen residentes y no tiene relación con los dueños ni la administración del edificio. Las correcciones y los avisos omitidos son bienvenidos mediante el formulario de reportes.","foot.p3":"Sobre el edificio: Atlantic Station es la torre de apartamentos en 355 Atlantic Street, Stamford, Connecticut 06901, en el centro de Stamford cerca del Stamford Transportation Center, con residencias en los pisos 6 a 26. La administra Bozzuto y antes la administraron Greystar y AVE para su dueño, RXR. Este sitio independiente, mantenido por residentes, registra el mantenimiento en Atlantic Station: interrupciones de agua caliente y calefacción, cortes de agua, problemas de ascensores y del garaje y otros problemas del edificio en 355 Atlantic Street, a partir de los avisos del propio edificio y de los reportes de residentes.","doc.title":"Atlantic Station Stamford | Registro de residentes de 355 Atlantic Street","doc.desc":"Consulte el registro de mantenimiento que llevan los residentes de Atlantic Station, en 355 Atlantic Street, Stamford, CT: cortes de agua, reparaciones de ascensores y trabajos programados.","nav.log":"Registro completo","showing":"Mostrando {a} de {b}","scope.water":"Informe de interrupciones de agua","scope.archive":"Todas las entradas por año","meth.count.l1":"Un incidente es una “interrupción” cuando el edificio lo llamó emergencia, interrupción, falla o fuga, y “trabajo programado” cuando se anunció con anticipación. Todo lo demás es un anuncio.","meth.count.l2":"Los pisos provienen del aviso. Cuando un aviso no nombró pisos, el incidente se cuenta para todo el edificio.","meth.count.l3":"Una interrupción sigue como “continúa” hasta que el edificio anuncia que se resolvió, o un residente o el editor del sitio la marca como resuelta. Las interrupciones de agua y calefacción sin aviso de restablecimiento se consideran terminadas el mismo día, y las fechas de fin marcadas como “aprox.” son estimaciones.","meth.count.l4":"La duración de los incidentes de agua proviene de la hora de los propios correos del edificio. Cuando el edificio dijo que el agua fría volvió pero el agua caliente no, se usa la fecha del agua caliente."}};
var MONTHS={en:["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"],es:["ene","feb","mar","abr","may","jun","jul","ago","sept","oct","nov","dic"]};
var WDAYS={en:["Sun","Mon","Tue","Wed","Thu","Fri","Sat"],es:["dom","lun","mar","mié","jue","vie","sáb"]};
var CATS=[
{k:"you",n:{en:"Resident maintenance tickets",es:"Solicitudes de residentes"},s:{en:"Tickets",es:"Solicitudes"}},
{k:"water",n:{en:"Hot water & plumbing",es:"Agua caliente y plomería"},s:{en:"Water",es:"Agua"}},
{k:"hvac",n:{en:"Heating & cooling",es:"Calefacción y aire"},s:{en:"Heat & AC",es:"Calefacción"}},
{k:"elev",n:{en:"Elevators",es:"Ascensores"},s:{en:"Elevators",es:"Ascensores"}},
{k:"win",n:{en:"Windows & exterior",es:"Ventanas y exterior"},s:{en:"Windows",es:"Ventanas"}},
{k:"fire",n:{en:"Fire & life safety",es:"Incendios y seguridad"},s:{en:"Fire safety",es:"Seguridad"}},
{k:"amen",n:{en:"Amenities & systems",es:"Amenidades y sistemas"},s:{en:"Amenities",es:"Amenidades"}},
{k:"garage",n:{en:"Garage & common areas",es:"Garaje y áreas comunes"},s:{en:"Garage",es:"Garaje"}},
{k:"clean",n:{en:"Cleaning",es:"Limpieza"},s:{en:"Cleaning",es:"Limpieza"}},
{k:"pm",n:{en:"Preventive maintenance",es:"Mantenimiento preventivo"},s:{en:"Maintenance",es:"Mantenim."}},
{k:"other",n:{en:"Other notices",es:"Otros avisos"},s:{en:"Other",es:"Otros"}}
];
var TICKET_CATS=[{k:"water",n:{en:"Hot water & plumbing",es:"Agua caliente y plomería"}},{k:"hvac",n:{en:"Heating & cooling",es:"Calefacción y aire"}},{k:"elev",n:{en:"Elevators",es:"Ascensores"}},{k:"fire",n:{en:"Fire & life safety",es:"Incendios y seguridad"}},{k:"win",n:{en:"Windows & exterior",es:"Ventanas y exterior"}},{k:"amen",n:{en:"Amenities & systems",es:"Amenidades y sistemas"}},{k:"garage",n:{en:"Garage & common areas",es:"Garaje y áreas comunes"}},{k:"clean",n:{en:"Cleaning",es:"Limpieza"}},{k:"other",n:{en:"Something else",es:"Otra cosa"}}];
var PLACES_ES={"Whole building":"Todo el edificio","Upper floors":"Pisos altos","Lower floors":"Pisos bajos","All units":"Todos los apartamentos","Selected units":"Algunos apartamentos","Some apartments":"Algunos apartamentos","Garage":"Garaje","Amenities":"Amenidades","Exterior":"Exterior","Lobby":"Vestíbulo","Pool":"Piscina","Gym":"Gimnasio","Yoga":"Yoga","Yoga room":"Sala de yoga","Package":"Paquetes","Package room":"Sala de paquetes","Trash Chute":"Ducto de basura","Chute rooms":"Cuartos de basura","Driveway":"Entrada de autos","Entrance":"Entrada","Street":"Calle","Corridor":"Pasillo","Service corridor":"Pasillo de servicio"};
function t(k,v){var s=(I18N[LANG]&&I18N[LANG][k]!=null)?I18N[LANG][k]:(I18N.en[k]!=null?I18N.en[k]:k);if(v)s=s.replace(/\{(\w+)\}/g,function(m,n){return v[n]!=null?v[n]:m;});return s;}
function catOf(k){for(var i=0;i<CATS.length;i++)if(CATS[i].k===k)return CATS[i];return CATS[CATS.length-1];}
function catName(k){return catOf(k).n[LANG];}
function catShort(k){return catOf(k).s[LANG];}
function tcatName(k){for(var i=0;i<TICKET_CATS.length;i++)if(TICKET_CATS[i].k===k)return TICKET_CATS[i].n[LANG];return TICKET_CATS[TICKET_CATS.length-1].n[LANG];}
function parse(d){var p=String(d).split("-");return new Date(Date.UTC(+p[0],+p[1]-1,+(p[2]||15)));}
function iso(ts){return new Date(ts).toISOString().slice(0,10);}
function fmt(d){var x=typeof d==="number"?new Date(d):parse(d);return LANG==="es"?(x.getUTCDate()+" "+MONTHS.es[x.getUTCMonth()]+" "+x.getUTCFullYear()):(MONTHS.en[x.getUTCMonth()]+" "+x.getUTCDate()+", "+x.getUTCFullYear());}
function fmtShort(ts){var x=new Date(ts);var yr=x.getUTCFullYear()!==new Date(TODAY).getUTCFullYear()?(LANG==="es"?" "+x.getUTCFullYear():", "+x.getUTCFullYear()):"";return LANG==="es"?(x.getUTCDate()+" "+MONTHS.es[x.getUTCMonth()]+yr):(MONTHS.en[x.getUTCMonth()]+" "+x.getUTCDate()+yr);}
function fmtDay(ts){var x=new Date(ts);return WDAYS[LANG][x.getUTCDay()]+" "+fmtShort(ts);}
function fmtRow(r){if(r.m){var x=parse(r.d);return MONTHS[LANG][x.getUTCMonth()]+" "+x.getUTCFullYear();}return fmt(r.d);}
function esc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}
function hoursOf(dur){var m=/([0-9]+(?:[.,][0-9]+)?)(?:[ ]*[–-][ ]*([0-9]+))?[ ]*(h|hour|day|d|min)/i.exec(dur||"");if(!m)return /same day/i.test(dur||"")?4:0;var v=parseFloat(m[1].replace(",","."));if(m[2])v=(v+parseFloat(m[2]))/2;return /^min/i.test(m[3])?v/60:/d/i.test(m[3])?v*24:v;}
function ago(ts){var d=Math.round((TODAY-ts)/DAY);return d<=0?t("ago.today"):d===1?t("ago.yesterday"):t("ago.days",{n:d});}
function cap(s){return s.charAt(0).toUpperCase()+s.slice(1);}
function typeWord(r){return r.kind==="report"?t("type.report"):r.t==="R"?t("type.Rs"):t("type."+r.t);}
function sentenceCase(s){
  var x=s.toLowerCase();
  x=x.replace(/\b(hvac|ev|rxo|otis|pm|am|ph|g[1-5]|us)\b/g,function(m){return m.toUpperCase();});
  x=x.replace(/\b(january|february|march|april|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan|feb|apr|jun|jul|aug|sept?|oct|nov|dec)\b/g,cap);
  x=x.replace(/\bmay(?=\s*\d)/g,"May").replace(/\b(\d+)(st|nd|rd|th)\b/gi,function(m,a,b){return a+b.toLowerCase();});
  x=x.replace(/\batlantic station\b/g,"Atlantic Station").replace(/\bstamford\b/g,"Stamford").replace(/\bfresh & co\b/g,"Fresh & Co").replace(/\baquarion\b/g,"Aquarion").replace(/\bfloors?(?=\s*\d)/g,cap);
  return cap(x);
}
function cleanTitle(s){
  s=String(s||"").replace(/^\s*((fwd?|re|fw)\s*:\s*)+/i,"").replace(/^\s*subject\s*:\s*/i,"").replace(/^\s*atlantic\s+station\s*(?::|-|–|—)\s*/i,"").replace(/\s+/g," ").trim();
  var letters=s.replace(/[^A-Za-z]/g,""),upper=s.replace(/[^A-Z]/g,"");
  if(letters.length>=6&&upper.length/letters.length>0.7)s=sentenceCase(s);
  s=s.replace(/(\d)\s*-\s*(\d)/g,"$1–$2").replace(/\s+-\s+/g," – ").replace(/\s*!+$/,"");
  // Capitals in only the first half ("SMELL OF SMOKE ON 17TH FLOOR – Immediately cease smoking") are calmed there
  var k=s.indexOf(" – ");
  if(k>0){var a=s.slice(0,k),al=a.replace(/[^A-Za-z]/g,""),au=a.replace(/[^A-Z]/g,"");if(al.length>=6&&au.length/al.length>0.7)s=sentenceCase(a)+s.slice(k);}
  // Two sentences in one subject: the second starts with a capital too, except the building's usual tail
  s=s.replace(/\s*\.\s*(to be restored (?:soon|shortly|momentarily))$/i,function(m,a){return ": "+a.toLowerCase();}).replace(/([a-z]{3,}[.!?] +)([a-z])/g,function(m,a,b){return a+b.toUpperCase();});
  return s||"Building notice";
}
function cleanText(x){
  return String(x||"").replace(/^\s*(atlantic-station\s*)?(welcome to atlantic station( west)?!?\s*)?(atlantic sta(?:tion|ton)\s*)?(\bAS\b\s*)?\.?\s*/i,"").replace(/^(dear|good (morning|afternoon|evening)|hello|hi)\b[^,.:!]{0,60}[,.:!]\s*/i,"").trim();
}
function placeName(w){
  w=String(w||"");
  if(LANG!=="es"||!w)return w;
  if(PLACES_ES[w])return PLACES_ES[w];
  return w.replace(/^One stack, floors /,"Una línea, pisos ").replace(/^Floors /,"Pisos ").replace(/^(\d{1,2})(?:st|nd|rd|th) floor$/,"Piso $1");
}
function durT(d){
  d=String(d||"");
  if(LANG!=="es"||!d)return d;
  return d.replace(/same day \(no restoration notice\)/i,"mismo día (sin aviso de restablecimiento)").replace(/\bsame day\b/i,"mismo día").replace(/ongoing at time of notice/i,"en curso al momento del aviso").replace(/\bnot announced\b/i,"no anunciado").replace(/\bovernight\b/i,"durante la noche").replace(/\bexpected\b/i,"previsto").replace(/\bintermittent\b/i,"intermitente").replace(/\bdays\b/g,"días").replace(/\bday\b/g,"día");
}
function floorRange(w){
  w=String(w||"");
  if(/whole building|all units|all floors|building-wide/i.test(w))return {lo:6,hi:26};
  var m=/(\d{1,2})\s*[A-Z]?\s*[–—-]\s*(\d{1,2}|P2|PH)\b/i.exec(w);
  if(m){var a=+m[1],b=/^\d+$/.test(m[2])?+m[2]:27;return {lo:Math.min(a,b),hi:Math.max(a,b)};}
  m=/\b(\d{1,2})(?:st|nd|rd|th)\s+floor/i.exec(w);if(m)return {lo:+m[1],hi:+m[1]};
  if(/upper floors/i.test(w))return {lo:17,hi:26};
  if(/lower floors/i.test(w))return {lo:6,hi:16};
  return null;
}
function reachesUpper(w){var f=floorRange(w);return !!f&&f.hi>=17&&f.lo<=26;}
function reachesLower(w){var f=floorRange(w);return !!f&&f.lo<=16&&f.hi>=6;}
function guessCat(r){
  if(r.cat)return r.cat;
  var g=r.g||"",s=(r.s+" "+r.x).toLowerCase();
  if(g==="sinks"||g==="hotwater")return "water";
  if(g==="smoke")return "fire";
  if(/clean/.test(s))return "clean";
  if(/window/.test(s))return "win";
  if(/ac unit|air condition|heat/.test(s))return "hvac";
  if(/ev charger|charger/.test(s))return "amen";
  if(/sink|leak|water|shower/.test(s))return "water";
  return "other";
}
function life(o,kind){
  o.ts=parse(o.d).getTime();
  var te=o.e?parse(o.e).getTime():o.ts;
  if(te<o.ts){te=o.ts;o.e="";o.est=false;}
  o.open=o.status==="open";
  if(o.open){te=Math.max(o.ts,TODAY);o.e="";o.est=false;}
  o.te=te;
  var pinned=o.banner==="pin"&&(!o.pinUntil||parse(o.pinUntil).getTime()>=TODAY);
  var legacy=!o.status&&!o.e&&o.ts<=TODAY&&(kind==="report"?(TODAY-o.ts)<=7*DAY:(o.t==="U"&&(TODAY-o.ts)<=3*DAY));
  o.active=o.banner!=="hide"&&o.ts<=TODAY&&(o.open||pinned||legacy);
  var last=o.confirmed||"";
  (o.updates||[]).forEach(function(u){if(u&&u.d&&u.d>last)last=u.d;});
  if(!last||last<o.d)last=o.d;
  o.lastConfirmed=last;
}
function lastUpdate(o){var u=null;(o.updates||[]).forEach(function(x){if(x&&x.d&&x.text&&(!u||x.d>=u.d))u=x;});return u;}
function normalize(list){
  return list.map(function(r,i){
    var eraw=r.e||"",est=eraw.charAt(0)==="~",e=est?eraw.slice(1):eraw;
    var m=!!r.m||/^[0-9]{4}-[0-9]{2}$/.test(r.d);
    var d=m?r.d.slice(0,7)+"-15":r.d;
    var w=r.w||"";if(/^Some/.test(w))w="Whole building";
    var x=(r.x||"").replace(/ Not counted toward the upper floors because the affected units weren.t named[.]/,"");
    var o={kind:"incident",i:i,id:String(r.id||("b"+i)),d:d,m:m,e:e,est:est,c:catOf(r.c).k,t:r.t||"N",s:cleanTitle(r.s),x:cleanText(x),w:w,g:r.g||"",dur:r.dur||"",img:r.img||[],src:r.src||"base",stack:r.stack||"",cat:r.cat||"",copies:r.copies||1,status:r.status||"",confirmed:r.confirmed||"",updates:Array.isArray(r.updates)?r.updates:[],banner:r.banner||"",pinUntil:r.pinUntil||""};
    if(o.c==="you")o.cat=guessCat(o);
    life(o,"incident");
    o.recent=(TODAY-o.ts)<=7*DAY&&o.ts<=TODAY;
    o.hours=o.c==="water"?hoursOf(o.dur):0;
    return o;
  });
}
function normReports(list){
  return list.filter(function(r){return r&&r.d;}).map(function(r,i){
    var o={kind:"report",i:i,id:String(r.id),d:r.d,e:(r.e||"").replace(/^~/,""),m:false,est:false,c:catOf(r.cat).k,cat:r.cat||"other",t:"R",s:cleanTitle(r.title),x:r.text||"",w:r.where||"",img:r.img||[],stack:r.stack||"",status:r.status||"",confirmed:r.confirmed||"",updates:Array.isArray(r.updates)?r.updates:[],banner:r.banner||"",pinUntil:r.pinUntil||"",name:r.name||"",anon:r.anon!==false};
    life(o,"report");
    return o;
  });
}
return {t:t,catOf:catOf,catName:catName,catShort:catShort,tcatName:tcatName,parse:parse,iso:iso,fmt:fmt,fmtShort:fmtShort,fmtDay:fmtDay,fmtRow:fmtRow,esc:esc,hoursOf:hoursOf,ago:ago,cap:cap,typeWord:typeWord,sentenceCase:sentenceCase,cleanTitle:cleanTitle,cleanText:cleanText,placeName:placeName,durT:durT,floorRange:floorRange,reachesUpper:reachesUpper,reachesLower:reachesLower,guessCat:guessCat,life:life,lastUpdate:lastUpdate,normalize:normalize,normReports:normReports,MONTHS:MONTHS,WDAYS:WDAYS,CATS:CATS,TICKET_CATS:TICKET_CATS,PLACES_ES:PLACES_ES};
}
// <<< end of the block copied from index.html

// The top of the homepage, as index.html draws it (the hero in render()); keep the two in step.
// (When this was written, a browser test compared it line for line with what the page itself draws from the same record.)
function siteHero(R) {
  const C = R.C, t = C.t, TODAY = R.TODAY, DAY = 86400000, rows = R.rows, reps = R.reps;
  const isProblem = r => r.kind === "report" || r.t === "U" || r.t === "R";
  const open = rows.filter(r => r.active).concat(reps.filter(r => r.active));
  open.sort((a, b) => (b.lastConfirmed > a.lastConfirmed ? 1 : b.lastConfirmed < a.lastConfirmed ? -1 : 0) || b.ts - a.ts);
  const item = r => {
    const bits = [];
    if (r.w) bits.push(esc(C.placeName(r.w)));
    const days = Math.round((TODAY - r.ts) / DAY) + 1;
    if (r.open && days > 1) { bits.push(esc(t("since", { date: C.fmtShort(r.ts) }))); bits.push("<strong>" + esc(t("dayN", { n: days })) + "</strong>"); }
    else bits.push(esc(t("started", { date: C.fmtShort(r.ts) })));
    const u = C.lastUpdate(r);
    if (u) { let txt = String(u.text); if (txt.length > 110) txt = txt.slice(0, 108).replace(/\s+\S*$/, "") + "…"; bits.push(esc(t("updateOn", { date: C.fmtShort(C.parse(u.d).getTime()), text: txt }))); }
    if (r.open && (TODAY - C.parse(r.lastConfirmed).getTime()) > 14 * DAY) bits.push(esc(t("lastConfirmed", { date: C.fmtShort(C.parse(r.lastConfirmed).getTime()) })));
    return '<li><a href="/entry/' + encodeURIComponent(r.id) + '">' + esc(r.s) + '</a> <span class="meta">' + bits.join(" · ") + '</span></li>';
  };
  const banner = (R.pub.banner && R.pub.banner.text) || "";
  const out = { calm: false };
  if (banner) out.active = '<li>' + esc(banner) + '</li>' + open.slice(0, 3).map(item).join("");
  else if (open.length) out.active = open.slice(0, 4).map(item).join("") + (open.length > 4 ? '<li class="meta"><a href="#log-h">' + esc(t("hero.more", { n: open.length - 4 })) + '</a></li>' : '');
  else { out.calm = true; out.active = "<li>" + esc(t("hero.nothing")) + "</li>"; }
  const soon = rows.filter(r => r.t === "S" && !r.m && r.te >= TODAY).sort((a, b) => a.ts - b.ts);
  out.soon = soon.slice(0, 4).map(r => {
    const when = r.ts <= TODAY ? t("nowThrough", { date: C.fmtDay(r.te) }) : (C.fmtDay(r.ts) + (r.te > r.ts ? " – " + C.fmtDay(r.te) : ""));
    return '<li><a href="/entry/' + encodeURIComponent(r.id) + '">' + esc(r.s) + '</a> <span class="meta">' + esc(C.cap(when)) + (r.w && r.s.indexOf(r.w) < 0 ? " · " + esc(C.placeName(r.w)) : "") + '</span></li>';
  }).join("");
  const lastHit = test => { let best = null; rows.forEach(r => { if (r.c !== "water" || r.t === "N" || r.ts > TODAY || !test(r.w)) return; const v = Math.min(r.te, TODAY); if (best === null || v > best) best = v; }); return best; };
  const up = lastHit(C.reachesUpper), low = lastHit(C.reachesLower);
  const fact = (k, v) => '<li>' + esc(t(k, { when: "\u0000" })).replace("\u0000", "<strong>" + esc(v !== null ? C.ago(v) : t("never")) + "</strong>") + '</li>';
  out.facts = fact("facts.upper", up) + fact("facts.lower", low);
  const probs = rows.filter(isProblem).length + reps.length;
  const recent = rows.filter(r => isProblem(r) && r.ts <= TODAY && (TODAY - r.ts) <= 30 * DAY).length + reps.filter(r => r.ts <= TODAY && (TODAY - r.ts) <= 30 * DAY).length;
  const wateru = rows.filter(r => r.c === "water" && r.t === "U").length;
  out.stats = '<div><b>' + probs + '</b> <span>' + esc(t("stats.problems")) + '</span></div> <div><b>' + wateru + '</b> <span>' + esc(t("stats.water")) + '</span></div> <div><b>' + recent + '</b> <span>' + esc(t("stats.recent")) + '</span></div>';
  const newest = Math.max.apply(null, rows.concat(reps).filter(r => !r.m && r.ts <= TODAY).map(r => Math.min(TODAY, Math.max(r.ts, C.parse(r.lastConfirmed).getTime()))));
  out.updated = isFinite(newest) ? esc(t("hero.updated", { date: C.fmt(newest) })) : "";
  // Days with water interrupted (the sentence over the calendar)
  const isWater = r => r.t !== "N" && !r.m && (r.c === "water" || r.g === "hotwater");
  const fd = {}, fu = {}, ad = {};
  rows.concat(reps).forEach(r => { if (!isWater(r)) return; for (let ts = r.ts; ts <= r.te; ts += DAY) { const k = C.iso(ts); ad[k] = 1; if (C.reachesUpper(r.w)) { fd[k] = 1; if (r.t === "U" || r.t === "R") fu[k] = 1; } } });
  out.calstat = esc(t("cal.stat", { n: Object.keys(fd).length, u: Object.keys(fu).length, a: Object.keys(ad).length }));
  return out;
}
// The newest rows of each list, as plain HTML for readers without scripts (search engines); the page redraws them
function siteLists(R) {
  const C = R.C, t = C.t, TODAY = R.TODAY, DAY = 86400000;
  const pill = (k, label, extra) => '<span class="pill' + (extra ? " " + extra : "") + '" style="--pc:var(--c-' + C.catOf(k).k + ');--pt:var(--t-' + C.catOf(k).k + ')">' + esc(label || C.catName(k)) + '</span>';
  const newest = (a, b) => (b.ts - a.ts) || (b.i - a.i);
  const link = r => '<a href="/entry/' + encodeURIComponent(r.id) + '">' + esc(r.s) + '</a>';
  const what = r => { const u = C.lastUpdate(r); return '<td class="what"><strong>' + link(r) + '</strong>' + (r.x ? ' <span class="x">' + esc(r.x) + '</span>' : '') + (u ? ' <span class="upd">' + esc(t("updateOn", { date: C.fmtShort(C.parse(u.d).getTime()), text: u.text })) + '</span>' : '') + '</td>'; };
  const when = r => {
    let h = esc(C.fmtRow(r));
    if (r.open) h += ' <span class="st open">' + esc(t("stillGoing")) + '</span> <span class="end">' + esc(t("dayN", { n: Math.round((TODAY - r.ts) / DAY) + 1 })) + '</span>';
    else if (r.e && r.e > r.d) h += ' <span class="end">' + esc(r.est ? t("toDate", { date: t("aboutDate", { date: C.fmt(r.e) }) }) : t("toDate", { date: C.fmt(r.e) })) + '</span>';
    if (r.dur) h += ' <span class="end">' + esc(C.durT(r.dur)) + '</span>';
    return h;
  };
  const where = r => esc(C.placeName(r.w)) + (r.stack ? ", " + esc(t("lineOf", { x: r.stack })) : "") + (r.copies > 1 ? ' <span class="end">' + esc(t("forwardedBy", { n: r.copies })) + '</span>' : '');
  const log = R.rows.slice().sort(newest).slice(0, 25).map(r => '<tr id="entry-' + esc(r.id) + '" data-id="' + esc(r.id) + '"><td class="dt">' + when(r) + '</td><td class="cat">' + (r.c === "you" ? pill(r.cat, C.tcatName(r.cat), "tk") : pill(r.c)) + '</td><td class="typ ' + esc(String(r.t).toLowerCase()) + '">' + esc(C.typeWord(r)) + '</td>' + what(r) + '<td class="where">' + where(r) + '</td></tr>').join("");
  const tickets = R.rows.filter(r => r.c === "you").sort(newest).slice(0, 10).map(r => '<tr data-id="' + esc(r.id) + '"><td class="dt">' + esc(C.fmtRow(r)) + '</td><td class="cat">' + pill(r.cat, C.tcatName(r.cat)) + '</td><td class="where">' + where(r) + '</td>' + what(r) + '</tr>').join("");
  const reports = R.reps.slice().sort((a, b) => (b.open - a.open) || b.ts - a.ts).slice(0, 6).map(r => {
    const meta = [C.fmt(r.d)];
    if (r.open) meta.push(t("stillGoing")); else if (r.e) meta.push(t("resolvedOn", { date: C.fmt(r.e) }));
    if (r.w) meta.push(C.placeName(r.w)); if (r.stack) meta.push(t("lineOf", { x: r.stack })); meta.push(r.name && !r.anon ? t("rp.by", { name: r.name }) : t("rp.anon"));
    return '<article class="report" id="report-' + esc(r.id) + '"><div class="body"><p class="meta">' + esc(meta.join(" · ")) + '</p><h3>' + link(r) + '</h3><p>' + esc(r.x) + '</p><div class="foot">' + pill(r.c, C.tcatName(r.cat)) + '</div></div></article>';
  }).join("");
  const lfoot = '<span>' + esc(t("showing", { a: Math.min(25, R.rows.length), b: R.rows.length })) + '</span> <a href="/archive/">' + esc(t("scope.archive")) + '</a>';
  return { log: log, tickets: tickets, reports: reports, lfoot: lfoot };
}
// The homepage from GitHub Pages, with the record written into the places index.html marks with <!--b:name--> comments.
// The file is cut at its markers once (homeParts), so writing a fresh page is one pass over it.
function homeParts(text) {
  const parts = [], re = /<!--b:(\w+)-->[\s\S]*?<!--\/b:\1-->/g;
  let at = 0, m;
  while ((m = re.exec(text))) { parts.push(text.slice(at, m.index), m[1]); at = m.index + m[0].length; }
  parts.push(text.slice(at));
  return parts;   // text, name, text, name, ..., text
}
function homeHtml(env, R, parts) {
  if (parts.indexOf("data") < 0 || parts.indexOf("active") !== 1) return null;   // a homepage from before the markers existed
  const live = sitePub(R.pub); live.caps = caps(env);
  const hero = siteHero(R), lists = siteLists(R);
  const fill = { active: hero.active, soon: hero.soon, facts: hero.facts, stats: hero.stats, updated: hero.updated, calstat: hero.calstat, tickets: lists.tickets, reports: lists.reports, log: lists.log, lfoot: lists.lfoot,
    data: '<script id="asr-data" type="application/json">' + safeJson({ at: Date.now(), pages: true, base: R.base, live: live }) + '</script>' };
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    let p = parts[i];
    if (i % 2) { out.push("<!--b:" + p + "-->" + (fill[p] != null ? fill[p] : "") + "<!--/b:" + p + "-->"); continue; }
    if (i === 0) {
      // Everything before the first marker: the head, and the opening of the hero
      p = p.replace('class="wrap skel" id="hero"', 'class="wrap" id="hero"');
      if (hero.calm) p = p.replace('<div class="alert" id="alert"', '<div class="alert ok" id="alert"');
    } else if (i === 2 && hero.soon) p = p.replace('aria-labelledby="soonH" hidden>', 'aria-labelledby="soonH">');   // between "active" and "soon": the Coming up box
    out.push(p);
  }
  return out.join("");
}
// Writing that page takes more processor time than the free plan allows one request, so a request for / never does
// it. The finished page is kept in KV under "site:home", stamped with the version of the live record and the day
// (the way the record itself is kept under "site:rec"); a request reads the stamp and hands the kept page on, or,
// when there is none or it is out of date, lets GitHub Pages answer with the static page, which then draws itself.
// announce() rewrites the kept page after every change to the record and every hour, once the / route is in use
// (sys.home, set the first time a request for / reaches this Worker). The kept page is in English: an address with
// anything after a ? (a language, a filter) is left to the static page, as the route itself only matches a bare /.
const HOME_KEY = "site:home", HOME_FORMAT = 1;
async function keptHome(env, ctx, url) {
  if (url.search || !env.SQL) return null;
  let row = null, kept = null;
  try { [row, kept] = await Promise.all([env.SQL.prepare("SELECT ver FROM docs WHERE id = ?").bind("pub").first(), env.DB.getWithMetadata(HOME_KEY, "stream")]); }
  catch (e) { row = null; kept = null; }   // no table yet: then nothing is kept either
  if (row && kept && kept.value && kept.metadata && kept.metadata.k === HOME_FORMAT + "|" + row.ver + "|" + nyDate())
    return new Response(kept.value, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" } });
  if (kept && kept.value) { try { await kept.value.cancel(); } catch (e) {} }
  else noteHome(env, ctx);   // no kept page at all: this may be the first request since the route was added
  return null;
}
// Bring the kept homepage up to date; does nothing when it already matches the record, the day and index.html.
async function keepHome(env) {
  if (!env.SQL) return false;
  const text = await originHome(env);
  if (!HOME_CACHE.parts) HOME_CACHE.parts = homeParts(text);
  if (!HOME_CACHE.sha) HOME_CACHE.sha = await sha(text);
  const [row, stamp] = await Promise.all([env.SQL.prepare("SELECT ver FROM docs WHERE id = ?").bind("pub").first(), env.DB.get(HOME_KEY + ":k", "json")]);
  if (!row) return false;
  if (stamp && stamp.k === HOME_FORMAT + "|" + row.ver + "|" + nyDate() && stamp.h === HOME_CACHE.sha) return false;
  const R = await siteRecord(env, "en", null, true);
  const page = homeHtml(env, R, HOME_CACHE.parts);
  if (!page) return false;
  const k = HOME_FORMAT + "|" + R.ver + "|" + R.today;
  await env.DB.put(HOME_KEY, page, { metadata: { k: k } });
  await env.DB.put(HOME_KEY + ":k", JSON.stringify({ k: k, h: HOME_CACHE.sha, at: Date.now() }));
  return true;
}
// The first time a request for / reaches this Worker, remember that the route is in use and write the first kept page.
let HOME_NOTED = false;
function noteHome(env, ctx) {
  if (HOME_NOTED) return;
  HOME_NOTED = true;
  const p = (async () => {
    let fresh = false;
    await mutateDoc(env, "sys", sys => { fresh = false; if (sys.home) return false; sys.home = nyDate(); fresh = true; }, ctx);
    if (fresh) await keepHome(env);
  })().catch(e => console.log("noteHome failed: " + (e && e.message)));
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
}

// ---------- the Worker's own pages: one per entry, the archive by year, the water report ----------
// Words only these pages use; the rest come from the homepage's dictionary, through siteCore
const PW = {
  en: {
    back: "Back to the record", gone: "That entry is no longer on the site.", site: "Atlantic Station, 355 Atlantic Street, Stamford CT",
    fromLog: "From the resident-run maintenance log for Atlantic Station, 355 Atlantic Street, Stamford, CT.",
    since: "On this site since {date}", changed: "last changed {date}", yearAll: "All {year} entries", count: "{n} entries", count1: "1 entry",
    arTitle: "All entries by year | Atlantic Station, 355 Atlantic Street, Stamford",
    arDesc: "Every dated entry in the resident-run maintenance log for Atlantic Station, 355 Atlantic Street, Stamford, CT, listed by year with a link to each record.",
    arH1: "Every entry in the log, by year",
    arLead: "{n} entries for Atlantic Station at 355 Atlantic Street ({first} – {last}), newest first. Each title opens that entry's own page.",
    arYears: "Years",
    wTitle: "Water interruptions at 355 Atlantic Street in Stamford | Atlantic Station resident log",
    wDesc: "Dated record of water and hot water interruptions at Atlantic Station, 355 Atlantic Street, Stamford, CT: unplanned outages and scheduled shutoffs by floor.",
    wH1: "Water interruptions at 355 Atlantic Street in Stamford", wKicker: "Atlantic Station · resident-run maintenance log",
    wLead: "A dated list of every water and hot water interruption in the residents' log for Atlantic Station. Scheduled work is kept apart from unplanned outages, and the building's own notices are kept apart from what residents reported themselves.",
    wAsOf: "Figures as of {date}",
    wSum1: "The log holds {u} unplanned water and plumbing incidents and {s} scheduled water shutoffs at 355 Atlantic Street ({first} – {last}).",
    wSumSrc: "{ub} of the unplanned incidents come from the building's own notices to residents. The other {uc} were reported by residents and are listed with the resident reports below.",
    wSumSrc1: "{ub} of the unplanned incidents come from the building's own notices to residents. The other one was reported by residents and is listed with the resident reports below.",
    wSum2: "Going by the building's notices alone, water or hot water was interrupted on {a} separate days, {un} of them because of an unplanned outage. Floors 17–26 were affected on {n} of those days and floors 6–16 on {lo}.",
    wSumCal: "The calendar on the homepage counts every source together: building notices, resident reports, and heating entries that cut hot water. By that count, water or hot water was interrupted on floors 17–26 on {n} separate days, {u} of them unplanned, and on {a} days counting any floor.",
    wSumOpen: "{n} are still going.", wSumOpen1: "1 is still going.",
    wSum3: "In all, residents have added {r} tickets and reports about water. They are listed separately at the end because they are self-reported and not verified.",
    wHvac: "{n} heating entries also mention hot water (the boilers supply both). They are filed under heating and are not in the lists below.",
    wYearH: "By year", thYear: "Year", thU: "Unplanned, building notices", thS: "Scheduled", thR: "Reported by residents", total: "Total",
    wUH: "Unplanned interruptions", wUNote: "Outages, leaks, emergency shutoffs and discolored water that the building told residents about as they happened, not ahead of time. Newest first.",
    wSH: "Scheduled shutoffs", wSNote: "Work the building announced ahead of time, dated on the days the water was off. Newest first.",
    wNH: "Announcements about the water system", wRH: "Reported by residents",
    wRNote: "Tickets, reports and summaries of the residents' chat about water. These are self-reported and have not been verified by the building or anyone else. Newest first.",
    wSrc: "Source: {s}", srcNotice: "building notice", srcEditor: "added by the site's editor", srcChat: "residents' chat, summarized (self-reported)", srcTicket: "resident ticket (self-reported)", srcReport: "resident report (self-reported)",
    wHowH: "How to read this",
    wHowEst: "A duration written with ≈ is worked out from the times on the building's emails, from the first notice to the one saying service was back, so it is close but not exact. “Not announced” means the building never said when service returned.",
    wCiteH: "Citing this report", wCite: "Residents of 355 Atlantic Street. “Water interruptions at 355 Atlantic Street in Stamford.” {url}. Figures as of {date}.",
    wCiteNote: "Each title above opens that entry's own page, which stays at the same address.", wAll: "See every water entry in the full log"
  },
  es: {
    back: "Volver al registro", gone: "Esa entrada ya no está en el sitio.", site: "Atlantic Station, 355 Atlantic Street, Stamford CT",
    fromLog: "Del registro de mantenimiento que llevan los residentes de Atlantic Station, 355 Atlantic Street, Stamford, CT.",
    since: "En este sitio desde el {date}", changed: "última modificación: {date}", yearAll: "Todas las entradas de {year}", count: "{n} entradas", count1: "1 entrada",
    arTitle: "Todas las entradas por año | Atlantic Station, 355 Atlantic Street, Stamford",
    arDesc: "Todas las entradas con fecha del registro de mantenimiento que llevan los residentes de Atlantic Station, 355 Atlantic Street, Stamford, CT, por año y con enlace a cada una.",
    arH1: "Todas las entradas del registro, por año",
    arLead: "{n} entradas de Atlantic Station, en 355 Atlantic Street ({first} – {last}), de la más reciente a la más antigua. Cada título abre la página de esa entrada.",
    arYears: "Años",
    wTitle: "Interrupciones de agua en 355 Atlantic Street, Stamford | Registro de residentes de Atlantic Station",
    wDesc: "Registro con fechas de las interrupciones de agua y agua caliente en Atlantic Station, 355 Atlantic Street, Stamford, CT: cortes imprevistos y programados, por piso.",
    wH1: "Interrupciones de agua en 355 Atlantic Street, Stamford", wKicker: "Atlantic Station · registro de mantenimiento de los residentes",
    wLead: "Lista con fechas de cada interrupción de agua y agua caliente en el registro de los residentes de Atlantic Station. Los trabajos programados aparecen separados de las interrupciones imprevistas, y los avisos del edificio, separados de lo que reportaron los propios residentes.",
    wAsOf: "Cifras al {date}",
    wSum1: "El registro tiene {u} incidentes imprevistos de agua y plomería y {s} cortes de agua programados en 355 Atlantic Street ({first} – {last}).",
    wSumSrc: "{ub} de los incidentes imprevistos provienen de los avisos del propio edificio. Los otros {uc} los reportaron residentes y aparecen abajo con los reportes de residentes.",
    wSumSrc1: "{ub} de los incidentes imprevistos provienen de los avisos del propio edificio. El otro lo reportaron residentes y aparece abajo con los reportes de residentes.",
    wSum2: "Según los avisos del edificio únicamente, el agua o el agua caliente se interrumpió en {a} días distintos, {un} de ellos por una interrupción imprevista. Los pisos 17–26 se vieron afectados en {n} de esos días y los pisos 6–16 en {lo}.",
    wSumCal: "El calendario de la página principal cuenta todas las fuentes juntas: avisos del edificio, reportes de residentes y entradas de calefacción que cortaron el agua caliente. Según esa cuenta, el agua o el agua caliente se interrumpió en los pisos 17–26 en {n} días distintos, {u} de ellos imprevistos, y en {a} días contando cualquier piso.",
    wSumOpen: "{n} siguen en curso.", wSumOpen1: "1 sigue en curso.",
    wSum3: "En total, los residentes han agregado {r} solicitudes y reportes sobre el agua. Aparecen por separado al final porque son autorreportados y no están verificados.",
    wHvac: "{n} entradas de calefacción también mencionan el agua caliente (las calderas dan ambas). Están archivadas como calefacción y no aparecen en las listas de abajo.",
    wYearH: "Por año", thYear: "Año", thU: "Imprevistos, avisos del edificio", thS: "Programados", thR: "Reportados por residentes", total: "Total",
    wUH: "Interrupciones imprevistas", wUNote: "Interrupciones, fugas, cortes de emergencia y agua turbia que el edificio comunicó a los residentes mientras ocurrían, no con anticipación. De la más reciente a la más antigua.",
    wSH: "Cortes programados", wSNote: "Trabajos que el edificio anunció con anticipación, con la fecha de los días sin agua. Del más reciente al más antiguo.",
    wNH: "Anuncios sobre el sistema de agua", wRH: "Reportado por residentes",
    wRNote: "Solicitudes, reportes y resúmenes del chat de residentes sobre el agua. Son autorreportados y no los ha verificado el edificio ni nadie más. De lo más reciente a lo más antiguo.",
    wSrc: "Fuente: {s}", srcNotice: "aviso del edificio", srcEditor: "agregado por el editor del sitio", srcChat: "chat de residentes, resumido (autorreportado)", srcTicket: "solicitud de residente (autorreportada)", srcReport: "reporte de residente (autorreportado)",
    wHowH: "Cómo leer esto",
    wHowEst: "Una duración escrita con ≈ se calcula con las horas de los correos del edificio, desde el primer aviso hasta el que dice que el servicio volvió, así que es cercana pero no exacta. “No anunciado” significa que el edificio nunca dijo cuándo volvió el servicio.",
    wCiteH: "Cómo citar este informe", wCite: "Residentes de 355 Atlantic Street. “Interrupciones de agua en 355 Atlantic Street, Stamford.” {url}. Cifras al {date}.",
    wCiteNote: "Cada título abre la página de esa entrada, que conserva siempre la misma dirección.", wAll: "Ver todas las entradas de agua en el registro completo"
  }
};
function pw(lang, k, v) { let s = PW[lang === "es" ? "es" : "en"][k]; if (s == null) s = PW.en[k]; if (v) s = s.replace(/\{(\w+)\}/g, (m, n) => v[n] != null ? v[n] : m); return s; }
const LD_PLACE = { "@type": "Place", name: "Atlantic Station", alternateName: "355 Atlantic Street", address: { "@type": "PostalAddress", streetAddress: "355 Atlantic Street", addressLocality: "Stamford", addressRegion: "CT", postalCode: "06901", addressCountry: "US" } };
const LD_ORG = { "@type": "Organization", name: "Residents of 355 Atlantic Street" };
function ldSite(site) { return { "@type": "WebSite", name: "355 Atlantic Street: the residents' maintenance record", url: site + "/" }; }
const ENTRY_CSS = ":root{--bg:#F4F6F8;--paper:#FFFFFF;--ink:#1B2430;--muted:#5D6877;--line:#D8DDE3;--line-strong:#AEB7C2;--zebra:#F8FAFB;--hover:#EEF3F8;--harbor:#16202B;--harbor-ink:#E9EEF3;--harbor-muted:#A9B8C8;--chip:#E6EAEE;--chip-on:#1B2430;--chip-on-ink:#F4F6F8;--focus:#2B6CB0;--c-water:#2B6CB0;--c-hvac:#DD6B20;--c-elev:#6B46C1;--c-win:#2C7A7B;--c-fire:#C53030;--c-amen:#B7791F;--c-garage:#5B6779;--c-pm:#38A169;--c-clean:#0E9488;--c-you:#D53F8C;--c-other:#7C8B9A;--t-water:#1E4E80;--t-hvac:#93410F;--t-elev:#52309A;--t-win:#1B5657;--t-fire:#9B1F1F;--t-amen:#734A0C;--t-garage:#3F4957;--t-pm:#1F5F3A;--t-clean:#0A5A52;--t-you:#9C1F60;--t-other:#4F5B68;--amber:#C98A1B;--amber-ink:#8A5A0B;--ok:#2F855A;--mark:#FFF1B8;--bad:#B91C1C;}@media (prefers-color-scheme: dark){:root{--bg:#0F151C;--paper:#171F29;--ink:#E6EAEF;--muted:#A3AEBC;--line:#2A333E;--line-strong:#465262;--zebra:#1A222D;--hover:#232E3B;--harbor:#0B1118;--harbor-ink:#E9EEF3;--harbor-muted:#A0B0C2;--chip:#232D38;--chip-on:#E6EAEF;--chip-on-ink:#0F151C;--focus:#6FA6E8;--c-water:#4F8FD6;--c-hvac:#EE8A3F;--c-elev:#8F74E3;--c-win:#3FA79B;--c-fire:#E25C5C;--c-amen:#D4A040;--c-garage:#8A97A9;--c-pm:#4CBF7E;--c-clean:#2FB8AA;--c-you:#E86AA6;--c-other:#8C9BAA;--t-water:#9CC4F2;--t-hvac:#F6B27F;--t-elev:#C2B1F5;--t-win:#86D3C9;--t-fire:#F5A3A3;--t-amen:#EBC883;--t-garage:#BCC6D2;--t-pm:#94DDB3;--t-clean:#7FDACF;--t-you:#F4A9CB;--t-other:#BCC6D0;--amber:#E0A23A;--amber-ink:#E9B65E;--ok:#4CBF7E;--mark:#5A4A12;--bad:#F07A7A;}}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font-family:\"IBM Plex Sans\",system-ui,-apple-system,\"Segoe UI\",Helvetica,Arial,sans-serif;font-size:16px;line-height:1.55;font-variant-numeric:tabular-nums}a{color:inherit}h1{font-family:\"Fraunces\",\"Iowan Old Style\",Georgia,serif;font-weight:500;letter-spacing:-0.01em;font-size:36px;line-height:1.12;margin:0 0 14px}.wrap{max-width:760px;margin:0 auto;padding:0 24px}@media (max-width:600px){.wrap{padding:0 16px}h1{font-size:28px}}.skip{position:absolute;left:12px;top:-60px;z-index:5;background:var(--paper);color:var(--ink);padding:10px 14px;border-radius:8px;font-weight:600;text-decoration:none}.skip:focus{top:10px}:focus-visible{outline:2px solid var(--focus);outline-offset:2px}.nav{background:var(--harbor);color:var(--harbor-ink)}.nav .wrap{display:flex;align-items:center;gap:12px;height:56px}.brand{font-family:\"Fraunces\",Georgia,serif;font-size:18px;text-decoration:none;white-space:nowrap}.navr{margin-left:auto;display:flex;align-items:center;gap:14px}.lang{border:1px solid rgba(255,255,255,.25);border-radius:8px;padding:7px 10px;font-size:14px;line-height:1.2;text-decoration:none;white-space:nowrap}.back{color:var(--harbor-muted);text-decoration:none;font-size:15px;white-space:nowrap;padding:10px 0}@media (max-width:480px){.brand{font-size:16px}.navr{gap:10px}.back{font-size:14px}}@media (max-width:420px){.nav .wrap{padding:0 12px;gap:8px}.brand{font-size:15px}.lang{padding:7px 8px;font-size:13px}}@media (max-width:400px){.back{display:none}}main.wrap{padding-top:32px;padding-bottom:48px}.kicker{font-size:14px;color:var(--muted);margin:0 0 8px}.meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;color:var(--muted);font-size:15px;margin:0 0 18px}.pill{display:inline-block;padding:2px 9px;border-radius:12px;font-size:14px;line-height:1.4;color:var(--pt);background:color-mix(in srgb,var(--pc) 13%,transparent);border:1px solid color-mix(in srgb,var(--pc) 28%,transparent)}.pill.tk{background:transparent;border-style:dashed}.typ{color:var(--ink)}.typ.u{font-weight:600;color:var(--t-fire)}.typ.r{font-weight:600;color:var(--t-you)}.st{display:inline-block;font-size:13px;font-weight:600;padding:1px 8px;border-radius:10px;background:color-mix(in srgb,var(--amber) 18%,transparent);color:var(--amber-ink);border:1px solid color-mix(in srgb,var(--amber) 40%,transparent)}.desc{font-size:17px;margin:0 0 16px;white-space:pre-line;overflow-wrap:anywhere}.updates{margin:0 0 18px;padding-left:20px}.updates li{margin:0 0 4px}.photos{display:flex;flex-wrap:wrap;gap:10px;margin:0 0 8px}.photos img{width:230px;max-width:100%;height:auto;aspect-ratio:4/3;object-fit:cover;border-radius:8px;border:1px solid var(--line);display:block}.actions{display:flex;flex-wrap:wrap;gap:12px;margin:24px 0}.btn{display:inline-flex;align-items:center;background:var(--ink);color:var(--bg);text-decoration:none;font-weight:600;font-size:15px;padding:11px 18px;border-radius:8px;min-height:44px}.btn.secondary{background:transparent;color:var(--ink);border:1px solid var(--line-strong)}.callout{border-left:3px solid var(--amber);padding:10px 16px;background:var(--paper);border-radius:0 10px 10px 0;margin:24px 0;color:var(--muted);font-size:15px}.callout p{margin:0}.pn{display:flex;justify-content:space-between;gap:20px;border-top:1px solid var(--line);padding-top:16px;font-size:15px}.pn a,.pn span{flex:1}.pn a:last-child{text-align:right}footer{border-top:1px solid var(--line);padding:24px 0 48px;color:var(--muted);font-size:15px}footer p{margin:0 0 10px}.flinks{display:flex;flex-wrap:wrap;gap:2px 20px;margin:0 0 14px}.flinks a{display:inline-flex;align-items:center;min-height:36px;font-weight:600;color:var(--ink);text-underline-offset:3px}.rec{color:var(--muted);font-size:14px;margin:0 0 4px}.rel{margin:-8px 0 0}";
// What the archive and the water report add to that
const LIST_CSS = ".lead{font-size:17px;margin:0 0 10px;max-width:68ch}.note{color:var(--muted);font-size:15px;margin:0 0 6px;max-width:68ch}h2{font-family:\"Fraunces\",\"Iowan Old Style\",Georgia,serif;font-weight:500;font-size:26px;line-height:1.2;margin:38px 0 6px;scroll-margin-top:12px}h2 small{font-family:\"IBM Plex Sans\",system-ui,sans-serif;font-size:14px;font-weight:400;color:var(--muted);margin-left:8px;white-space:nowrap}h3{font-size:17px;font-weight:600;margin:0;line-height:1.35}h3 a,.list a{text-underline-offset:3px;text-decoration-color:var(--line-strong);overflow-wrap:anywhere}.years{display:flex;flex-wrap:wrap;gap:8px;margin:18px 0 0;padding:0;list-style:none}.years a{display:inline-flex;align-items:center;min-height:40px;padding:6px 14px;border:1px solid var(--line-strong);border-radius:8px;text-decoration:none;font-weight:600;font-size:15px;background:var(--paper)}.list{list-style:none;margin:8px 0 0;padding:0;border-top:1px solid var(--line)}.list li{display:grid;grid-template-columns:76px 1fr;gap:2px 14px;padding:9px 0;border-bottom:1px solid var(--line)}.list time{color:var(--muted);font-size:15px;white-space:nowrap}.list a{font-weight:600}.list .m{grid-column:2;color:var(--muted);font-size:14px}@media (max-width:480px){.list li{grid-template-columns:1fr}.list .m{grid-column:1}}.recs{list-style:none;margin:10px 0 0;padding:0;border-top:1px solid var(--line)}.recs li{padding:14px 0;border-bottom:1px solid var(--line)}.recs p{margin:0}.recs .when{color:var(--muted);font-size:14.5px;margin:0 0 2px}.recs .when .st{margin-left:6px}.recs .x{margin:4px 0 0;overflow-wrap:anywhere}.recs .src{color:var(--muted);font-size:14px;margin:4px 0 0}.sum{background:var(--paper);border:1px solid var(--line);border-left:4px solid var(--focus);border-radius:0 10px 10px 0;padding:14px 18px;margin:18px 0 8px}.sum p{margin:0 0 8px}.sum p:last-child{margin:0}.sum .asof{font-size:14px;color:var(--muted);font-weight:600}table.yr{border-collapse:collapse;margin:10px 0 0;width:100%;max-width:580px;font-size:15px}table.yr th,table.yr td{padding:7px 10px;border-bottom:1px solid var(--line);text-align:right;overflow-wrap:anywhere;hyphens:auto}@media (max-width:480px){table.yr{table-layout:fixed;font-size:14px}table.yr th,table.yr td{padding:7px 5px}table.yr th:first-child,table.yr td:first-child{width:54px}table.yr thead th{font-size:12.5px;line-height:1.3}}table.yr th:first-child,table.yr td:first-child{text-align:left}table.yr thead th{font-weight:600;color:var(--muted);font-size:14px;vertical-align:bottom}table.yr tfoot th,table.yr tfoot td{font-weight:600;border-bottom:0}.how{margin:8px 0 0;padding-left:20px}.how li{margin:0 0 8px;max-width:70ch}.cite{background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin:10px 0 8px;font-size:15px;overflow-wrap:anywhere}";

// The frame these pages share: the head, the dark bar with the language switch, and a footer that links to the log,
// the archive and the water report
function pageTop(env, t, lang, path, title, extra, css) {
  const lq = lang === "es" ? "?lang=es" : "", other = lang === "es" ? "en" : "es";
  return '<!DOCTYPE html>\n<html lang="' + lang + '">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>' + esc(title) + '</title>\n' + extra +
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml">\n<link rel="alternate" type="application/rss+xml" title="355 Atlantic Street: outages and repairs" href="' + esc(env.API_ORIGIN) + '/feed.xml">\n' +
    '<link rel="preconnect" href="https://fonts.googleapis.com">\n<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n<link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">\n<style>' + ENTRY_CSS + (css || "") + '</style>\n</head>\n<body>\n' +
    '<a class="skip" href="#main">' + esc(t("skip")) + '</a>\n<header class="nav"><div class="wrap"><a class="brand" href="/' + lq + '">355 Atlantic Street</a><div class="navr"><a class="lang" href="' + esc(path) + (lang === "es" ? "" : "?lang=es") + '" hreflang="' + other + '" lang="' + other + '">' + esc(t("lang.other")) + '</a><a class="back" href="/' + lq + '">' + esc(pw(lang, "back")) + '</a></div></div></header>\n';
}
function pageFoot(t, lang) {
  const lq = lang === "es" ? "?lang=es" : "";
  return '<footer><div class="wrap"><p class="flinks"><a href="/' + lq + '#log-h">' + esc(t("nav.log")) + '</a> <a href="/archive/' + lq + '">' + esc(t("scope.archive")) + '</a> <a href="/water-interruptions/' + lq + '">' + esc(t("scope.water")) + '</a></p><p>' + esc(t("meth.keep.p5")) + '</p><p>' + esc(t("foot.p3")) + '</p></div></footer>\n</body>\n</html>\n';
}
// The head tags a page needs for search engines and link previews
function pageMeta(canon, title, desc, type, image, ld) {
  return '<meta name="description" content="' + esc(desc) + '">\n<link rel="canonical" href="' + esc(canon) + '">\n' +
    '<meta property="og:title" content="' + esc(title) + '">\n<meta property="og:description" content="' + esc(desc) + '">\n<meta property="og:type" content="' + type + '">\n<meta property="og:url" content="' + esc(canon) + '">\n<meta property="og:image" content="' + esc(image) + '">\n<meta property="og:site_name" content="355 Atlantic Street">\n<meta name="twitter:card" content="summary_large_image">\n' +
    '<script type="application/ld+json">' + safeJson(ld) + '</script>\n';
}
function timeTag(C, d, month) { return '<time datetime="' + esc(month ? String(d).slice(0, 7) : d) + '">' + esc(month ? C.fmtRow({ m: true, d: d }) : C.fmt(d)) + '</time>'; }
// The newest date on which anything in the list reached the site or changed, when that is known. Entries from before
// those dates were kept carry none, so until a live entry has one the answer is "not known" rather than an old date.
function lastChange(list) {
  let last = "", live = false;
  for (const r of list) { const d = r.md || r.pd || ""; if (!d) continue; if (d > last) last = d; if (r.kind === "report" || r.src !== "base") live = true; }
  return live ? last : "";
}

// What the water report lists: the building's water entries, residents' reports filed under water, and tickets about
// hot water (a ticket about a cracked sink is plumbing, but not an interruption)
function inWaterReport(r) { return r.kind === "report" ? r.c === "water" : r.c === "you" ? r.g === "hotwater" : r.c === "water"; }

// One entry on its own page: /entry/<id> (add ?lang=es for Spanish labels; the entry's own words stay as written)
async function entryPage(env, ctx, url) {
  let id = "";
  try { id = decodeURIComponent(url.pathname.slice(7)).replace(/\/+$/, ""); } catch (e) { id = ""; }
  const lang = url.searchParams.get("lang") === "es" ? "es" : "en";
  const R = await siteRecord(env, lang, ctx), C = R.C, t = C.t, site = env.SITE_ORIGIN, lq = lang === "es" ? "?lang=es" : "";
  const all = R.rows.concat(R.reps);
  const r = all.find(x => x.id === id);
  const foot = pageFoot(t, lang);
  if (!r) {
    const gone = pw(lang, "gone");
    return html(pageTop(env, t, lang, url.pathname, gone, '<meta name="robots" content="noindex">\n') + '<main class="wrap" id="main"><p class="kicker">' + esc(t("hero.kicker")) + '</p><h1>' + esc(gone) + '</h1><p class="actions"><a class="btn" href="/' + lq + '#log-h">' + esc(t("hero.browse")) + '</a></p></main>\n' + foot, 404, { "Cache-Control": "public, max-age=60" });
  }
  const rep = r.kind === "report", ticket = r.c === "you";
  const canon = site + "/entry/" + encodeURIComponent(r.id);
  const typeName = rep ? t("type.report") : ticket ? t("type.R") : t("type." + r.t);
  const catLabel = rep || ticket ? C.tcatName(r.cat) : C.catName(r.c);
  const when = C.fmtRow(r) + (!r.open && r.e && r.e > r.d ? " " + (r.est ? t("toDate", { date: t("aboutDate", { date: C.fmt(r.e) }) }) : t("toDate", { date: C.fmt(r.e) })) : "");
  const place = r.w ? C.placeName(r.w) + (r.stack ? ", " + t("lineOf", { x: r.stack }) : "") : "";
  const state = r.open ? t("stillGoing") : rep && r.e ? t("resolvedOn", { date: C.fmt(r.e) }) : r.status === "resolved" ? t("resolved") : "";
  const title = r.s + ", " + C.fmtRow(r) + ": " + pw(lang, "site");
  // The description is this entry's own: what kind of thing it was, where, when and how it stands, then its words
  // (an entry with no words of its own says where it comes from instead)
  let desc = [typeName, catLabel, place, when, state, r.dur ? C.durT(r.dur) : ""].filter(Boolean).join(" · ") + ". " + (String(r.x || "").replace(/\s+/g, " ").trim() || pw(lang, "fromLog"));
  if (desc.length > 220) desc = desc.slice(0, 218).replace(/\s+\S*$/, "") + "…";
  const img = (r.img || [])[0];
  const image = img ? env.API_ORIGIN + "/img/" + encodeURIComponent(img) : site + "/og.png";
  // Dates: the day the entry reached the site and the day it last changed, only where those are on record (see
  // pageDates). The day the incident itself happened is what the entry covers, not when it was published.
  const ld = { "@context": "https://schema.org", "@type": "Article", headline: r.s, mainEntityOfPage: canon, image: image,
    temporalCoverage: r.m ? r.d.slice(0, 7) : (!r.open && r.e && r.e > r.d ? r.d + "/" + r.e : r.d),
    isPartOf: ldSite(site), about: LD_PLACE, author: LD_ORG, publisher: LD_ORG };
  if (r.pd) ld.datePublished = r.pd;
  if (r.md || r.pd) ld.dateModified = r.md || r.pd;
  const meta = pageMeta(canon, r.s + " · " + C.fmtRow(r), desc, "article", image, ld);
  const k = C.catOf(rep || ticket ? r.cat : r.c).k;
  const bits = ['<span class="pill' + (ticket ? " tk" : "") + '" style="--pc:var(--c-' + k + ');--pt:var(--t-' + k + ')">' + esc(catLabel) + '</span>',
    '<span class="typ ' + (rep ? "r" : esc(String(r.t).toLowerCase())) + '">' + esc(typeName) + '</span>', '<span>' + esc(when) + '</span>'];
  if (place) bits.push('<span>' + esc(place) + '</span>');
  if (r.open) bits.push('<span class="st">' + esc(t("stillGoing")) + '</span><span>' + esc(t("dayN", { n: Math.round((R.TODAY - r.ts) / 86400000) + 1 })) + '</span>');
  else if (rep && r.e) bits.push('<span>' + esc(t("resolvedOn", { date: C.fmt(r.e) })) + '</span>');
  if (r.dur) bits.push('<span>' + esc(C.durT(r.dur)) + '</span>');
  if (rep) bits.push('<span>' + esc(r.name && !r.anon ? t("rp.by", { name: r.name }) : t("rp.anon")) + '</span>');
  if (r.copies > 1) bits.push('<span>' + esc(t("forwardedBy", { n: r.copies })) + '</span>');
  const ups = (r.updates || []).filter(u => u && u.d && u.text).slice().sort((a, b) => String(a.d).localeCompare(String(b.d)));
  const photos = (r.img || []).map(i => '<a href="' + esc(env.API_ORIGIN) + '/img/' + encodeURIComponent(i) + '"><img src="' + esc(env.API_ORIGIN) + '/img/' + encodeURIComponent(i) + '?s=t" alt="' + esc(t("rp.photoAlt", { t: r.s })) + '" loading="lazy" width="400" height="300"></a>').join("");
  const stamp = [r.pd ? esc(pw(lang, "since", { date: "\u0000" })).replace("\u0000", timeTag(C, r.pd)) : "", r.md ? esc(pw(lang, "changed", { date: "\u0000" })).replace("\u0000", timeTag(C, r.md)) : ""].filter(Boolean).join(" · ");
  const year = r.d.slice(0, 4);
  const rel = (inWaterReport(r) ? '<a href="/water-interruptions/' + lq + '">' + esc(t("scope.water")) + '</a> ' : '') + '<a href="/archive/' + lq + '#y' + esc(year) + '">' + esc(pw(lang, "yearAll", { year: year })) + '</a>';
  // Neighbours in time, so every entry page links to two more
  const at = R.ord.indexOf(r.id), near = k => (at >= 0 && R.ord[k] !== undefined ? all.find(x => x.id === R.ord[k]) : undefined);
  const older = near(at - 1), newer = near(at + 1);
  const keep = rep || ticket ? t("meth.keep.p1") : r.src === "discord" ? t("meth.keep.p2") : t("meth.keep.p4");
  const body = '<main class="wrap" id="main">\n<p class="kicker">' + esc(t("hero.kicker")) + '</p>\n<h1>' + esc(r.s) + '</h1>\n<p class="meta">' + bits.join("") + '</p>\n' +
    (r.x ? '<p class="desc">' + esc(r.x) + '</p>\n' : '') +
    (ups.length ? '<ul class="updates">' + ups.map(u => '<li>' + esc(t("updateOn", { date: C.fmtShort(C.parse(u.d).getTime()), text: u.text })) + '</li>').join("") + '</ul>\n' : '') +
    (photos ? '<div class="photos">' + photos + '</div>\n' : '') +
    (stamp ? '<p class="rec">' + stamp.charAt(0).toUpperCase() + stamp.slice(1) + '</p>\n' : '') +
    '<p class="actions"><a class="btn" href="/' + lq + (rep ? "#report-" : "#entry-") + encodeURIComponent(r.id) + '">' + esc(t("hero.browse")) + '</a><a class="btn secondary" href="/submit.html' + lq + (rep ? "#report" : ticket ? "#ticket" : "") + '">' + esc(rep ? t("rp.add") : ticket ? t("tk.add") : t("hero.add")) + '</a></p>\n' +
    '<p class="flinks rel">' + rel + '</p>\n' +
    '<div class="callout"><p>' + esc(keep) + '</p></div>\n' +
    ((older || newer) ? '<nav class="pn">' + (older ? '<a href="/entry/' + encodeURIComponent(older.id) + lq + '" rel="prev">← ' + esc(older.s) + '</a>' : '<span></span>') + (newer ? '<a href="/entry/' + encodeURIComponent(newer.id) + lq + '" rel="next">' + esc(newer.s) + ' →</a>' : '') + '</nav>\n' : '') +
    '</main>\n';
  return html(pageTop(env, t, lang, url.pathname, title, meta) + body + foot, 200, { "Cache-Control": "public, max-age=300" });
}

// Every entry, newest first, under a heading per year: /archive/ (plain links, for readers and search engines alike)
async function archivePage(env, ctx, url) {
  const lang = url.searchParams.get("lang") === "es" ? "es" : "en";
  const R = await siteRecord(env, lang, ctx), C = R.C, t = C.t, site = env.SITE_ORIGIN, lq = lang === "es" ? "?lang=es" : "";
  const all = R.rows.concat(R.reps).filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r.d)).sort((a, b) => byTime(b, a));
  const years = [], by = {};
  for (const r of all) { const y = r.d.slice(0, 4); if (!by[y]) { by[y] = []; years.push(y); } by[y].push(r); }
  const count = n => pw(lang, n === 1 ? "count1" : "count", { n: n });
  const day = r => { const x = C.parse(r.d), mon = C.MONTHS[lang][x.getUTCMonth()]; return r.m ? mon : lang === "es" ? x.getUTCDate() + " " + mon : mon + " " + x.getUTCDate(); };
  const kind = r => r.kind === "report" ? t("type.report") : r.c === "you" ? t("type.R") : t("type." + r.t);
  const cat = r => r.kind === "report" || r.c === "you" ? C.tcatName(r.cat) : C.catName(r.c);
  const item = r => '<li><time datetime="' + esc(r.m ? r.d.slice(0, 7) : r.d) + '">' + esc(day(r)) + '</time> <a href="/entry/' + encodeURIComponent(r.id) + lq + '">' + esc(r.s) + '</a> <span class="m">' +
    esc([kind(r), cat(r), r.w ? C.placeName(r.w) : ""].filter(Boolean).join(" · ")) + (r.open ? ' · <strong>' + esc(t("stillGoing")) + '</strong>' : '') + '</span></li>';
  const canon = site + "/archive/", title = pw(lang, "arTitle"), desc = pw(lang, "arDesc"), changed = lastChange(all);
  const ld = { "@context": "https://schema.org", "@type": "CollectionPage", name: pw(lang, "arH1"), url: canon, inLanguage: lang, isPartOf: ldSite(site), about: LD_PLACE, publisher: LD_ORG };
  if (changed) ld.dateModified = changed;
  const lead = all.length ? pw(lang, "arLead", { n: all.length, first: C.fmtRow(all[all.length - 1]), last: C.fmtRow(all[0]) }) : "";
  const body = '<main class="wrap" id="main">\n<p class="kicker">' + esc(t("hero.kicker")) + '</p>\n<h1>' + esc(pw(lang, "arH1")) + '</h1>\n<p class="lead">' + esc(lead) + '</p>\n' +
    '<nav aria-label="' + esc(pw(lang, "arYears")) + '"><ul class="years">' + years.map(y => '<li><a href="#y' + y + '">' + y + '</a></li>').join("") + '</ul></nav>\n' +
    years.map(y => '<section aria-labelledby="y' + y + '">\n<h2 id="y' + y + '">' + y + ' <small>' + esc(count(by[y].length)) + '</small></h2>\n<ul class="list">\n' + by[y].map(item).join("\n") + '\n</ul>\n</section>\n').join("") +
    '</main>\n';
  return html(pageTop(env, t, lang, "/archive/", title, pageMeta(canon, title, desc, "website", site + "/og.png", ld), LIST_CSS) + body + pageFoot(t, lang), 200, { "Cache-Control": "public, max-age=300" });
}

// The water report: /water-interruptions/. Every water and hot water entry that came from a building notice,
// unplanned ones apart from scheduled ones, then what residents reported themselves (tickets, reports and the entries
// summarized from their chat), labelled as such. It is drawn from the record on each request, so its counts are
// always the homepage's counts: the homepage's "unplanned water and plumbing incidents" is U below.
async function waterPage(env, ctx, url) {
  const lang = url.searchParams.get("lang") === "es" ? "es" : "en";
  const R = await siteRecord(env, lang, ctx), C = R.C, t = C.t, site = env.SITE_ORIGIN, lq = lang === "es" ? "?lang=es" : "", TODAY = R.TODAY, DAY = 86400000;
  const W = (k, v) => pw(lang, k, v);
  const newest = (a, b) => (b.ts - a.ts) || (b.i - a.i);
  const inc = R.rows.filter(r => r.c === "water");
  const U = inc.filter(r => r.t === "U").sort(newest), S = inc.filter(r => r.t === "S").sort(newest), N = inc.filter(r => r.t !== "U" && r.t !== "S").sort(newest);
  const UB = U.filter(r => r.src !== "discord"), UC = U.filter(r => r.src === "discord");   // from a building notice; from the residents' chat
  const res = UC.concat(R.rows.filter(r => r.c === "you" && inWaterReport(r)), R.reps.filter(inWaterReport)).sort(newest);
  const heat = R.rows.filter(r => r.c !== "water" && r.c !== "you" && r.g === "hotwater").length;
  // Days with water interrupted, from the building's notices only (an entry dated to a month has no days to count)
  const any = {}, unp = {}, up = {}, low = {};
  UB.concat(S).forEach(r => { if (r.m) return; for (let ts = r.ts; ts <= Math.min(r.te, TODAY); ts += DAY) { const k = C.iso(ts); any[k] = 1; if (r.t === "U") unp[k] = 1; if (C.reachesUpper(r.w)) up[k] = 1; if (C.reachesLower(r.w)) low[k] = 1; } });
  // ...and the count the homepage calendar shows (every source, the rule in index.html's calendar), so the two pages can be squared
  const cu = {}, cuu = {}, ca = {};
  R.rows.concat(R.reps).forEach(r => { if (r.t === "N" || r.m || !(r.c === "water" || r.g === "hotwater")) return; for (let ts = r.ts; ts <= r.te; ts += DAY) { const k = C.iso(ts); ca[k] = 1; if (C.reachesUpper(r.w)) { cu[k] = 1; if (r.t === "U" || r.t === "R") cuu[k] = 1; } } });
  const span = U.concat(S).sort((a, b) => a.ts - b.ts), open = U.concat(S).filter(r => r.open).length;
  const years = {};
  const tally = (list, k) => list.forEach(r => { const y = r.d.slice(0, 4); if (!years[y]) years[y] = { u: 0, s: 0, r: 0 }; years[y][k]++; });
  tally(UB, "u"); tally(S, "s"); tally(res, "r");
  const srcOf = r => r.kind === "report" ? W("srcReport") : r.c === "you" ? W("srcTicket") : r.src === "discord" ? W("srcChat") : r.src === "admin" ? W("srcEditor") : W("srcNotice");
  const item = r => {
    const bits = [timeTag(C, r.d, r.m) + (!r.open && r.e && r.e > r.d ? " " + esc(r.est ? t("toDate", { date: t("aboutDate", { date: C.fmt(r.e) }) }) : t("toDate", { date: C.fmt(r.e) })) : "")];
    if (r.w) bits.push(esc(C.placeName(r.w) + (r.stack ? ", " + t("lineOf", { x: r.stack }) : "")));
    if (r.dur) bits.push(esc(C.durT(r.dur)));
    return '<li><p class="when">' + bits.join(" · ") + (r.open ? ' <span class="st">' + esc(t("stillGoing")) + '</span>' : '') + '</p><h3><a href="/entry/' + encodeURIComponent(r.id) + lq + '">' + esc(r.s) + '</a></h3>' +
      (r.x ? '<p class="x">' + esc(r.x) + '</p>' : '') + '<p class="src">' + esc(W("wSrc", { s: srcOf(r) })) + '</p></li>';
  };
  const part = (id, head, note, list) => list.length ? '<section aria-labelledby="' + id + '">\n<h2 id="' + id + '">' + esc(head) + ' <small>' + esc(W(list.length === 1 ? "count1" : "count", { n: list.length })) + '</small></h2>\n' + (note ? '<p class="note">' + esc(note) + '</p>\n' : '') + '<ol class="recs">\n' + list.map(item).join("\n") + '\n</ol>\n</section>\n' : '';
  const canon = site + "/water-interruptions/", title = W("wTitle"), desc = W("wDesc"), changed = lastChange(U.concat(S, N, res));
  const ld = { "@context": "https://schema.org", "@type": "Report", headline: W("wH1"), name: W("wH1"), url: canon, mainEntityOfPage: canon, inLanguage: lang, image: site + "/og.png", isPartOf: ldSite(site), about: LD_PLACE, author: LD_ORG, publisher: LD_ORG };
  if (span.length) ld.temporalCoverage = span[0].d.slice(0, span[0].m ? 7 : 10) + "/" + R.today;
  if (changed) ld.dateModified = changed;
  const sum = '<div class="sum">\n<p class="asof">' + esc(W("wAsOf", { date: "\u0000" })).replace("\u0000", timeTag(C, R.today)) + '</p>\n' +
    (span.length ? '<p>' + esc(W("wSum1", { u: U.length, s: S.length, first: C.fmtRow(span[0]), last: C.fmtRow(span[span.length - 1]) })) + (open ? " " + esc(W(open === 1 ? "wSumOpen1" : "wSumOpen", { n: open })) : "") + '</p>\n' +
      (UC.length ? '<p>' + esc(W(UC.length === 1 ? "wSumSrc1" : "wSumSrc", { ub: UB.length, uc: UC.length })) + '</p>\n' : '') +
      '<p>' + esc(W("wSum2", { a: Object.keys(any).length, un: Object.keys(unp).length, n: Object.keys(up).length, lo: Object.keys(low).length })) + '</p>\n' +
      '<p>' + esc(W("wSumCal", { n: Object.keys(cu).length, u: Object.keys(cuu).length, a: Object.keys(ca).length })) + '</p>\n' : '') +
    (res.length ? '<p>' + esc(W("wSum3", { r: res.length })) + '</p>\n' : '') +
    (heat ? '<p>' + esc(W("wHvac", { n: heat })) + '</p>\n' : '') + '</div>\n';
  const ys = Object.keys(years).sort().reverse();
  const table = ys.length ? '<section aria-labelledby="by-year">\n<h2 id="by-year">' + esc(W("wYearH")) + '</h2>\n<table class="yr"><thead><tr><th scope="col">' + esc(W("thYear")) + '</th><th scope="col">' + esc(W("thU")) + '</th><th scope="col">' + esc(W("thS")) + '</th><th scope="col">' + esc(W("thR")) + '</th></tr></thead>\n<tbody>' +
    ys.map(y => '<tr><th scope="row">' + y + '</th><td>' + years[y].u + '</td><td>' + years[y].s + '</td><td>' + years[y].r + '</td></tr>').join("") +
    '</tbody>\n<tfoot><tr><th scope="row">' + esc(W("total")) + '</th><td>' + UB.length + '</td><td>' + S.length + '</td><td>' + res.length + '</td></tr></tfoot></table>\n</section>\n' : '';
  const how = '<section aria-labelledby="how">\n<h2 id="how">' + esc(W("wHowH")) + '</h2>\n<ul class="how">' + [t("meth.count.l1"), t("meth.count.l2"), t("meth.count.l3"), t("meth.count.l4"), W("wHowEst"), t("meth.keep.p3"), t("meth.keep.p4"), t("meth.keep.p1")].map(x => '<li>' + esc(x) + '</li>').join("") + '</ul>\n</section>\n';
  const cite = '<section aria-labelledby="cite">\n<h2 id="cite">' + esc(W("wCiteH")) + '</h2>\n<p class="cite">' + esc(W("wCite", { url: canon, date: C.fmt(R.today) })) + '</p>\n<p class="note">' + esc(W("wCiteNote")) + '</p>\n' +
    '<p class="actions"><a class="btn" href="/?' + (lang === "es" ? "lang=es&amp;" : "") + 'cats=water#log-h">' + esc(W("wAll")) + '</a><a class="btn secondary" href="/archive/' + lq + '">' + esc(t("scope.archive")) + '</a></p>\n</section>\n';
  const body = '<main class="wrap" id="main">\n<p class="kicker">' + esc(W("wKicker")) + '</p>\n<h1>' + esc(W("wH1")) + '</h1>\n<p class="lead">' + esc(W("wLead")) + '</p>\n' + sum + table +
    part("unplanned", W("wUH"), W("wUNote"), UB) + part("scheduled", W("wSH"), W("wSNote"), S) + part("announcements", W("wNH"), "", N) + part("residents", W("wRH"), W("wRNote"), res) + how + cite + '</main>\n';
  return html(pageTop(env, t, lang, "/water-interruptions/", title, pageMeta(canon, title, desc, "article", site + "/og.png", ld), LIST_CSS) + body + pageFoot(t, lang), 200, { "Cache-Control": "public, max-age=300" });
}
// Every page the Worker serves, for search engines. A page's date is given only when it is on record (lastChange).
async function siteMap(env, ctx) {
  const R = await siteRecord(env, "en", ctx), site = env.SITE_ORIGIN;
  const mod = d => (validDate(d) && d <= R.today ? '<lastmod>' + d + '</lastmod>' : '');
  const all = R.rows.concat(R.reps).sort((a, b) => b.ts - a.ts);
  const changed = lastChange(all), water = lastChange(all.filter(inWaterReport));
  const alt = '<xhtml:link rel="alternate" hreflang="en" href="' + xmlEsc(site) + '/"/><xhtml:link rel="alternate" hreflang="es" href="' + xmlEsc(site) + '/?lang=es"/>';
  const body = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n' +
    '<url><loc>' + xmlEsc(site) + '/</loc>' + mod(changed) + '<changefreq>daily</changefreq><priority>1.0</priority>' + alt + '</url>\n' +
    '<url><loc>' + xmlEsc(site) + '/?lang=es</loc>' + mod(changed) + '<changefreq>daily</changefreq><priority>0.8</priority>' + alt + '</url>\n' +
    '<url><loc>' + xmlEsc(site) + '/water-interruptions/</loc>' + mod(water) + '<priority>0.8</priority></url>\n' +
    '<url><loc>' + xmlEsc(site) + '/archive/</loc>' + mod(changed) + '<priority>0.6</priority></url>\n' +
    all.map(r => '<url><loc>' + xmlEsc(site + "/entry/" + encodeURIComponent(r.id)) + '</loc>' + mod(r.md || r.pd) + '</url>').join("\n") + '\n</urlset>\n';
  return new Response(body, { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=900" } });
}

// Minimal MIME reader: headers, date, subject, and a text body (text/plain preferred, else HTML stripped)
function parseMime(raw) {
  const sep = raw.indexOf("\r\n\r\n") >= 0 ? "\r\n\r\n" : "\n\n";
  const hEnd = raw.indexOf(sep);
  const headRaw = hEnd >= 0 ? raw.slice(0, hEnd) : raw;
  const bodyRaw = hEnd >= 0 ? raw.slice(hEnd + sep.length) : "";
  const headers = parseHeaders(headRaw);
  const out = { headers: headers, subject: decodeWords(headers["subject"] || ""), from: headers["from"] || "", date: headers["date"] ? new Date(headers["date"]) : null, text: "" };
  if (out.date && isNaN(out.date.getTime())) out.date = null;
  const parts = collectParts(headers, bodyRaw);
  const plain = parts.find(p => /^text\/plain/i.test(p.ct));
  const htmlPart = parts.find(p => /^text\/html/i.test(p.ct));
  if (plain && plain.body.replace(/\s+/g, "").length > 40) out.text = plain.body;
  else if (htmlPart) out.text = stripHtml(htmlPart.body);
  else if (plain) out.text = plain.body;
  out.text = out.text.replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return out;
}
function parseHeaders(h) {
  const o = {};
  h.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/).forEach(l => { const i = l.indexOf(":"); if (i > 0) o[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); });
  return o;
}
function collectParts(headers, body) {
  const ct = headers["content-type"] || "text/plain";
  const bm = /boundary="?([^";]+)"?/i.exec(ct);
  if (bm) {
    const parts = [];
    const chunks = body.split("--" + bm[1]);
    for (let i = 1; i < chunks.length; i++) {
      let ch = chunks[i];
      if (ch.startsWith("--")) break;
      ch = ch.replace(/^\r?\n/, "");
      const sep = ch.indexOf("\r\n\r\n") >= 0 ? "\r\n\r\n" : "\n\n";
      const k = ch.indexOf(sep);
      const ph = parseHeaders(k >= 0 ? ch.slice(0, k) : "");
      const pb = k >= 0 ? ch.slice(k + sep.length) : ch;
      parts.push.apply(parts, collectParts(ph, pb));
    }
    return parts;
  }
  return [{ ct: ct, body: decodeBody(body, headers["content-transfer-encoding"] || "", charsetOf(ct)) }];
}
function charsetOf(ct) { const m = /charset\s*=\s*"?([^";\s]+)/i.exec(ct || ""); return m ? m[1].toLowerCase() : ""; }
// Bytes to text in the character set the email names. Building notices come through mail systems that still send
// Windows-1252 ("–" as one byte), which read as UTF-8 turns every dash and curly quote into "�". Text that is not
// valid UTF-8 is read as Windows-1252 whatever the email says, because that is what it then almost always is.
const CP1252 = "\u20AC\u0081\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u008D\u017D\u008F\u0090\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u009D\u017E\u0178";
function latin1(bytes) { let s = ""; for (let i = 0; i < bytes.length; i++) { const b = bytes[i]; s += b >= 0x80 && b <= 0x9F ? CP1252[b - 0x80] : String.fromCharCode(b); } return s; }
function bytesToText(bytes, cs) {
  cs = String(cs || "").toLowerCase();
  const western = !cs || /^(utf-?8|windows-1252|cp-?1252|iso-?8859-1|iso-?8859-15|latin-?1|us-ascii|ascii)$/.test(cs);
  if (!western) { try { return new TextDecoder(cs).decode(bytes); } catch (e) { /* a character set this runtime does not know: read it as below */ } }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch (e) { return latin1(bytes); }
}
function decodeBody(b, enc, cs) {
  enc = enc.toLowerCase();
  if (enc.indexOf("quoted-printable") >= 0) return qp(b, cs);
  if (enc.indexOf("base64") >= 0) { try { return bytesToText(Uint8Array.from(atob(b.replace(/\s+/g, "")), c => c.charCodeAt(0)), cs); } catch (e) { return b; } }
  return b;
}
function qp(s, cs) {
  s = s.replace(/=\r?\n/g, "");
  if (s.indexOf("=") < 0) return s;   // nothing encoded
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 61 && /^[0-9A-Fa-f]{2}$/.test(s.substr(i + 1, 2))) { bytes.push(parseInt(s.substr(i + 1, 2), 16)); i += 2; }
    else if (c < 128) bytes.push(c);
    else { const cp = s.codePointAt(i); if (cp > 0xFFFF) i++; for (const b of new TextEncoder().encode(String.fromCodePoint(cp))) bytes.push(b); }   // a character sent unencoded stays itself
  }
  try { return bytesToText(new Uint8Array(bytes), cs); } catch (e) { return s; }
}
function decodeWords(s) {
  // Two encoded words in a row are one piece of text: the space between them is not part of it
  return String(s || "").replace(/(\?=)\s+(?==\?[^?]+\?[bBqQ]\?)/g, "$1").replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (m, cs, enc, txt) => {
    try {
      if (enc.toUpperCase() === "B") return bytesToText(Uint8Array.from(atob(txt), c => c.charCodeAt(0)), cs);
      return qp(txt.replace(/_/g, " "), cs);
    } catch (e) { return txt; }
  });
}
// The named characters building emails actually use; anything else named becomes a space, as before
const ENTITIES = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: "\"", apos: "’", rsquo: "’", lsquo: "‘", ldquo: "\"", rdquo: "\"", ndash: "–", mdash: "—", minus: "-", hellip: "…", bull: "•", middot: "·", deg: "°",
  frac12: "½", frac14: "¼", frac34: "¾", copy: "©", reg: "®", trade: "™", times: "×", eacute: "é", aacute: "á", iacute: "í", oacute: "ó", uacute: "ú", ntilde: "ñ", uuml: "ü", iexcl: "¡", iquest: "¿",
  ensp: " ", emsp: " ", thinsp: " ", zwnj: "", zwj: "", shy: "" };
function decodeEntities(s) {
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|[A-Za-z][A-Za-z0-9]{1,12});/g, (m, k) => {
    if (k[0] === "#") {
      const n = /^#x/i.test(k) ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      if (n === 39 || n === 8217) return "’";
      if (n === 160 || n === 8194 || n === 8195 || n === 8201) return " ";
      if (n === 173 || (n >= 8203 && n <= 8205) || n === 65279) return "";
      if (!(n >= 32) || n === 127 || n > 0x10FFFF || (n >= 0xD800 && n <= 0xDFFF)) return " ";
      return String.fromCodePoint(n);
    }
    const v = ENTITIES[k] !== undefined ? ENTITIES[k] : ENTITIES[k.toLowerCase()];
    return v !== undefined ? v : " ";
  });
}
function stripHtml(h) {
  return decodeEntities(h.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    // A tag inside a sentence (bold, a link, a styled span) is not a gap between words: "<b>17th floor</b>." stays "17th floor."
    .replace(/<\/?(span|strong|b|i|em|u|a|font|sup|sub|small|mark|s|abbr)\b[^>]*>/gi, "").replace(/<[^>]+>/g, " "))
    .replace(/[ \t\u00A0]+/g, " ").replace(/(\w) ([,.;:!?])(?=\s|$)/g, "$1$2").replace(/\n\s*\n/g, "\n\n").trim();
}

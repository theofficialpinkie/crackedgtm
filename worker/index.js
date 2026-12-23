// Cracked GTM Onboarding Engine backend.
// Serves the static landing page untouched; only /onboarding* and /api/* run through this Worker.
//
// Secrets (set with `npx wrangler secret put NAME` or in the Cloudflare dashboard):
//   ONBOARDING_PASSWORD  shared password for you and Khaled (required)
//   ANTHROPIC_API_KEY    builds the ICP, scores leads, runs backtests
//   PROSPEO_API_KEY      live list building
// Optional var: CLAUDE_MODEL (defaults below)

import { DurableObject } from "cloudflare:workers";
import { handleFortune } from "./fortune/handler.js";
import { handleAwards } from "./awards/handler.js";

const DEFAULT_MODEL = "claude-sonnet-5-5";           // judgment steps: patterns, ICP, translation, source planning
const DEFAULT_FAST_MODEL = "claude-haiku-4-5-20251001"; // volume steps: scoring, reading source pages
// $ per million tokens: [input, output, cache write, cache read]
const PRICES = { "claude-opus-5-5": [4, 20, 5, 0.2], "claude-sonnet-5-5": [2, 10, 2.5, 0.2], "claude-haiku-4-5": [1, 5, 1.25, 0.1], "claude-haiku-4-5-20251001": [1, 5, 1.25, 0.1], "claude-fable-5-1": [10, 50, 12.5, 0.25] };
function costOf(model, u = {}) {
  const p = PRICES[model] || PRICES[DEFAULT_MODEL];
  const tok = ((u.input_tokens || 0) * p[0] + (u.output_tokens || 0) * p[1] + (u.cache_creation_input_tokens || 0) * p[2] + (u.cache_read_input_tokens || 0) * p[3]) / 1e6;
  return tok + (u.server_tool_use?.web_search_requests || 0) * 0.01;
}
const modelFor = (env, tier) => tier === "fast" ? (env.CLAUDE_FAST_MODEL || DEFAULT_FAST_MODEL) : (env.CLAUDE_MODEL || DEFAULT_MODEL);
const COOKIE = "cgtm_session";
const SESSION_DAYS = 90;

/* ---------------- storage: one Durable Object with SQLite ---------------- */
export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS docs (
      kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (kind, id))`);
  }
  list(kind) {
    return this.sql.exec("SELECT id, data, updated_at FROM docs WHERE kind = ? ORDER BY updated_at DESC", kind)
      .toArray().map(r => ({ id: r.id, ...JSON.parse(r.data), updatedAt: r.updated_at }));
  }
  get(kind, id) {
    const r = this.sql.exec("SELECT data, updated_at FROM docs WHERE kind = ? AND id = ?", kind, id).toArray()[0];
    return r ? { id, ...JSON.parse(r.data), updatedAt: r.updated_at } : null;
  }
  put(kind, id, data) {
    const at = new Date().toISOString();
    const { id: _i, updatedAt: _u, ...rest } = data || {};
    this.sql.exec("INSERT INTO docs (kind, id, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
      kind, id, JSON.stringify(rest), at);
    return { id, ...rest, updatedAt: at };
  }
  del(kind, id) { this.sql.exec("DELETE FROM docs WHERE kind = ? AND id = ?", kind, id); return true; }
  // one row per record, so two people writing at once never overwrite each other's rows
  putMany(kind, rows) {
    const at = new Date().toISOString();
    for (const r of rows) { const { id, updatedAt: _u, ...rest } = r; this.sql.exec("INSERT INTO docs (kind, id, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at", kind, String(id), JSON.stringify(rest), at); }
    return rows.length;
  }
  delMany(kind, ids) { for (const id of ids) this.sql.exec("DELETE FROM docs WHERE kind = ? AND id = ?", kind, String(id)); return ids.length; }
  delKind(kind) { this.sql.exec("DELETE FROM docs WHERE kind = ?", kind); return true; }
  delKindBefore(kind, before) { this.sql.exec("DELETE FROM docs WHERE kind = ? AND updated_at < ?", kind, before); return true; }
}
const store = env => env.STORE.get(env.STORE.idFromName("main"));

/* ---------------- helpers ---------------- */
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const fail = (status, error, extra = {}) => json({ error, ...extra }, status);
const enc = new TextEncoder();
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
async function makeSession(env) {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  return exp + "." + await hmac(env.ONBOARDING_PASSWORD, "session:" + exp);
}
async function validSession(req, env) {
  if (!env.ONBOARDING_PASSWORD) return false;
  const c = (req.headers.get("cookie") || "").split(/;\s*/).find(x => x.startsWith(COOKIE + "="));
  if (!c) return false;
  const [exp, sig] = c.slice(COOKIE.length + 1).split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return timingSafeEqual(sig, await hmac(env.ONBOARDING_PASSWORD, "session:" + exp));
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const arr2 = v => Array.isArray(v) ? v : [];
// app.acme.com -> acme.com, shop.acme.co.uk -> acme.co.uk; returns "" for anything that isn't a hostname
function rootDomain(s) {
  s = String(s || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[\/?#:\s]/)[0];
  if (!/^([a-z0-9-]+\.)+[a-z]{2,24}$/.test(s)) return "";
  const parts = s.split(".");
  const sld = parts[parts.length - 2];
  const keep = parts[parts.length - 1].length === 2 && ["co", "com", "org", "net", "ac", "gov", "edu"].includes(sld) ? 3 : 2;
  return parts.slice(-keep).join(".");
}
const safeId = s => /^[a-z0-9][a-z0-9-]{0,80}$/.test(String(s || ""));

// Close a JSON value that was cut off mid-way: drop the unfinished tail back to the last complete
// item, then add the missing closing brackets. Returns null if nothing usable is left.
function repairTruncatedJSON(text) {
  let s = String(text || "");
  const start = s.search(/[\[{]/); if (start < 0) return null;
  s = s.slice(start);
  for (let cut = s.length; cut > 1; ) {
    const head = s.slice(0, cut);
    const stack = []; let inStr = false, esc = false;
    for (const ch of head) {
      if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true; else if (ch === "{" || ch === "[") stack.push(ch); else if (ch === "}" || ch === "]") stack.pop();
    }
    if (!inStr) {
      const body = head.replace(/[,:\s]+$/, "");
      const closed = body + stack.reverse().map(ch => ch === "{" ? "}" : "]").join("");
      try { return JSON.parse(closed); } catch {}
    }
    const prev = Math.max(head.lastIndexOf("},", cut - 2), head.lastIndexOf("],", cut - 2), head.lastIndexOf('",', cut - 2));
    if (prev <= 0) return null;
    cut = prev + 1;
  }
  return null;
}
function extractJSON(text) {
  const t = String(text || "").trim();
  try { return JSON.parse(t); } catch {}
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) { try { return JSON.parse(fence[1]); } catch {} }
  const s = Math.min(...["{", "["].map(ch => { const i = t.indexOf(ch); return i < 0 ? Infinity : i; }));
  const e = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
  if (s !== Infinity && e > s) { try { return JSON.parse(t.slice(s, e + 1)); } catch {} }
  return null;
}

/* ---------------- Claude ---------------- */
// prefix: the part of the prompt that repeats across calls (criteria, patterns). It's marked for
// prompt caching, so repeat calls within 5 minutes pay 10% for it instead of full price.
async function askClaude(env, prompt, { maxTokens = 8000, system, tier = "smart", prefix = "" } = {}) {
  if (!env.ANTHROPIC_API_KEY) throw { status: 503, error: "ANTHROPIC_API_KEY is not set on the Worker. Add it in Cloudflare > Workers > Settings > Variables and secrets." };
  const model = modelFor(env, tier);
  const content = prefix ? [{ type: "text", text: prefix, cache_control: { type: "ephemeral" } }, { type: "text", text: prompt }] : prompt;
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model, max_tokens: maxTokens,
      system: system || "You are a precise GTM research analyst. When asked for JSON, reply with one valid JSON value and nothing else.",
      messages: [{ role: "user", content }],
    }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw { status: 502, error: "Claude API error: " + (body?.error?.message || r.status) };
  const text = (body.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  return { text, stop: body.stop_reason, usage: body.usage, model, cost: costOf(model, body.usage) };
}

/* ---------------- website pull ---------------- */
function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ").replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<(br|\/p|\/div|\/h[1-6]|\/li|\/section|\/header|\/footer|\/tr)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&rsquo;/g, "'").replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}
const BROWSER_HEADERS = {
  "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
};
// Reads one page. Order: our own site from static assets (a Worker can't fetch its own
// domain), then a normal fetch, then a reader service that renders JavaScript and gets
// past most bot walls. Returns {text, links, via} or null.
async function readPage(url, env, selfHost) {
  const u = new URL(url);
  const bare = h => h.replace(/^www\./, "");
  if (selfHost && bare(u.hostname) === bare(selfHost) && env.ASSETS) {
    let r = await env.ASSETS.fetch(new Request(u.href));
    for (let k = 0; k < 3 && r.status >= 300 && r.status < 400 && r.headers.get("location"); k++) r = await env.ASSETS.fetch(new Request(new URL(r.headers.get("location"), u).href));
    if (r.ok) { const html = await r.text(); return { text: htmlToText(html), links: htmlLinks(html, u), via: "site" }; }
  }
  try {
    const r = await fetch(u.href, { headers: BROWSER_HEADERS, redirect: "follow", cf: { cacheTtl: 300 } });
    if (r.ok && (r.headers.get("content-type") || "").includes("html")) {
      const html = await r.text(); const text = htmlToText(html);
      if (text.length > 400) return { text, links: htmlLinks(html, new URL(r.url || u.href)), via: "direct" };
    }
  } catch {}
  try {
    const r = await fetch("https://r.jina.ai/" + u.href, { headers: { accept: "text/plain", "x-return-format": "markdown" } });
    if (r.ok) {
      const md = await r.text();
      if (md.trim().length > 200) {
        const links = [...md.matchAll(/\((https?:\/\/[^)\s]+)\)/g)].map(m => m[1]);
        return { text: md.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\]\((https?:[^)]+)\)/g, "]").replace(/\n{3,}/g, "\n\n").trim(), links, via: "reader" };
      }
    }
  } catch {}
  return null;
}
function htmlLinks(html, base) {
  return [...String(html).matchAll(/href="([^"#]+)"/gi)].map(m => { try { return new URL(m[1], base).href; } catch { return null; } }).filter(Boolean);
}
async function pullSite(rawUrl, env, selfHost) {
  let base;
  try { base = new URL(/^https?:\/\//.test(rawUrl) ? rawUrl : "https://" + rawUrl); } catch { throw { status: 400, error: "That website address doesn't look valid." }; }
  if (!/^https?:$/.test(base.protocol) || /^(localhost|127\.|10\.|192\.168\.|169\.254\.)/.test(base.hostname)) throw { status: 400, error: "Only public websites can be pulled." };
  const home = await readPage(base.href, env, selfHost);
  if (!home) throw { status: 422, error: "Couldn't read " + base.hostname + " directly or through the page reader. Paste the copy instead." };
  // Follow a few internal pages: high-signal ones first, then other top-level pages
  const want = /\/(pricing|about|customers?|case|stor|product|solutions?|features|why|platform|use-cases?)/i;
  const skip = /\.(png|jpe?g|svg|gif|webp|ico|css|js|pdf|xml|json)$|\/(blog|careers|jobs|legal|privacy|terms|login|signin|signup)/i;
  const bare = h => h.replace(/^www\./, "");
  const internal = [...new Set(home.links)].filter(l => { try { const x = new URL(l); return bare(x.hostname) === bare(base.hostname) && x.pathname.length > 1 && !skip.test(x.pathname); } catch { return false; } });
  const extra = [...internal.filter(l => want.test(new URL(l).pathname)), ...internal.filter(l => !want.test(new URL(l).pathname) && new URL(l).pathname.split("/").filter(Boolean).length === 1)].slice(0, 4);
  const pages = [{ url: base.href, text: home.text, via: home.via }];
  for (const u of extra) { const p = await readPage(u, env, selfHost).catch(() => null); if (p) pages.push({ url: u, text: p.text, via: p.via }); }
  const text = pages.map(p => `## ${p.url}\n${p.text.slice(0, 7000)}`).join("\n\n");
  return { pages: pages.map(p => p.url), via: [...new Set(pages.map(p => p.via))], text };
}

/* ---------------- Stripe pull (client's restricted read-only key) ---------------- */
async function pullStripe(key) {
  if (!/^(rk|sk)_(live|test)_/.test(key || "")) throw { status: 400, error: "Use a Stripe restricted key with read access to Customers (starts with rk_live_)." };
  const rows = []; let after = null;
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ limit: "100" }); if (after) q.set("starting_after", after);
    const r = await fetch("https://api.stripe.com/v1/customers?" + q, { headers: { authorization: "Bearer " + key } });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: 502, error: "Stripe said: " + (body?.error?.message || r.status) };
    for (const c of body.data || []) rows.push([c.name || "", c.email || "", (c.description || "").replace(/[\n,]/g, " "), c.created ? new Date(c.created * 1000).toISOString().slice(0, 10) : ""]);
    if (!body.has_more || !body.data?.length) break;
    after = body.data[body.data.length - 1].id;
  }
  const csv = ["Name,Email,Description,Created", ...rows.map(r => r.map(v => /[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v).join(","))].join("\n");
  return { count: rows.length, csv };
}

/* ---------------- Prospeo ---------------- */
async function prospeoSearch(env, body) {
  if (!env.PROSPEO_API_KEY) throw { status: 503, error: "PROSPEO_API_KEY is not set on the Worker." };
  const r = await fetch("https://api.prospeo.io/search-person", {
    method: "POST",
    headers: { "X-KEY": env.PROSPEO_API_KEY, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (data.error_code === "NO_RESULTS") return { results: [], pagination: { total_count: 0 } };
  if (!r.ok || data.error) throw { status: 502, error: "Prospeo said: " + ([data.error_code, data.filter_error, data.message].filter(Boolean).join(" · ") || r.status), detail: data };
  return data;
}

/* ---------------- router ---------------- */
/* ---------------- /superemployee password gate + Slack view alerts ---------------- */
// Separate from the onboarding login. Visitors enter their email plus the shared password.
// Optional secrets: SUPEREMPLOYEE_PASSWORD (overrides the default below),
//                   SLACK_WEBHOOK_URL (Slack incoming webhook; posts who opened the memo).
const SE_COOKIE = "se_session";
const SE_SEEN = "se_seen";           // throttles "reopened" alerts to one per browser per 30 min
const SE_SEEN_MIN = 30;
const sePassword = env => env.SUPEREMPLOYEE_PASSWORD || "superemployee";
const b64e = s => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64d = s => { try { return decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/")))); } catch { return ""; } };
const cookieOf = (req, name) => { const c = (req.headers.get("cookie") || "").split(/;\s*/).find(x => x.startsWith(name + "=")); return c ? c.slice(name.length + 1) : ""; };
const validEmail = e => /^[^\s@<>]{1,64}@[^\s@<>]{1,190}\.[a-z]{2,24}$/i.test(e);

async function seSessionValue(env, email) {
  const exp = Date.now() + SESSION_DAYS * 864e5, em = b64e(email);
  return exp + "." + em + "." + await hmac(sePassword(env), "se:" + exp + ":" + em);
}
// Returns the visitor's email when the session cookie is valid, otherwise null.
async function seSession(req, env) {
  const [exp, em, sig] = cookieOf(req, SE_COOKIE).split(".");
  if (!exp || !em || !sig || Number(exp) < Date.now()) return null;
  if (!timingSafeEqual(sig, await hmac(sePassword(env), "se:" + exp + ":" + em))) return null;
  return b64d(em) || null;
}
async function seNotify(env, req, email, kind) {
  if (!env.SLACK_WEBHOOK_URL) return;
  const cf = req.cf || {};
  const where = [cf.city, cf.region, cf.country].filter(Boolean).join(", ") || "unknown location";
  const when = new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles", dateStyle: "medium", timeStyle: "short" });
  const label = kind === "new" ? "signed in and opened the memo" : "reopened the memo";
  const safe = String(email).replace(/[<>&]/g, "");
  const text = `:eyes: *${safe}* ${label}\n${where} · ${when} PT`;
  try {
    await fetch(env.SLACK_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
  } catch {}
}
const esc = s => String(s || "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const SE_LOGIN_HTML = (error = "", email = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Superemployee</title><meta name="robots" content="noindex"><link rel="icon" href="/favicon.svg">
<link href="https://fonts.googleapis.com/css2?family=Sora:wght@300;400;600&display=swap" rel="stylesheet">
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#FBFAF7;color:#16171A;font-family:Sora,system-ui,sans-serif;font-weight:300;padding:16px}
form{width:100%;max-width:360px;display:flex;flex-direction:column;gap:12px}
.n{font-weight:600;font-size:15px;letter-spacing:3px;margin:0}.m{margin:4px 0 18px;font-size:14px;color:#6A6D72}
label{font-size:13px;color:#4E5258;margin-top:4px}
input{font:inherit;font-size:16px;padding:12px 14px;border-radius:8px;border:1px solid #D4D1C9;background:#fff;color:#16171A}
input:focus{outline:none;border-color:#16171A}
button{margin-top:8px;font:inherit;font-weight:600;font-size:15px;padding:13px;border:0;border-radius:8px;background:#16171A;color:#FBFAF7;cursor:pointer}
.e{margin:0;font-size:14px;color:#B3261E;min-height:1.2em}</style></head>
<body><form method="post" action="/superemployee/"><p class="n">SUPEREMPLOYEE</p><p class="m">Investor memo · Confidential</p>
<label for="em">Your email</label><input id="em" name="email" type="email" autocomplete="email" required value="${esc(email)}" ${email ? "" : "autofocus"}>
<label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" required ${email ? "autofocus" : ""}>
<button>Open memo</button><p class="e">${esc(error)}</p></form></body></html>`;
const seLogin = (error, status, email = "") => new Response(SE_LOGIN_HTML(error, email), { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });

/* ---------------- Password-gated client pages (e.g. /kalpalabs) ---------------- */
// Each entry gates one static page. Only a SHA-256 hash of the password lives here, since the repo is public.
// To gate another client page: add an entry here and add "/<slug>", "/<slug>/" and "/<slug>.html" to run_worker_first in wrangler.jsonc.
const CLIENT_PAGES = {
  kalpalabs: { name: "Kalpa Labs", hash: "d508d4710076587c8912acd3cd3a6e7f8d5fe76a26b96eb9f76883bf703eda04" },
  paysquadproposal: { name: "PaySquad", hash: "a7bdc28a1e41573ddf506d27208982cb474ca0c3e0a59f4484cb49a51ad64b34" },
  visualintuition: { name: "Visual Intuition", hash: "e4579011b9d2c870bbe789869620f4992e37115b33db5bdd00fe4ebae1b6f748" },
  docura: { name: "Docura Health", hash: "83999478f082159c2916ba9623abfbb12ead58038b6fd3385332520cda458c11" },
  docuraplan: { name: "Docura Health", hash: "ef6694f084d896dd2514dd1206278f0b0d794762f805cb2aa25653f99c54493d" },
  autumn: { name: "Autumn", hash: "defae04158b9c17d7b4a5f7bd72bd712dc1d10b0ddc1fbcc07bb76bb1d27b75f" },
  kalpaplan: { name: "Kalpa", hash: "21cb60927bd7996874c84cfc3c27eaecf7c24603de1b60f77d21e1d09106a2e3" },
  tether: { name: "Tether", hash: "3dc7089d175e3fa1640f29917f3ae503c7f6919a9a0f80aac383eb2fcbd40daf" },
  deepmark: { name: "DeepMark", hash: "fd3bc42195823a42b6688aaf7dd3981558b6a85a8422ee7b585f9538ccf4545f" },
  imagineart: { name: "ImagineArt", hash: "c0a286aec82a024b78389cefa5e5c2833fe9e778805a3ea303f448c6aab4f3d7" },
  viero: { name: "Viero", hash: "a5465725aef2861363f30b22dfc00548ea885dbb06363c3598e2df9bb3b2933d" },
  vicaro: { name: "Vicaro", hash: "696f367a8bca6da6e2ad38f1cca8421b37d3601f9eff146802455b0fc2a63e50" },
  fleety: { name: "Fleety", hash: "658f26b7c407a18e863f7a8c1b46a2c65d4ac4961d092b803edcde86d3c6d667" },
  lithex: { name: "Lithex", hash: "a2b4b44669e7a39ba3caa9f861cd52812463bef0935d1e38c9ae6acc0aac768b" },
  sigmatic: { name: "Sigmatic", hash: "336ee32d67d116e176e9cc20ce1567869626676cebcff36982b3685e33d75195" },
  arcessio: { name: "Arcessio", hash: "de16a0935eb4d192b9915a4793e94cae530293e6fe7414c1304b9c63a4a0c6b9" },
  crm: { name: "Pipeline", hash: "9261ceef0b969e70ac20f1510f07a1e0d8db05f20c75161a2ef43b4eba27a7aa" },
};
// Internal CRM (crackedgtm.ai/crm). The page is static; its data lives in the Durable Object, never in this public repo.
// Reads need the /crm password cookie. Writes come from the daily sync job, signed with a token whose SHA-256 is below.
const CRM_TOKEN_HASH = "d4c11950f00e048ca6d152efccbe081eefd704df65b04459f19ec0921fd4045f";
async function crmApi(req, env) {
  if (req.method === "GET") {
    if (!(await cpSession(req, "crm", CLIENT_PAGES.crm))) return fail(401, "Signed out. Reload /crm and enter the password.");
    const cur = (await store(env).get("crm", "current")) || { deals: [], partners: [] };
    const since = cur.updatedAt || "";
    const moves = (await store(env).list("crm-move")).filter(m => m.updatedAt > since);
    const edits = (await store(env).list("crm-edit")).filter(m => m.updatedAt > since);
    return json({ ...cur, moves, edits });
  }
  if (req.method === "PUT" || req.method === "POST") {
    const tok = req.headers.get("x-crm-token") || "";
    if (!tok || !timingSafeEqual(await sha256hex(tok), CRM_TOKEN_HASH)) return fail(401, "Bad token");
    const text = await req.text();
    if (text.length > 2_000_000) return fail(413, "Too large");
    let data; try { data = JSON.parse(text); } catch { return fail(400, "Invalid JSON"); }
    const saved = await store(env).put("crm", "current", data);
    return json({ ok: true, updatedAt: saved.updatedAt, deals: (data.deals || []).length, partners: (data.partners || []).length });
  }
  return fail(405, "Method not allowed");
}
const CRM_STAGES = {
  deal: ["Contacted", "Lead", "Discovery", "Demo", "Proposal out", "Negotiating", "Closed won", "Stale", "Next quarter", "Closed lost", "Disqualified"],
  partner: ["Intro", "Meeting", "Exploring", "Active partner", "Stale", "Next quarter", "Passed"],
};
// A stage change made by dragging a card on /crm. Kept per record (latest wins); the daily sync applies them to the sheet.
async function crmMove(req, env) {
  if (req.method !== "POST") return fail(405, "Method not allowed");
  if (!(await cpSession(req, "crm", CLIENT_PAGES.crm))) return fail(401, "Signed out. Reload /crm and enter the password.");
  const b = await req.json().catch(() => null);
  const kind = b?.kind === "partner" ? "partner" : "deal";
  const id = String(b?.id || "").slice(0, 120), stage = String(b?.stage || "");
  const from = String(b?.from || "").slice(0, 40), company = String(b?.company || "").slice(0, 120);
  if (!/^[a-z0-9-]+$/.test(id) || !CRM_STAGES[kind].includes(stage)) return fail(400, "Bad move");
  const saved = await store(env).put("crm-move", kind + ":" + id, { kind, recordId: id, company, from, stage });
  return json({ ok: true, at: saved.updatedAt });
}
const CRM_TEXT_FIELDS = ["company", "nextStep", "contact", "title", "email", "linkedin", "source", "sourceDetail", "industry", "funding", "region", "lostReason", "meeting", "latestCall", "proposal", "notes", "type", "newsletter"];
const CRM_DATE_FIELDS = ["nextDate", "lastTouch"];
// Field edits (and new records) made on /crm. One patch per record, merged; the daily sync writes them into the sheet.
async function crmEdit(req, env) {
  if (req.method !== "POST") return fail(405, "Method not allowed");
  if (!(await cpSession(req, "crm", CLIENT_PAGES.crm))) return fail(401, "Signed out. Reload /crm and enter the password.");
  const b = await req.json().catch(() => null);
  const kind = b?.kind === "partner" ? "partner" : "deal";
  const id = String(b?.id || "").slice(0, 120);
  if (!/^[a-z0-9-]+$/.test(id)) return fail(400, "Bad id");
  const f = b?.fields && typeof b.fields === "object" ? b.fields : {};
  const clean = {};
  for (const [k, v] of Object.entries(f)) {
    if (CRM_TEXT_FIELDS.includes(k)) clean[k] = String(v ?? "").slice(0, 8000);
    else if (CRM_DATE_FIELDS.includes(k)) { const d = String(v ?? ""); if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return fail(400, "Bad date " + k); clean[k] = d; }
    else if (k === "mrr") { if (v === null || v === "") clean.mrr = null; else { const n = Number(v); if (!isFinite(n) || n < 0 || n > 1e7) return fail(400, "Bad MRR"); clean.mrr = Math.round(n); } }
    else if (k === "stage") { if (!CRM_STAGES[kind].includes(String(v))) return fail(400, "Bad stage"); clean.stage = String(v); }
    else if (k === "owner") { if (!["Priyanka", "Khaled", ""].includes(String(v))) return fail(400, "Bad owner"); clean.owner = String(v); }
  }
  if (!Object.keys(clean).length) return fail(400, "Nothing to save");
  const key = kind + ":" + id;
  const prev = (await store(env).get("crm-edit", key)) || {};
  const by = ["Priyanka", "Khaled"].includes(b?.by) ? b.by : (prev.by || "");
  const saved = await store(env).put("crm-edit", key, {
    kind, recordId: id, isNew: !!(prev.isNew || b?.isNew), company: String(b?.company || prev.company || clean.company || "").slice(0, 120),
    by, fields: { ...(prev.fields || {}), ...clean },
  });
  return json({ ok: true, at: saved.updatedAt });
}
const sha256hex = async s => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, "0")).join("");
const cpCookie = slug => "cp_" + slug;
async function cpSessionValue(slug, page) {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  return exp + "." + await hmac(page.hash, "cp:" + slug + ":" + exp);
}
async function cpSession(req, slug, page) {
  const [exp, sig] = cookieOf(req, cpCookie(slug)).split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return timingSafeEqual(sig, await hmac(page.hash, "cp:" + slug + ":" + exp));
}
const CP_LOGIN_HTML = (slug, page, error = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(page.name)} × Cracked GTM</title><meta name="robots" content="noindex"><link rel="icon" href="/favicon.svg">
<link href="https://fonts.googleapis.com/css2?family=Archivo+Black&family=Archivo:wght@500;700&display=swap" rel="stylesheet">
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#FDFCF7;color:#111;font-family:Archivo,system-ui,sans-serif;padding:16px}
form{width:100%;max-width:380px;border:1.5px solid #111;box-shadow:6px 6px 0 #D7191F;background:#fff;padding:28px;display:flex;flex-direction:column;gap:12px}
h1{margin:0 0 6px;font-family:'Archivo Black',sans-serif;font-size:24px;line-height:1.1;letter-spacing:-.02em}label{font-size:13px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#5C5A55}
input{font:inherit;font-size:16px;padding:12px;border:1.5px solid #111}input:focus{outline:2px solid #FFD60A}
button{font-family:'Archivo Black',sans-serif;font-size:15px;padding:13px;background:#111;color:#FDFCF7;border:0;cursor:pointer}p{margin:0;font-size:14px;color:#D7191F;min-height:1.2em}</style></head>
<body><form method="post" action="/${slug}"><h1>${esc(page.name)} × Cracked GTM</h1><label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" autocapitalize="none" autocorrect="off" spellcheck="false" required autofocus><button>Open</button><p>${esc(error)}</p></form></body></html>`;
const cpLogin = (slug, page, error, status) => new Response(CP_LOGIN_HTML(slug, page, error), { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });
async function clientPage(req, url, slug, page, env) {
  if (req.method === "POST") {
    const form = await req.formData().catch(() => null);
    // Forgive phone auto-capitals and stray spaces (most client passwords are the lowercase slug).
    const raw = String(form?.get("password") || "");
    const pw = raw.trim().toLowerCase();
    if (!raw || !(timingSafeEqual(await sha256hex(raw), page.hash) || timingSafeEqual(await sha256hex(pw), page.hash))) return cpLogin(slug, page, "Wrong password.", 401);
    const h = new Headers({ location: "/" + slug });
    h.append("set-cookie", `${cpCookie(slug)}=${await cpSessionValue(slug, page)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`);
    return new Response(null, { status: 303, headers: h });
  }
  if (!(await cpSession(req, slug, page))) return cpLogin(slug, page, "", 401);
  const res = await env.ASSETS.fetch(new Request(url.origin + "/" + slug));
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "private, no-store"); out.headers.set("x-robots-tag", "noindex");
  return out;
}

const LOGIN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cracked GTM Onboarding</title><meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=Archivo+Black&family=Archivo:wght@500;700&display=swap" rel="stylesheet">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#FDFCF7;color:#111;font-family:Archivo,system-ui,sans-serif;padding:16px}
form{width:100%;max-width:380px;border:3px solid #111;box-shadow:10px 10px 0 #D7191F;background:#fff;padding:28px;display:flex;flex-direction:column;gap:14px}
h1{margin:0;font-family:'Archivo Black',sans-serif;font-size:28px;letter-spacing:-.03em}input{font:inherit;padding:12px;border:2px solid #111}
button{font-family:'Archivo Black',sans-serif;font-size:16px;padding:14px;background:#111;color:#FDFCF7;border:3px solid #111;box-shadow:5px 5px 0 #D7191F;cursor:pointer}p{margin:0;font-size:14px;color:#D7191F;min-height:1.2em}</style></head>
<body><form id="f"><h1>Cracked GTM<br>Onboarding Engine</h1><label for="pw">Team password</label><input id="pw" type="password" autocomplete="current-password" required autofocus><button>Sign in</button><p id="err"></p></form>
<script>f.onsubmit=async e=>{e.preventDefault();const r=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:pw.value})});if(r.ok)location.reload();else{const b=await r.json().catch(()=>({}));err.textContent=b.error||'Wrong password';}};</script></body></html>`;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    // Secure cookies can't be set over http, so password pages would loop back to the login. Always move to https.
    if (url.protocol === "http:") { url.protocol = "https:"; return Response.redirect(url.href, 308); }
    const path = url.pathname;
    try {
      // Fortune phone demo + brief (password-gated inside its own handler): crackedgtm.ai/fortune
      if (path === "/fortune" || path.startsWith("/fortune/")) return await handleFortune(req, env, ctx, url, store(env));

      // Cracked Closers 2026 awards (public): crackedgtm.ai/awards
      if (path === "/awards" || path.startsWith("/awards/")) return await handleAwards(req, env, ctx, url, store(env));

      if (path === "/api/crm/data") return await crmApi(req, env);
      if (path === "/api/crm/move") return await crmMove(req, env);
      if (path === "/api/crm/edit") return await crmEdit(req, env);

      const cpSlug = path.replace(/^\/|\.html$|\/$/g, "");
      if (Object.hasOwn(CLIENT_PAGES, cpSlug)) return await clientPage(req, url, cpSlug, CLIENT_PAGES[cpSlug], env);

      if (path === "/superemployee" || path.startsWith("/superemployee/")) {
        const page = path === "/superemployee/" || path === "/superemployee/index.html";
        if (req.method === "POST") {
          const form = await req.formData().catch(() => null);
          const email = String(form?.get("email") || "").trim().slice(0, 254);
          const pw = String(form?.get("password") || "");
          if (!validEmail(email)) return seLogin("Please enter a valid email.", 400, email);
          if (!pw || !timingSafeEqual(await hmac("cmp", pw), await hmac("cmp", sePassword(env)))) return seLogin("Wrong password.", 401, email);
          ctx.waitUntil(seNotify(env, req, email, "new"));
          const h = new Headers({ location: "/superemployee/" });
          h.append("set-cookie", `${SE_COOKIE}=${await seSessionValue(env, email)}; Path=/superemployee; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`);
          h.append("set-cookie", `${SE_SEEN}=1; Path=/superemployee; HttpOnly; Secure; SameSite=Lax; Max-Age=${SE_SEEN_MIN * 60}`);
          return new Response(null, { status: 303, headers: h });
        }
        const email = await seSession(req, env);
        if (!email) return seLogin("", 401);
        if (path === "/superemployee") return Response.redirect(url.origin + "/superemployee/", 301);
        const res = await env.ASSETS.fetch(req);
        const out = new Response(res.body, res);
        out.headers.set("cache-control", "private, no-store"); out.headers.set("x-robots-tag", "noindex");
        if (page && res.ok && !cookieOf(req, SE_SEEN)) {
          ctx.waitUntil(seNotify(env, req, email, "return"));
          out.headers.append("set-cookie", `${SE_SEEN}=1; Path=/superemployee; HttpOnly; Secure; SameSite=Lax; Max-Age=${SE_SEEN_MIN * 60}`);
        }
        return out;
      }

      if (path === "/api/login" && req.method === "POST") {
        if (!env.ONBOARDING_PASSWORD) return fail(503, "Set the ONBOARDING_PASSWORD secret on the Worker first.");
        const { password } = await req.json().catch(() => ({}));
        if (!password || !timingSafeEqual(await hmac("cmp", password), await hmac("cmp", env.ONBOARDING_PASSWORD))) return fail(401, "Wrong password");
        return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=${await makeSession(env)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}` });
      }
      if (path === "/api/logout") return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });

      // Public, read-only demo of the engine (fictional data, no API calls): crackedgtm.ai/onboarding/demo
      if (path === "/onboarding/demo") return Response.redirect(url.origin + "/onboarding/demo/", 301);
      if (path.startsWith("/onboarding/demo/")) {
        // Signed in: the demo URL opens the real list builder (add ?public to see what visitors see). Signed out: the public Kalpa demo.
        if ((path === "/onboarding/demo/" || path === "/onboarding/demo/index.html") && !url.searchParams.has("public") && await validSession(req, env)) {
          const lb = await env.ASSETS.fetch(new Request(url.origin + "/onboarding/lists/", req));
          const out = new Response(lb.body, lb);
          out.headers.set("cache-control", "no-store"); out.headers.set("x-robots-tag", "noindex");
          return out;
        }
        const res = await env.ASSETS.fetch(req);
        const out = new Response(res.body, res);
        out.headers.set("cache-control", "no-store"); out.headers.set("vary", "Cookie"); out.headers.set("x-robots-tag", "noindex");
        return out;
      }

      const authed = await validSession(req, env);

      if (path === "/onboarding" || path.startsWith("/onboarding/")) {
        if (!authed) return new Response(LOGIN_HTML, { status: 401, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
        if (path === "/onboarding") return Response.redirect(url.origin + "/onboarding/", 301);
        const res = await env.ASSETS.fetch(req);
        const out = new Response(res.body, res);
        out.headers.set("cache-control", "no-store"); out.headers.set("x-robots-tag", "noindex");
        return out;
      }

      if (!path.startsWith("/api/")) return env.ASSETS.fetch(req);
      if (!authed) return fail(401, "Signed out. Reload the page and sign in.");

      const s = store(env);
      // Keys saved from inside the tool win over the dashboard secrets, so a rotated key can be fixed without Cloudflare
      const saved = await s.get("secret", "keys").catch(() => null);
      if (saved?.anthropic || saved?.heyreach) env = { ...env, ...(saved.anthropic ? { ANTHROPIC_API_KEY: saved.anthropic } : {}), ...(saved.heyreach ? { HEYREACH_API_KEY: saved.heyreach } : {}) };
      const m = path.match(/^\/api\/clients\/([^/]+)$/);

      if (path === "/api/status") {
        const out = { claude: !!env.ANTHROPIC_API_KEY, prospeo: !!env.PROSPEO_API_KEY, heyreach: !!env.HEYREACH_API_KEY, model: env.CLAUDE_MODEL || DEFAULT_MODEL };
        if (url.searchParams.has("check") && env.ANTHROPIC_API_KEY) {
          const r = await fetch("https://api.anthropic.com/v1/models?limit=1", { headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" } }).catch(() => null);
          out.claudeOk = !!(r && r.ok); if (r && !r.ok) out.claudeError = r.status === 401 ? "The Claude API key is invalid or was revoked." : "Claude API returned " + r.status;
        }
        return json(out);
      }
      if (path === "/api/keys") {
        const cur = (await s.get("secret", "keys")) || {};
        const mask = k => k ? { set: true, last4: String(k).slice(-4) } : { set: false };
        if (req.method === "GET") return json({ anthropic: mask(cur.anthropic), heyreach: mask(cur.heyreach), anthropicFromDashboard: !cur.anthropic && !!env.ANTHROPIC_API_KEY, heyreachFromDashboard: !cur.heyreach && !!env.HEYREACH_API_KEY });
        if (req.method === "POST") {
          const b = await req.json().catch(() => ({})); const next = { ...cur }; const msg = {};
          if (typeof b.anthropic === "string" && b.anthropic.trim()) {
            const k = b.anthropic.trim();
            const r = await fetch("https://api.anthropic.com/v1/models?limit=1", { headers: { "x-api-key": k, "anthropic-version": "2023-06-01" } }).catch(() => null);
            if (!r || !r.ok) return fail(400, "That Claude key didn't work (" + (r ? r.status : "no response") + "). Copy it again from console.anthropic.com.");
            next.anthropic = k; msg.anthropic = "saved";
          }
          if (typeof b.heyreach === "string" && b.heyreach.trim()) {
            const k = b.heyreach.trim();
            const r = await fetch("https://api.heyreach.io/api/public/auth/CheckApiKey", { headers: { "X-API-KEY": k } }).catch(() => null);
            if (!r || !r.ok) return fail(400, "That HeyReach key didn't work (" + (r ? r.status : "no response") + "). Copy it from HeyReach > Settings > Integrations > API.");
            next.heyreach = k; msg.heyreach = "saved";
          }
          if (b.clear === "anthropic") delete next.anthropic;
          if (b.clear === "heyreach") delete next.heyreach;
          await s.put("secret", "keys", next);
          return json({ ok: true, ...msg, anthropic: mask(next.anthropic), heyreach: mask(next.heyreach) });
        }
      }
      if (path === "/api/heyreach/push" && req.method === "POST") {
        // Create a HeyReach lead list and fill it, 100 leads per call
        if (!env.HEYREACH_API_KEY) return fail(503, "Add your HeyReach API key under Keys first.");
        const { listName, leads = [] } = await req.json();
        const H = (p, body) => fetch("https://api.heyreach.io/api/public" + p, { method: "POST", headers: { "X-API-KEY": env.HEYREACH_API_KEY, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
        const cr = await H("/list/CreateEmptyList", { name: String(listName || "Cracked GTM list").slice(0, 100), type: "USER_LIST" });
        const crText = await cr.text(); let list = {}; try { list = JSON.parse(crText); } catch {}
        const listId = list.id ?? list.listId ?? list.result?.id;
        if (!cr.ok || !listId) return fail(502, "HeyReach didn't create the list: " + (crText.slice(0, 200) || cr.status));
        let added = 0, updated = 0, failed = 0, errors = [];
        const clean = arr2(leads).filter(l => l && /linkedin\.com\/in\//i.test(l.profileUrl || "")).slice(0, 3000);
        for (let i = 0; i < clean.length; i += 100) {
          if (i) await new Promise(r => setTimeout(r, 400));
          const r = await H("/list/AddLeadsToListV2", { listId, leads: clean.slice(i, i + 100) });
          const t = await r.text(); let d = {}; try { d = JSON.parse(t); } catch {}
          if (!r.ok) { errors.push(t.slice(0, 200) || String(r.status)); failed += Math.min(100, clean.length - i); continue; }
          added += Number(d.addedLeadsCount ?? d.added ?? 0); updated += Number(d.updatedLeadsCount ?? d.updated ?? 0); failed += Number(d.failedLeadsCount ?? d.failed ?? 0);
          if (!("addedLeadsCount" in d) && !("added" in d)) added += Math.min(100, clean.length - i);
        }
        return json({ listId, listName, sent: clean.length, skipped: arr2(leads).length - clean.length, added, updated, failed, errors: errors.slice(0, 3) });
      }
      if (path === "/api/clients" && req.method === "GET") return json(await s.list("client"));
      if (m) {
        if (!safeId(m[1])) return fail(400, "Bad client id");
        if (req.method === "GET") { const c = await s.get("client", m[1]); return c ? json(c) : fail(404, "Client not found"); }
        if (req.method === "PUT") {
          const body = await req.text();
          if (body.length > 900_000) return fail(413, "Client record is too large. Trim the pasted inputs.");
          return json(await s.put("client", m[1], JSON.parse(body)));
        }
        if (req.method === "DELETE") { await s.delKind("sent:" + m[1]); await s.delKind("block:" + m[1]); await s.delKind("learn:" + m[1]); await s.delKind("lbpool:" + m[1]); return json({ ok: await s.del("client", m[1]) }); }
      }
      // List builder: every company for a client stored as its own row, so lists of thousands save in small pieces
      const lp = path.match(/^\/api\/lbpool\/([^/]+)$/);
      if (lp) {
        if (!safeId(lp[1])) return fail(400, "Bad client id");
        const k = "lbpool:" + lp[1];
        if (req.method === "GET") return json(await s.list(k));
        if (req.method === "POST") {
          const text = await req.text();
          if (text.length > 900_000) return fail(413, "Too much at once. Save in smaller pieces.");
          const b = JSON.parse(text);
          const rows = arr2(b.put).slice(0, 600).filter(x => x && typeof x.id === "string" && x.id.length > 0 && x.id.length <= 200);
          const del = arr2(b.del).slice(0, 2000).map(String).filter(x => x && x.length <= 200);
          if (rows.length) await s.putMany(k, rows);
          if (del.length) await s.delMany(k, del);
          return json({ ok: true, put: rows.length, del: del.length });
        }
      }
      // Per-client memory: who we've contacted (so we never contact them twice) and companies marked "not a fit" (so they never come back)
      const mm = path.match(/^\/api\/memory\/([^/]+)$/);
      if (mm) {
        if (!safeId(mm[1])) return fail(400, "Bad client id");
        const sk = "sent:" + mm[1], bk = "block:" + mm[1], fk = "learn:" + mm[1];
        if (req.method === "GET") return json({ sent: await s.list(sk), blocked: await s.list(bk), feedback: (await s.list(fk)).slice(0, 400) });
        if (req.method === "POST") {
          const text = await req.text();
          if (text.length > 900_000) return fail(413, "Too much at once. Try fewer leads.");
          const b = JSON.parse(text);
          const rows = xs => arr2(xs).slice(0, 500).filter(x => x && typeof x.id === "string" && x.id.length > 0 && x.id.length <= 300);
          const ids = xs => arr2(xs).slice(0, 500).map(String).filter(x => x.length > 0 && x.length <= 300);
          if (rows(b.addSent).length) await s.putMany(sk, rows(b.addSent));
          if (ids(b.delSent).length) await s.delMany(sk, ids(b.delSent));
          if (rows(b.addBlocked).length) await s.putMany(bk, rows(b.addBlocked));
          if (ids(b.delBlocked).length) await s.delMany(bk, ids(b.delBlocked));
          if (rows(b.addFeedback).length) await s.putMany(fk, rows(b.addFeedback));
          if (ids(b.delFeedback).length) await s.delMany(fk, ids(b.delFeedback));
          return json({ ok: true });
        }
      }
      if (path === "/api/settings") {
        if (req.method === "GET") return json((await s.get("settings", "main")) || {});
        if (req.method === "PUT") return json(await s.put("settings", "main", await req.json()));
      }
      if (path === "/api/claude" && req.method === "POST") {
        const { prompt, maxTokens, expectJson = true, tier = "smart", prefix = "" } = await req.json();
        if (!prompt || prompt.length > 400_000) return fail(400, "Prompt missing or too long");
        // If the answer runs out of room, retry once with double the room and a "be concise" instruction.
        // If it's still cut off, salvage every complete item from the partial JSON instead of failing.
        let budget = Math.min(Math.max(Number(maxTokens) || 8000, 4000), 32000);
        let out = await askClaude(env, prompt, { maxTokens: budget, tier, prefix }); let cost = out.cost;
        if (!expectJson) return json({ text: out.text, stop: out.stop });
        let parsed = extractJSON(out.text);
        if (parsed == null && out.stop === "max_tokens") {
          budget = Math.min(budget * 2, 32000);
          out = await askClaude(env, prompt + "\n\nKeep it tight: every string under 25 words, no extra fields. The JSON must be complete.", { maxTokens: budget, tier, prefix }); cost += out.cost;
          parsed = extractJSON(out.text);
        }
        let salvaged = false;
        if (parsed == null && out.stop === "max_tokens") { parsed = repairTruncatedJSON(out.text); salvaged = parsed != null; }
        if (parsed == null) return fail(502, out.stop === "max_tokens" ? "Claude's answer was still too long after a retry. Try again; if it repeats, remove a few customers or sources." : "Claude's answer didn't parse as JSON. Retry.", { raw: out.text.slice(0, 2000), cost });
        return json({ data: parsed, stop: out.stop, usage: out.usage, salvaged, cost, model: out.model });
      }
      if (path === "/api/pull-site" && req.method === "POST") {
        const { url: u } = await req.json(); return json(await pullSite(u, env, url.hostname));
      }
      if (path === "/api/research-customer" && req.method === "POST") {
        // One customer: read their site and find their leadership team in Prospeo.
        // `target` (optional) narrows who we look for: titles, seniority, departments and location picked by the team.
        const { domain, target = {} } = await req.json();
        const out = { domain, site: "", siteError: "", people: [], peopleError: "", company: null, targeted: false, fallback: "" };
        try { const r = await pullSite(domain, env, url.hostname); out.site = r.text.slice(0, 6000); } catch (e) { out.siteError = e.error || "Couldn't read site"; }
        if (env.PROSPEO_API_KEY) {
          const site = { company: { websites: { include: [rootDomain(domain) || domain] } } };
          const leaders = { person_seniority: { include: ["Founder/Owner", "C-Suite", "Partner", "Vice President", "Head", "Director"] } };
          const titles = arr2(target.titles).map(String).filter(t => t.length >= 3).slice(0, 40);
          const excl = arr2(target.excludeTitles).map(String).filter(t => t.length >= 3).slice(0, 40);
          const narrowed = {
            ...site,
            ...(titles.length ? { person_job_title: { include: titles, ...(excl.length ? { exclude: excl } : {}), match_mode: "CONTAINS" } } : {}),
            ...(arr2(target.seniority).length ? { person_seniority: { include: target.seniority } } : titles.length ? {} : leaders),
            ...(arr2(target.departments).length ? { person_department: { include: target.departments } } : {}),
            ...(arr2(target.locations).length ? { [target.locationOn === "company" ? "company_location_search" : "person_location_search"]: { include: target.locations } } : {}),
          };
          const isTargeted = Object.keys(narrowed).length > 1 && JSON.stringify(narrowed) !== JSON.stringify({ ...site, ...leaders });
          try {
            let d = null; out.credits = 0;
            const charge = r => (r.results || []).length && !r.free ? 1 : 0;
            if (isTargeted) {
              try { d = await prospeoSearch(env, { page: 1, filters: narrowed }); out.targeted = true; out.credits += charge(d); }
              catch (e) { out.fallback = "Prospeo rejected your filters (" + (e.error || "error") + "), so these are the default leaders."; }
              if (d && !(d.results || []).length) { d = null; out.targeted = false; out.fallback = "Nobody here matches your titles or location, so these are the default leaders."; }
            }
            if (!d) { d = await prospeoSearch(env, { page: 1, filters: { ...site, ...leaders } }); out.credits += charge(d); }
            out.people = (d.results || []).slice(0, 25);
            out.total = d.pagination?.total_count;
          } catch (e) { out.peopleError = e.error || "Prospeo search failed"; }
        } else out.peopleError = "PROSPEO_API_KEY is not set, so team members can't be looked up.";
        return json(out);
      }
      if (path === "/api/enrich-buyer" && req.method === "POST") {
        // Full buyer profile from a LinkedIn URL: title, seniority, departments, location, job history.
        const { linkedin } = await req.json();
        if (!/linkedin\.com\/in\//i.test(linkedin || "")) return fail(400, "Use a LinkedIn profile URL like linkedin.com/in/name.");
        if (!env.PROSPEO_API_KEY) return fail(503, "PROSPEO_API_KEY is not set on the Worker.");
        const r = await fetch("https://api.prospeo.io/enrich-person", {
          method: "POST",
          headers: { "X-KEY": env.PROSPEO_API_KEY, "content-type": "application/json" },
          body: JSON.stringify({ data: { linkedin_url: linkedin.trim() } }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || d.error) return fail(502, d.error_code === "NO_MATCH" ? "Prospeo couldn't find that LinkedIn profile." : "Prospeo said: " + (d.error_code || d.message || r.status));
        return json({ person: d.person || null, company: d.company || null, credits: !d.free_enrichment && d.person?.email?.email ? 1 : 0 });
      }
      if (path === "/api/pull-stripe" && req.method === "POST") {
        const { key } = await req.json(); return json(await pullStripe(key));
      }
      if (path === "/api/research-source" && req.method === "POST") {
        // FAST (default): the server reads the source like a browser (the reader renders JavaScript),
        // follows its own listing/pagination links without AI, then a small model reads the compact
        // text once per chunk and extracts companies. No AI-driven browsing, so it costs cents.
        // DEEP: the old agent (web search + web fetch), capped, for sources the fast path can't read.
        if (!env.ANTHROPIC_API_KEY) return fail(503, "ANTHROPIC_API_KEY is not set on the Worker.");
        const { source, brief, exclude = [], limit = 30, mode = "fast" } = await req.json();
        if (!source?.url && !source?.query) return fail(400, "Source needs a URL or a search query.");
        const max = Math.min(Number(limit) || 30, 50);
        const ask = `SIGNAL WE'RE TRACKING: ${source.signal || ""}
SOURCE: ${source.name || ""} ${source.url || ""}
WHAT TO EXTRACT: ${source.extract || "company name, website, and the evidence of the signal with a date"}
WHO WE'RE LOOKING FOR:
${String(brief || "").slice(0, 3000)}
Skip these existing customers: ${exclude.slice(0, 150).join(", ") || "none"}
Rules: only companies you see evidence for on the page; never invent companies or websites (leave website empty if not shown); prefer the most recent signals; rate fit 0-100 against WHO WE'RE LOOKING FOR from what the page says, with a one-line why; at most ${max} companies, best fit first.
Reply with only: {"companies":[{"company":"","website":"","signal":"","evidence":"","evidence_url":"","what_they_do":"","fit":0,"why":""}],"notes":""}`;
        let cost = 0, pages = [], searches = 0, fetches = 0;

        if (mode === "fast") {
          if (source.url) {
            const first = await readPage(source.url, env, url.hostname).catch(() => null);
            if (first) {
              pages.push({ url: source.url, text: first.text, via: first.via });
              // Follow up to 3 pagination / listing links on the same site, no AI involved
              const base = new URL(source.url);
              const more = [...new Set(first.links || [])].filter(l => { try { const x = new URL(l); return x.hostname === base.hostname && x.href !== base.href && /([?&](page|p|batch|offset|cursor)=|\/page\/\d|\/(companies|portfolio|startups|batch|cohort|directory|list)\b)/i.test(x.pathname + x.search); } catch { return false; } }).slice(0, 3);
              for (const l of more) { const p = await readPage(l, env, url.hostname).catch(() => null); if (p) pages.push({ url: l, text: p.text, via: p.via }); }
            }
          }
          if (!pages.length && source.query) {
            // No page to read: one capped search with the small model
            const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
              body: JSON.stringify({ model: modelFor(env, "fast"), max_tokens: 6000, tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }], messages: [{ role: "user", content: `Search for: ${source.query}\n\n${ask}` }] }) });
            const b = await r.json().catch(() => ({}));
            if (!r.ok) return fail(502, "Claude API error: " + (b?.error?.message || r.status));
            cost += costOf(modelFor(env, "fast"), b.usage); searches = b.usage?.server_tool_use?.web_search_requests || 0;
            const txt = (b.content || []).filter(x => x.type === "text").map(x => x.text).join("");
            const parsed = extractJSON(txt) || repairTruncatedJSON(txt);
            return json({ companies: arr2(parsed?.companies), notes: parsed?.notes || "", mode, pages: 0, searches, cost });
          }
          if (!pages.length) return fail(422, "Couldn't read this source. Try Deep research, or replace it with a direct listing URL.");
          // Trim each page to the useful part and read in chunks with the small model
          const textAll = pages.map(p => `## PAGE: ${p.url}\n${p.text.replace(/\n{2,}/g, "\n").slice(0, 14000)}`).join("\n\n");
          const chunks = []; for (let k = 0; k < textAll.length && chunks.length < 4; k += 14000) chunks.push(textAll.slice(k, k + 14000));
          let companies = [], notes = [];
          for (const ch of chunks) {
            const out = await askClaude(env, "PAGE TEXT:\n" + ch, { maxTokens: 6000, tier: "fast", prefix: "You extract companies showing a buying signal from page text a browser captured.\n" + ask });
            cost += out.cost;
            const parsed = extractJSON(out.text) || repairTruncatedJSON(out.text);
            companies = companies.concat(arr2(parsed?.companies)); if (parsed?.notes) notes.push(parsed.notes);
          }
          const seen = new Set(); companies = companies.filter(x => { const k = (x.website || x.company || "").toLowerCase(); if (!k || seen.has(k)) return false; seen.add(k); return true; }).sort((a, b) => (b.fit || 0) - (a.fit || 0)).slice(0, max);
          return json({ companies, notes: notes.join(" ").slice(0, 400), mode, pages: pages.length, searches: 0, fetches: pages.length, cost, read: true });
        }

        // DEEP: capped agent
        let pageText = "";
        if (source.url) { const p = await readPage(source.url, env, url.hostname).catch(() => null); if (p) pageText = p.text.slice(0, 12000); }
        const tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }, { type: "web_fetch_20250910", name: "web_fetch", max_uses: 3, max_content_tokens: 12000 }];
        let messages = [{ role: "user", content: `You are a lead researcher. Use web_search and web_fetch to find companies showing this signal from this source.\n${ask}\n\n${pageText ? "SOURCE PAGE (pre-read, may be partial):\n" + pageText : ""}` }];
        let text = "", turns = 0; const model = modelFor(env, "fast");
        while (turns++ < 3) {
          const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model, max_tokens: 10000, tools, messages }) });
          const body = await r.json().catch(() => ({}));
          if (!r.ok) return fail(502, "Claude API error: " + (body?.error?.message || r.status));
          cost += costOf(model, body.usage);
          for (const b of body.content || []) { if (b.type === "server_tool_use") b.name === "web_search" ? searches++ : fetches++; if (b.type === "text") text += b.text; }
          if (body.stop_reason === "pause_turn") { messages = [...messages, { role: "assistant", content: body.content }]; continue; }
          break;
        }
        const tail = text.slice(text.lastIndexOf('{"companies"') >= 0 ? text.lastIndexOf('{"companies"') : 0);
        const parsed = extractJSON(tail) || repairTruncatedJSON(tail);
        if (!parsed || !Array.isArray(parsed.companies)) return fail(502, "Deep research didn't return a company list.", { cost });
        return json({ companies: parsed.companies, notes: parsed.notes || "", mode, searches, fetches, cost, read: !!pageText });
      }
      if (path === "/api/deep-company" && req.method === "POST") {
        // One target company, researched like a person with a browser: their site, careers, docs and recent posts.
        // Capped agent (3 searches, 4 fetches) so one company costs a few cents.
        if (!env.ANTHROPIC_API_KEY) return fail(503, "ANTHROPIC_API_KEY is not set on the Worker.");
        const { company = "", website = "", brief = "", client = "" } = await req.json();
        if (!company && !website) return fail(400, "Send a company name or website.");
        const tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }, { type: "web_fetch_20250910", name: "web_fetch", max_uses: 4, max_content_tokens: 10000 }];
        const ask = `You research one target company for ${String(client).slice(0, 80) || "our client"}, who sells:
${String(brief).slice(0, 2500)}

TARGET: ${String(company).slice(0, 120)} ${String(website).slice(0, 200)}
Open their website first, then their careers page, docs or changelog, and one or two recent posts or news items. Look for evidence that they need what our client sells right now (hiring, launches, complaints, stack choices, funding).
Rules: only report what you actually saw, with where you saw it. Never invent facts, people or numbers. If something isn't found, leave it out.
Reply with only: {"findings":[{"where":"page or url","what":"one plain sentence"}],"fit":0,"why_now":"one sentence","opener":"one or two sentences our client could open a cold message with, grounded in a finding, friendly and specific, no hype"}`;
        let messages = [{ role: "user", content: ask }], text = "", turns = 0, cost = 0, searches = 0, fetches = 0; const visited = [];
        const model = modelFor(env, "fast");
        while (turns++ < 4) {
          const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model, max_tokens: 6000, tools, messages }) });
          const body = await r.json().catch(() => ({}));
          if (!r.ok) return fail(502, "Claude API error: " + (body?.error?.message || r.status));
          cost += costOf(model, body.usage);
          for (const b of body.content || []) {
            if (b.type === "server_tool_use") { b.name === "web_search" ? searches++ : fetches++; visited.push(b.name === "web_fetch" ? (b.input?.url || "") : "search: " + (b.input?.query || "")); }
            if (b.type === "text") text += b.text;
          }
          if (body.stop_reason === "pause_turn") { messages = [...messages, { role: "assistant", content: body.content }]; continue; }
          break;
        }
        const tail = text.slice(text.lastIndexOf('{"findings"') >= 0 ? text.lastIndexOf('{"findings"') : 0);
        const parsed = extractJSON(tail) || repairTruncatedJSON(tail);
        if (!parsed) return fail(502, "The research agent didn't return findings. Try again.", { cost });
        return json({ ...parsed, visited: visited.filter(Boolean).slice(0, 8), searches, fetches, cost });
      }
      if (path === "/api/prospeo/people-at" && req.method === "POST") {
        // Buyers at specific companies (from signals): websites include + buyer-pattern titles/seniority
        if (!env.PROSPEO_API_KEY) return fail(503, "PROSPEO_API_KEY is not set on the Worker.");
        const { websites = [], titles = [], excludeTitles = [], seniority = [], departments = [], locations = [], locationOn = "person", headcount = [], stages = [], page = 1 } = await req.json();
        const sites = [...new Set(websites.map(rootDomain).filter(Boolean))].slice(0, 500);
        if (!sites.length) return fail(400, "No valid company websites to search.");
        const base = { company: { websites: { include: sites } },
          ...(locations.length ? { [locationOn === "company" ? "company_location_search" : "person_location_search"]: { include: locations } } : {}),
          ...(arr2(headcount).length ? { company_headcount_range: arr2(headcount) } : {}),
          ...(arr2(stages).length ? { company_funding: { stage: arr2(stages) } } : {}) };
        const tries = [
          { ...base, ...(titles.length ? { person_job_title: { include: titles, ...(excludeTitles.length ? { exclude: excludeTitles } : {}), match_mode: "CONTAINS" } } : {}), ...(seniority.length ? { person_seniority: { include: seniority } } : {}), ...(departments.length ? { person_department: { include: departments } } : {}) },
          { ...base, ...(seniority.length ? { person_seniority: { include: seniority } } : { person_seniority: { include: ["Founder/Owner", "C-Suite"] } }) },
        ];
        let last = {};
        for (const filters of tries) {
          const r = await fetch("https://api.prospeo.io/search-person", { method: "POST", headers: { "X-KEY": env.PROSPEO_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ page, filters }) });
          const d = await r.json().catch(() => ({}));
          if (r.ok && !d.error) return json({ ...d, usedTitles: !!filters.person_job_title, credits: (d.results || []).length && !d.free ? 1 : 0 });
          last = d;
          if (d.error_code !== "NO_RESULTS" && d.error_code !== "INVALID_FILTERS") break;
          await new Promise(res => setTimeout(res, 1200));
        }
        if (last.error_code === "NO_RESULTS") return json({ results: [], pagination: { total_count: 0 } });
        return fail(502, "Prospeo said: " + ([last.error_code, last.filter_error].filter(Boolean).join(" · ") || "error"));
      }
      if (path === "/api/prospeo/emails" && req.method === "POST") {
        // Reveal verified emails for leads we already pulled (Prospeo bulk enrich, 50 per call). Only verified emails are billed.
        if (!env.PROSPEO_API_KEY) return fail(503, "PROSPEO_API_KEY is not set on the Worker.");
        const { people = [] } = await req.json();
        const out = {}; let credits = 0, error = "";
        const rows = arr2(people).slice(0, 200).map(p => {
          const item = { identifier: String(p.id) };
          if (p.pid) item.person_id = p.pid;
          else if (/linkedin\.com\/in\//i.test(p.linkedin || "")) item.linkedin_url = p.linkedin;
          else if (p.name && rootDomain(p.domain)) { item.full_name = p.name; item.company_website = rootDomain(p.domain); }
          else return null;
          return item;
        });
        const todo = rows.filter(Boolean);
        for (const p of arr2(people).slice(0, 200)) out[String(p.id)] = { email: "", status: "no_identifier" };
        for (let i = 0; i < todo.length; i += 50) {
          if (i) await new Promise(r => setTimeout(r, 1200));
          const r = await fetch("https://api.prospeo.io/bulk-enrich-person", { method: "POST", headers: { "X-KEY": env.PROSPEO_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ only_verified_email: true, enrich_mobile: false, data: todo.slice(i, i + 50) }) });
          const d = await r.json().catch(() => ({}));
          if (!r.ok || d.error) { error = "Prospeo said: " + (d.error_code || d.message || r.status); if (["INSUFFICIENT_CREDITS", "INVALID_API_KEY"].includes(d.error_code) || r.status === 429) break; continue; }
          credits += Number(d.total_cost) || 0;
          for (const m of d.matched || []) { const e = m.person?.email || {}; out[String(m.identifier)] = { email: e.email || "", status: e.status || (e.email ? "VERIFIED" : "none") }; }
          for (const id of (d.not_matched || []).concat(d.invalid_datapoints || [])) out[String(id?.identifier ?? id)] = { email: "", status: "none" };
        }
        if (error && !credits && !Object.values(out).some(x => x.email)) return fail(502, error);
        return json({ emails: out, credits, ...(error ? { warning: error } : {}) });
      }
      if (path === "/api/prospeo/companies" && req.method === "POST") {
        // LinkedIn-sourced company facts (headcount, location, funding) for up to 100 companies, 50 per Prospeo call.
        // 1 credit per match; re-enriching within 90 days is free.
        if (!env.PROSPEO_API_KEY) return fail(503, "PROSPEO_API_KEY is not set on the Worker.");
        const { companies = [] } = await req.json();
        const rows = arr2(companies).slice(0, 100).map(c => {
          const item = { identifier: String(c.id) };
          if (/linkedin\.com\/company\//i.test(c.linkedin || "")) item.company_linkedin_url = c.linkedin;
          if (rootDomain(c.website || "")) item.company_website = rootDomain(c.website);
          if (!item.company_linkedin_url && !item.company_website && c.name) item.company_name = String(c.name).slice(0, 120);
          return item.company_linkedin_url || item.company_website || item.company_name ? item : null;
        }).filter(Boolean);
        const out = {}; let credits = 0, error = "";
        for (let i = 0; i < rows.length; i += 50) {
          if (i) await new Promise(r => setTimeout(r, 1200));
          const r = await fetch("https://api.prospeo.io/bulk-enrich-company", { method: "POST", headers: { "X-KEY": env.PROSPEO_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ data: rows.slice(i, i + 50) }) });
          const d = await r.json().catch(() => ({}));
          if (!r.ok || d.error) { error = "Prospeo said: " + (d.error_code || d.message || r.status); if (["INSUFFICIENT_CREDITS", "INVALID_API_KEY"].includes(d.error_code) || r.status === 429) break; continue; }
          credits += Number(d.total_cost) || 0;
          for (const m of d.matched || []) {
            const c = m.company || {}; const loc = c.location || {}; const f = c.funding || {};
            out[String(m.identifier)] = { name: c.name || "", website: c.website || c.domain || "", employees: c.employee_count ?? null, range: c.employee_range || "", linkedin: c.linkedin_url || "",
              location: [loc.city, loc.state, loc.country].filter(Boolean).join(", "), stage: f.latest_funding_stage || "", fundedAt: f.latest_funding_date || "", totalFunding: f.total_funding_printed || "",
              description: String(c.description || c.description_ai || "").slice(0, 300), industry: c.industry || "" };
          }
        }
        if (error && !Object.keys(out).length) return fail(502, error);
        return json({ companies: out, credits, ...(error ? { warning: error } : {}) });
      }
      if (path === "/api/yc" && req.method === "GET") {
        // YC's public company directory (yc-oss, rebuilt daily), passed through untouched so the browser does the filtering
        const what = url.searchParams.get("f") === "meta" ? "meta.json" : "companies/all.json";
        const r = await fetch("https://yc-oss.github.io/api/" + what, { cf: { cacheTtl: 21600, cacheEverything: true } });
        if (!r.ok) return fail(502, "Couldn't load the YC directory (" + r.status + ")");
        return new Response(r.body, { headers: { "content-type": "application/json", "cache-control": "private, max-age=3600" } });
      }
      if (path === "/api/prospeo/suggest" && req.method === "POST") {
        // Free Prospeo lookup that returns location names exactly as Prospeo stores them
        if (!env.PROSPEO_API_KEY) return fail(503, "PROSPEO_API_KEY is not set on the Worker.");
        const { location } = await req.json();
        const r = await fetch("https://api.prospeo.io/search-suggestions", { method: "POST", headers: { "X-KEY": env.PROSPEO_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ location_search: String(location || "").slice(0, 100) }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || d.error) return fail(502, "Prospeo said: " + (d.error_code || r.status));
        return json({ location_suggestions: d.location_suggestions || [] });
      }
      if (path === "/api/prospeo/search" && req.method === "POST") {
        // Try the full search, then drop filters one at a time if Prospeo rejects it.
        // Every attempt and Prospeo's exact reply comes back so the page can show what happened.
        if (!env.PROSPEO_API_KEY) return fail(503, "PROSPEO_API_KEY is not set on the Worker.");
        const body = await req.json();
        const filters = { ...(body.filters || {}) };
        // Prospeo wants registrable domains (acme.com, not app.acme.com); drop anything malformed up front
        const cleanSites = list => [...new Set(arr2(list).map(rootDomain).filter(Boolean))];
        if (filters.company?.websites) {
          const w = filters.company.websites;
          filters.company = { websites: { ...(w.include ? { include: cleanSites(w.include) } : {}), ...(w.exclude ? { exclude: cleanSites(w.exclude) } : {}) } };
          if (!filters.company.websites.include?.length && !filters.company.websites.exclude?.length) delete filters.company;
        }
        const order = [null, "company_website_search", "company_job_posting_hiring_for", "company_headcount_growth", "person_job_change", "person_past_job_title", "company_type", "company_technology", "company_founded", "company_funding", "company_location_search", "company_industry", "company_keywords", "person_time_in_current_role", "person_year_of_experience", "company_lookalike", "company_headcount_range", "person_department", "person_seniority"];
        // person_location_search and person_job_title are never dropped: a list of the wrong people in the wrong place is worse than an error
        const attempts = [];
        const send = async () => {
          const sent = { page: restart ? 1 : (body.page || 1), filters: JSON.parse(JSON.stringify(filters)) };
          if (attempts.length) await new Promise(r => setTimeout(r, 1500)); // stay under Prospeo's rate limit
          const r = await fetch((env.PROSPEO_BASE || "https://api.prospeo.io") + (body.target === "company" ? "/search-company" : "/search-person"), { method: "POST", headers: { "X-KEY": env.PROSPEO_API_KEY, "content-type": "application/json" }, body: JSON.stringify(sent) });
          const raw = await r.text(); let d = {}; try { d = JSON.parse(raw); } catch {}
          return { r, d, raw, sent };
        };
        let k = 0, badSiteFixes = 0, badValueFixes = 0, sawEmpty = false, restart = false;
        while (k < order.length && attempts.length < 14) {
          const drop = order[k];
          if (drop && (!filters[drop] || arr2(body.keep).includes(drop))) { k++; continue; } // body.keep: filters the team chose on purpose, never loosened
          if (drop) delete filters[drop];
          const { r, d, raw, sent } = await send();
          const ok = r.ok && !d.error;
          attempts.push({ dropped: drop, status: r.status, ok, error_code: d.error_code || "", filter_error: d.filter_error || "", message: d.message || (ok ? "" : raw.slice(0, 300)), filters: Object.keys(sent.filters) });
          if (ok) return json({ ...d, attempts, credits: (d.results || []).length && !d.free ? 1 : 0, page: restart ? 1 : (body.page || 1), restarted: restart, looseDrop: sawEmpty ? attempts.map(a => a.dropped).filter(x => x && /^[a-z_]+$/.test(x)) : [] });
          // Nobody matches every filter. Empty searches cost no credit, so loosen the soft filters one at a time (never title or location)
          // and report what was dropped. body.strict = stop here instead.
          if (d.error_code === "NO_RESULTS") { if (body.strict) return json({ results: [], pagination: { total_count: 0 }, attempts }); sawEmpty = true; if ((body.page || 1) > 1) restart = true; /* past the end of this search: the wider search starts again at page 1 */ k++; continue; }
          if (["INVALID_API_KEY", "INSUFFICIENT_CREDITS"].includes(d.error_code) || r.status === 429 || /rate limit/i.test(d.error_code || "")) break;
          // A filter needs a higher Prospeo plan: drop exactly the filters it names and retry
          if (d.error_code === "PLAN_REQUIRED") {
            const named = Object.keys(filters).filter(k => JSON.stringify(d.filter_error || d.message || "").includes(k) && !arr2(body.keep).includes(k));
            if (named.length) { named.forEach(k => delete filters[k]); attempts[attempts.length - 1].dropped = (drop ? drop + " + " : "") + named.join(", ") + " (needs a higher Prospeo plan)"; continue; }
          }
          // A bad website in the include/exclude list: remove just that site and retry, keep every other filter
          const bad = /website format:\s*(\S+)/i.exec(d.filter_error || "");
          if (bad && filters.company?.websites && badSiteFixes < 5) {
            badSiteFixes++;
            const w = filters.company.websites; const b = bad[1].toLowerCase();
            for (const key of ["include", "exclude"]) if (w[key]) w[key] = w[key].filter(x => x.toLowerCase() !== b);
            attempts[attempts.length - 1].dropped = (drop ? drop + " + " : "") + "website " + b;
            continue; // same k, so no filter is dropped
          }
          // "Invalid department(s) in include list: ['X']": remove just those values from whichever filter holds them
          const badVals = /Invalid [\w ]+\(s\) in (?:include|exclude) list:\s*\[(.*)\]/i.exec(d.filter_error || "");
          if (badVals && badValueFixes < 6) {
            const names = [...badVals[1].matchAll(/(['"])(.*?)\1/g)].map(m => m[2].toLowerCase());
            const removed = [];
            for (const [key, v] of Object.entries(filters)) {
              const list = Array.isArray(v) ? v : v && typeof v === "object" ? (v.include || v.stage) : null;
              if (!Array.isArray(list)) continue;
              const keep = list.filter(x => !names.includes(String(x).toLowerCase()));
              if (keep.length === list.length) continue;
              removed.push(key + " value " + list.filter(x => !keep.includes(x)).join(", "));
              if (!keep.length) delete filters[key];
              else if (Array.isArray(v)) filters[key] = keep;
              else if (v.include) v.include = keep; else v.stage = keep;
            }
            if (removed.length) { badValueFixes++; attempts[attempts.length - 1].dropped = removed.join("; "); continue; }
          }
          k++;
        }
        const last = attempts[attempts.length - 1] || {};
        if (sawEmpty && last.error_code === "NO_RESULTS") return json({ results: [], pagination: { total_count: 0 }, attempts });
        return json({ error: "Prospeo said: " + ([last.error_code, last.filter_error, last.message].filter(Boolean).join(" · ") || "HTTP " + last.status), attempts }, 502);
      }
      return fail(404, "Unknown endpoint");
    } catch (e) {
      if (e && e.status) return fail(e.status, e.error, e.detail ? { detail: e.detail } : {});
      return fail(500, "Server error: " + (e?.message || String(e)));
    }
  },
};

// Cracked Closers awards at crackedgtm.ai/awards
//
// Public pages are static files in /awards. This handler adds sign-in (Google + LinkedIn),
// nominations, backs, the leaderboard, "claim your egg" headshots, newsletter opt-ins and the admin queue.
// Data lives in the same Durable Object (SQLite) as the onboarding tool, under kinds prefixed "aw_".
//
// Worker secrets / vars (Cloudflare > Workers > dry-bird-b050 > Settings > Variables and secrets):
//   AWARDS_ADMIN_EMAILS      comma-separated emails that can open /awards/admin (required for admin)
//   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET       Google sign-in
//   LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET   LinkedIn sign-in ("Sign In with LinkedIn using OpenID Connect")
//   X_CLIENT_ID / X_CLIENT_SECRET                 X sign-in (OAuth 2.0, confidential client; needs X API pay-per-use credits)
//   TURNSTILE_SITE_KEY / TURNSTILE_SECRET         Cloudflare Turnstile bot check (strongly recommended)
//   AWARDS_SALT              random string used to hash IPs (recommended)
// Optional:
//   NOMINATIONS_CLOSE_AT     ISO time nominations auto-close (default end of Dec 31, 2026 Pacific)
//   AWARDS_SHOW_URL          Luma link for the Jan 22 award show (shows an RSVP button)
//   AWARDS_CLOSED=1          kill switch: blocks every nomination, back and claim immediately
//   AWARDS_MIN_BACKS         backers needed to appear on the public board (default 2)
//   NEWSLETTER_WEBHOOK_URL   gets a POST {email, name, source} for every newsletter opt-in
//   AWARDS_SLACK_WEBHOOK_URL (secret) gets a message for every new nomination, back, repeat nomination, newsletter signup and claim
//   RESEND_API_KEY           emails on nominee approval (nominators get a share kit; nominee too if their email was given)
//   EMAIL_FROM               default "Cracked Closers <awards@crackedgtm.ai>" (domain must be verified in Resend)
//   EMAIL_REPLY_TO           default khaled@crackedgtm.ai
//   BEEHIIV_API_KEY + BEEHIIV_PUBLICATION_ID  newsletter opt-ins go to Beehiiv
//   SHEET_WEBHOOK_URL + SHEET_TOKEN  Google Sheet sync (Apps Script web app, see awards-sheet.gs in README)
//   CONTACTS_WEBHOOK_URL     gets a POST for every person who nominates or backs (email, name, LinkedIn, X,
//                            what they did, newsletter opt-in), e.g. a Zapier/Make/Clay hook into your CRM

const BASE = "/awards";
export const CATS = [
  { slug: "founder-led", name: "Founder-Led Sales GOAT", squad: "leaders", power: "OG EGG", cape: "#c2185b", desc: "The founder who still runs the deal and wins it. Chicken or the egg? Founder came first." },
  { slug: "ae", name: "AE of the Year", squad: "closers", power: "HARD BOILED", cape: "#e3170a", desc: "Carried a quota and crushed it. Founding AE or on a real sales team." },
  { slug: "sdr", name: "SDR of the Year", squad: "closers", power: "SCRAMBLER", cape: "#ff7a00", desc: "Booked the meetings that built the pipeline. Cold calls, cold email, no excuses." },
  { slug: "sales-leader", name: "Sales Leader of the Year", squad: "leaders", power: "THE YOLKFATHER", cape: "#0b1b4d", desc: "Head of Sales, VP or CRO. Built the team and scaled the number without breaking either." },
];
const CAT = Object.fromEntries(CATS.map(c => [c.slug, c]));
const RELS = ["founder", "manager", "peer", "customer", "investor", "report"];
const COOKIE = "aw_session", STATE_COOKIE = "aw_state";
const SESSION_DAYS = 30;
const USER_WRITES_PER_HOUR = 10, IP_WRITES_PER_HOUR = 30;
const DISPOSABLE = ["mailinator.com", "guerrillamail.com", "10minutemail.com", "tempmail.com", "temp-mail.org", "yopmail.com", "trashmail.com", "sharklasers.com", "getnada.com", "dispostable.com", "maildrop.cc", "throwawaymail.com"];
const DEFAULT_SETTINGS = { nominationsOpen: true, leaderboard: "live", phase: "nominations", winners: {} };

const enc = new TextEncoder();
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const rand = (n = 24) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const sha = async s => [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(s))))].map(b => b.toString(16).padStart(2, "0")).join("");
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const fail = (status, error) => json({ error }, status);
const cookieOf = (req, name) => { const c = (req.headers.get("cookie") || "").split(/;\s*/).find(x => x.startsWith(name + "=")); return c ? c.slice(name.length + 1) : ""; };
const cookieAttrs = `Path=${BASE}; HttpOnly; Secure; SameSite=Lax`;
const now = () => new Date().toISOString();
const text = (s, max) => String(s ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").replace(/\r/g, "").trim().slice(0, max);
const line = (s, max) => text(s, max).replace(/\s+/g, " ");
const safeNext = s => (typeof s === "string" && s.startsWith(BASE + "/") && !s.startsWith("//") && !s.includes("\\")) ? s.slice(0, 300) : BASE + "/";

/* ---------- input helpers ---------- */
export function linkedinSlug(u) {
  let s = String(u || "").trim();
  if (!s) return "";
  s = s.replace(/^https?:\/\//i, "").replace(/^([a-z]{2,3}\.)?(www\.)?/i, "");
  const m = s.match(/^linkedin\.com\/in\/([^/?#\s]+)/i);
  if (!m) return "";
  let slug; try { slug = decodeURIComponent(m[1]); } catch { return ""; }
  slug = slug.toLowerCase().trim();
  return /^~?[\p{L}\p{N}\p{M}_.-]{2,100}$/u.test(slug) ? slug : "";
}
export function xHandle(s) {
  let h = String(s || "").trim();
  if (!h) return "";
  h = h.replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, "").replace(/^@/, "").split(/[/?#\s]/)[0];
  return /^[A-Za-z0-9_]{1,15}$/.test(h) ? h : null;
}
const normName = s => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
function lev(a, b) {
  if (a === b) return 0;
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return d[b.length];
}
export function sameName(a, b) {
  const x = normName(a), y = normName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return x.length >= 6 && y.length >= 6 && lev(x, y) <= 2;
}
const validEmail = e => /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i.test(e);

/* ---------- settings, sessions, rate limits ---------- */
const DEFAULT_CLOSE = "2027-01-01T08:00:00Z"; // Dec 31, 2026 11:59pm Pacific
const closesAt = env => { const t = Date.parse(env.NOMINATIONS_CLOSE_AT || ""); return Number.isFinite(t) ? new Date(t).toISOString() : DEFAULT_CLOSE; };
async function settings(st, env) {
  const s = { ...DEFAULT_SETTINGS, ...(await st.get("aw_setting", "main") || {}) };
  if (env.AWARDS_CLOSED === "1" || env.AWARDS_CLOSED === "true") s.nominationsOpen = false;
  s.closesAt = closesAt(env);
  if (s.phase === "nominations" && Date.now() >= Date.parse(s.closesAt)) s.nominationsOpen = false;
  return s;
}
async function currentUser(req, st) {
  const tok = cookieOf(req, COOKIE);
  if (!tok || tok.length > 100) return null;
  const sess = await st.get("aw_sess", await sha("s:" + tok));
  if (!sess || sess.exp < Date.now()) return null;
  return await st.get("aw_user", sess.uid);
}
const adminEmails = env => String(env.AWARDS_ADMIN_EMAILS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
const isAdmin = (u, env) => !!(u && u.emailVerified && !u.banned && adminEmails(env).includes(String(u.email || "").toLowerCase()));
const ipOf = req => req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
const ipHash = async (req, env) => (await sha((env.AWARDS_SALT || "cracked-closers") + "|" + ipOf(req))).slice(0, 32);

async function limited(st, keys) {
  const hour = new Date().toISOString().slice(0, 13);
  for (const [key, max] of keys) {
    const r = await st.get("aw_rate", `${key}:${hour}`);
    if ((r?.n || 0) >= max) return true;
  }
  for (const [key] of keys) {
    const id = `${key}:${hour}`;
    const r = await st.get("aw_rate", id);
    await st.put("aw_rate", id, { n: (r?.n || 0) + 1 });
  }
  if (Math.random() < 0.02) await st.delKindBefore("aw_rate", new Date(Date.now() - 2 * 3600e3).toISOString());
  return false;
}
async function turnstileOk(env, token, req) {
  if (!env.TURNSTILE_SECRET) return true; // not configured yet: allowed, see README
  if (!token || typeof token !== "string" || token.length > 4096) return false;
  const body = new FormData();
  body.append("secret", env.TURNSTILE_SECRET); body.append("response", token); body.append("remoteip", ipOf(req));
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body }).catch(() => null);
  const d = r ? await r.json().catch(() => null) : null;
  return !!d?.success;
}
async function audit(st, actor, action, target, details = {}) {
  await st.put("aw_audit", Date.now().toString(36) + "-" + rand(4), { actor: actor?.email || actor?.id || "system", action, target, details });
}
const SITE = "https://crackedgtm.ai";
async function slack(env, ctx, msg, blocks) {
  if (!env.AWARDS_SLACK_WEBHOOK_URL) return;
  ctx.waitUntil(fetch(env.AWARDS_SLACK_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(blocks ? { text: msg, blocks } : { text: msg }) }).catch(() => {}));
}
// One-click Approve / Decline links for Slack. Signed with AWARDS_SALT, expire after 14 days.
// GET shows a confirm page (Slack link previews can't trigger anything); the POST does the work.
const actSig = (env, a, id, nom, exp) => sha(`${env.AWARDS_SALT || ""}|slack|${a}|${id}|${nom}|${exp}`);
async function actLink(env, a, id, nom) {
  const exp = Date.now() + 14 * 864e5;
  return `${SITE}${BASE}/api/act?a=${a}&id=${encodeURIComponent(id)}&nom=${encodeURIComponent(nom)}&exp=${exp}&sig=${await actSig(env, a, id, nom, exp)}`;
}
const actPage = (title, body) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escH(title)}</title><style>body{font:17px/1.5 system-ui,sans-serif;background:#fff8e1;color:#0b0b0f;display:grid;place-items:center;min-height:100vh;margin:0;padding:20px}main{max-width:460px}h1{font:800 26px/1.15 system-ui;margin:0 0 10px}button,a.b{font:800 17px system-ui;padding:12px 18px;border:3px solid #0b0b0f;box-shadow:4px 4px 0 #0b0b0f;cursor:pointer;margin:10px 10px 0 0;display:inline-block;color:#0b0b0f;text-decoration:none}.ok{background:#ffd400}.no{background:#fff}blockquote{margin:12px 0;padding:10px 14px;background:#fff;border-left:4px solid #e3170a}</style></head><body><main>${body}</main></body></html>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });
async function subscribe(st, env, ctx, email, name, source) {
  email = String(email || "").trim().toLowerCase();
  if (!validEmail(email)) return false;
  const had = await st.get("aw_sub", email);
  await st.put("aw_sub", email, { email, name: line(name, 80) || had?.name || "", source: had?.source || source, firstAt: had?.firstAt || now() });
  const ct = await st.get("aw_contact", email);
  if (ct && !ct.newsletter) { const c2 = await st.put("aw_contact", email, { ...ct, newsletter: true }); sheetPush(env, ctx, "contact", [sheetRow("contact", c2)]); }
  if (!had) { sheetPush(env, ctx, "subscriber", [sheetRow("subscriber", { email, name: line(name, 80), source, firstAt: now() })]); const b = beehiivAdd(env, email, source); if (ctx?.waitUntil) ctx.waitUntil(b); }
  if (!had) slack(env, ctx, `:email: *Newsletter signup:* ${line(name, 80) || "Someone"} (${email}) via ${source}`);
  if (!had && env.NEWSLETTER_WEBHOOK_URL) ctx.waitUntil(fetch(env.NEWSLETTER_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, name: line(name, 80), source }) }).catch(() => {}));
  return true;
}

/* ---------- contacts: one row per person who nominated or backed ---------- */
async function upsertContact(st, env, ctx, user, action, detail) {
  const email = String(user?.email || "").toLowerCase();
  const key = email || (user?.linkedin ? "li:" + user.linkedin : "");
  if (!key) return;
  const had = await st.get("aw_contact", key);
  const sub = email ? await st.get("aw_sub", email) : null;
  const c = await st.put("aw_contact", key, {
    email, name: user.name || had?.name || "", linkedin: user.linkedin || had?.linkedin || "", x: user.x || had?.x || "",
    provider: user.provider, uid: user.id,
    nominations: (had?.nominations || 0) + (action === "nominate" ? 1 : 0), backs: (had?.backs || 0) + (action === "back" ? 1 : 0),
    lastAction: action, lastDetail: detail, newsletter: !!sub, firstAt: had?.firstAt || now(), lastAt: now(),
  });
  sheetPush(env, ctx, "contact", [sheetRow("contact", c)]);
  if (env.CONTACTS_WEBHOOK_URL) ctx.waitUntil(fetch(env.CONTACTS_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: c.email, name: c.name, linkedin: c.linkedin ? `https://www.linkedin.com/in/${c.linkedin}` : "", x: c.x, action, detail, nominations: c.nominations, backs: c.backs, newsletter: c.newsletter, source: "cracked-closers" }) }).catch(() => {}));
}

/* ---------- no-sign-in actor: just a LinkedIn link (email optional, for the newsletter) ---------- */
export function nameFromSlug(slug) {
  const w = String(slug || "").replace(/^~/, "").replace(/-[0-9a-f]{5,}$/i, "").split(/[-_]+/).filter(x => /^[\p{L}]+$/u.test(x));
  return w.length ? w.slice(0, 4).map(x => x[0].toUpperCase() + x.slice(1)).join(" ") : String(slug || "");
}
const nameFromEmail = em => String(em || "").split("@")[0].replace(/\d+/g, " ").split(/[._+\-\s]+/).filter(Boolean).slice(0, 3).map(w => w[0].toUpperCase() + w.slice(1)).join(" ") || "A fan";
// No sign-up. Identity = LinkedIn when given, else email (nominators only; backers still need LinkedIn).
async function formActor(st, body, { emailOk = false } = {}) {
  const rawLi = String(body.yourLinkedin || "").trim();
  const li = linkedinSlug(rawLi);
  if (rawLi && !li) throw { status: 400, error: "Your LinkedIn link doesn't look right (linkedin.com/in/...)." };
  const em = String(body.yourEmail || "").trim().toLowerCase().slice(0, 254);
  if (em && !validEmail(em)) throw { status: 400, error: "That email doesn't look right." };
  if (!li && !(emailOk && em)) throw { status: 400, error: emailOk ? "Add your email." : "Add your LinkedIn link (linkedin.com/in/...)." };
  const xh = xHandle(body.yourX);
  if (xh === null) throw { status: 400, error: "Your X link doesn't look right." };
  const id = li ? "li:" + li : "em:" + em;
  const prev = await st.get("aw_user", id);
  if (prev?.banned) throw { status: 403, error: "This account can't submit." };
  const name = line(body.yourName, 80) || prev?.name || (li ? nameFromSlug(li) : nameFromEmail(em));
  const u = { provider: "form", sub: li || em, email: em || prev?.email || "", emailVerified: false, name, picture: "", linkedin: li || prev?.linkedin || "", x: xh || prev?.x || "", createdAt: prev?.createdAt || now(), banned: false };
  await st.put("aw_user", id, u);
  return { id, ...u };
}

/* ---------- Google Sheet sync (Apps Script web app) ---------- */
const liUrl = slug => slug ? `https://www.linkedin.com/in/${slug}` : "";
const xUrl = h => h ? `https://x.com/${h}` : "";
function sheetRow(type, r, extra = {}) {
  if (type === "nomination") return { submitted: r.createdAt || now(), status: r.status, award: CAT[r.cat]?.name || r.cat, nominee: extra.nomineeName || r.nomineeId, nomineeTitle: extra.nomineeTitle || "", nomineeCompany: extra.nomineeCompany || "", nomineeLinkedin: liUrl(r.nomineeId), nomineeX: xUrl(extra.nomineeX), nomineeEmail: extra.nomineeEmail || "", nomineeStatus: extra.nomineeStatus || "", id: r.id, mostCracked: r.why, nominator: r.nominatorName, nominatorEmail: r.nominatorEmail, nominatorLinkedin: liUrl(r.nominatorLinkedin), nominatorX: xUrl(r.nominatorX), showName: r.showName ? "yes" : "no", flags: (r.flags || []).join("; "), page: `https://crackedgtm.ai${BASE}/n/${encodeURIComponent(r.nomineeId)}` };
  if (type === "back") return { submitted: r.createdAt || now(), status: r.status, award: CAT[r.cat]?.name || r.cat, nominee: extra.nomineeName || r.nomineeId, nomineeLinkedin: liUrl(r.nomineeId), backer: r.backerName, backerEmail: r.backerEmail, note: (r.via === "nomination" ? "[via nomination] " : "") + (r.note || ""), flags: (r.flags || []).join("; "), nomineeStatus: extra.nomineeStatus || "", id: r.id };
  if (type === "contact") return { email: r.email, name: r.name, linkedin: liUrl(r.linkedin), x: xUrl(r.x), nominations: r.nominations || 0, backs: r.backs || 0, lastAction: r.lastDetail || r.lastAction || "", newsletter: r.newsletter ? "yes" : "no", firstSeen: r.firstAt, lastSeen: r.lastAt };
  if (type === "subscriber") return { signedUp: r.firstAt, email: r.email, name: r.name || "", source: r.source || "" };
  return r;
}
function sheetPush(env, ctx, type, rows) {
  if (!env.SHEET_WEBHOOK_URL || !env.SHEET_TOKEN || !rows.length) return Promise.resolve(false);
  const p = fetch(env.SHEET_WEBHOOK_URL, { method: "POST", redirect: "follow", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: env.SHEET_TOKEN, type, rows }) })
    .then(r => r.ok).catch(() => false);
  if (ctx?.waitUntil) ctx.waitUntil(p);
  return p;
}

const nomExtra = n => ({ nomineeName: n?.name, nomineeTitle: n?.role, nomineeCompany: n?.company, nomineeX: n?.x, nomineeEmail: n?.email, nomineeStatus: n?.status });
// Re-send every nomination and back for these nominees so the sheet matches admin decisions (rows upsert by ID).
async function syncNominees(st, env, ctx, ids) {
  if (!env.SHEET_WEBHOOK_URL || !env.SHEET_TOKEN) return;
  const want = new Set(ids.filter(Boolean));
  if (!want.size) return;
  const nominees = new Map((await st.list("aw_nominee")).filter(n => want.has(n.id)).map(n => [n.id, n]));
  const noms = (await st.list("aw_nom")).filter(r => want.has(r.nomineeId)).map(r => sheetRow("nomination", r, nomExtra(nominees.get(r.nomineeId))));
  const backs = (await st.list("aw_back")).filter(r => want.has(r.nomineeId)).map(r => sheetRow("back", r, nomExtra(nominees.get(r.nomineeId))));
  if (noms.length) sheetPush(env, ctx, "nomination", noms);
  if (backs.length) sheetPush(env, ctx, "back", backs);
}

/* ---------- email (Resend) ---------- */
const escH = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const mailShell = body => `<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0b0b0f"><div style="background:#e3170a;color:#ffd400;font:bold 22px Arial;padding:16px 20px;border:3px solid #0b0b0f">CRACKED CLOSERS</div><div style="padding:20px;border:3px solid #0b0b0f;border-top:0;background:#fff8e1;font-size:16px;line-height:1.5">${body}</div><p style="font-size:12px;color:#666;padding:8px 2px">Presented by <a href="https://crackedgtm.ai" style="color:#666">Cracked GTM</a>. Nominations close Dec 31.</p></div>`;
const btn = (href, label) => `<p><a href="${escH(href)}" style="display:inline-block;background:#ffd400;color:#0b0b0f;border:3px solid #0b0b0f;padding:10px 18px;font-weight:bold;text-decoration:none">${escH(label)}</a></p>`;
export async function sendEmail(env, { to, subject, html }) {
  if (!env.RESEND_API_KEY || !to) return false;
  try {
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from: env.EMAIL_FROM || "Cracked Closers <awards@crackedgtm.ai>", reply_to: env.EMAIL_REPLY_TO || "khaled@crackedgtm.ai", to: [to], subject, html }) });
    return r.ok;
  } catch { return false; }
}
// First time a nominee is approved: tell their nominators (share kit) and the nominee (if we have their email).
const showLine = env => /^https:\/\/(lu\.ma|luma\.com)\//.test(env.AWARDS_SHOW_URL || "") ? `<p style="margin-top:22px">Award show: Fri, Jan 22, 7–9pm PT. San Francisco + livestream. <a href="${env.AWARDS_SHOW_URL}">RSVP here</a>.</p>` : "";
async function notifyApproved(st, env, id) {
  if (!env.RESEND_API_KEY) return;
  const n = await st.get("aw_nominee", id);
  if (!n || n.status !== "approved" || n.notifiedAt) return;
  await st.put("aw_nominee", id, { ...n, notifiedAt: now() });
  const page = `https://crackedgtm.ai${BASE}/n/${encodeURIComponent(id)}`;
  const noms = (await st.list("aw_nom")).filter(x => x.nomineeId === id && x.status !== "rejected");
  const awards = [...new Set(noms.map(x => CAT[x.cat]?.name).filter(Boolean))];
  const award = awards.join(" and ") || "Cracked Closers";
  const first = String(n.name || "").split(" ")[0] || "you";
  const li = `https://www.linkedin.com/feed/?shareActive=true&text=${encodeURIComponent(`I nominated ${n.name} for ${award} at Cracked Closers. Back them here: ${page}`)}`;
  const sent = new Set();
  for (const x of noms) {
    const to = String(x.nominatorEmail || "").toLowerCase();
    if (!to || sent.has(to) || to === n.email) continue;
    sent.add(to);
    await sendEmail(env, { to, subject: `${n.name} is live for ${award}`, html: mailShell(`<p>Your nominee is live.</p><p><b>${escH(n.name)}</b> is up for <b>${escH(award)}</b> at Cracked Closers.</p><p>To show on the leaderboard they need 2 people to back them. Share their page and tag them.</p>${btn(page, "See their page")}${btn(li, "Share on LinkedIn")}${showLine(env)}`) });
  }
  if (n.email) await sendEmail(env, { to: n.email, subject: `You've been nominated for ${award}`, html: mailShell(`<p>${escH(first)}, someone thinks you're cracked.</p><p>You've been nominated for <b>${escH(award)}</b> at Cracked Closers.</p><p>Get your people to back you. The more backers, the higher you climb.</p>${btn(page, "See your page")}<p>Sign in on that page to put your photo on it.</p>${showLine(env)}`) });
}

/* ---------- Beehiiv ---------- */
export async function beehiivAdd(env, email, source) {
  if (!env.BEEHIIV_API_KEY || !env.BEEHIIV_PUBLICATION_ID || !email) return false;
  try {
    const r = await fetch(`https://api.beehiiv.com/v2/publications/${encodeURIComponent(env.BEEHIIV_PUBLICATION_ID)}/subscriptions`, { method: "POST",
      headers: { authorization: `Bearer ${env.BEEHIIV_API_KEY}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ email, reactivate_existing: false, send_welcome_email: true, utm_source: "cracked-closers", utm_medium: source || "awards", referring_site: "https://crackedgtm.ai/awards" }) });
    return r.ok;
  } catch { return false; }
}

/* ---------- photos ---------- */
async function fetchPhoto(src) {
  if (!/^https:\/\//.test(String(src || ""))) return null;
  const r = await fetch(src, { redirect: "follow" }).catch(() => null);
  if (!r || !r.ok) return null;
  const type = (r.headers.get("content-type") || "").split(";")[0].trim();
  if (!["image/jpeg", "image/png", "image/webp"].includes(type)) return null;
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.length > 500_000) return null;
  let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { type, b64: btoa(s) };
}

/* ---------- tallies + leaderboard ---------- */
let cache = null;
const bust = () => { cache = null; };
async function tallies(st) {
  if (cache && cache.at > Date.now() - 15000) return cache;
  const [nominees, noms, backs] = await Promise.all([st.list("aw_nominee"), st.list("aw_nom"), st.list("aw_back")]);
  const approved = new Map(nominees.filter(n => n.status === "approved").map(n => [n.id, n]));
  const board = {}; // cat -> nomineeId -> Set(uid)
  const add = (cat, nid, uid) => { ((board[cat] ||= {})[nid] ||= new Set()).add(uid); };
  for (const n of noms) if (n.status === "approved" && approved.has(n.nomineeId)) add(n.cat, n.nomineeId, n.uid);
  for (const b of backs) if (b.status === "approved" && approved.has(b.nomineeId)) add(b.cat, b.nomineeId, b.uid);
  cache = { at: Date.now(), nominees, approved, noms, backs, board };
  return cache;
}
const minBacks = env => Math.max(1, Number(env.AWARDS_MIN_BACKS) || 2);
function ranked(t, cat, env, all = false) {
  const rows = Object.entries(t.board[cat] || {}).map(([nid, set]) => ({ n: t.approved.get(nid), backs: set.size }))
    .filter(r => r.n && (all || r.backs >= minBacks(env)))
    .sort((a, b) => b.backs - a.backs || String(a.n.approvedAt || "").localeCompare(String(b.n.approvedAt || "")));
  return rows;
}
const photoUrl = n => n.photoPublic && n.hasPhoto ? `${BASE}/api/photo/${encodeURIComponent(n.id)}?v=${encodeURIComponent(n.photoAt || "")}` : null;
const publicNominee = n => ({ handle: n.id, name: n.name, company: n.company || "", role: n.role || "", photo: photoUrl(n), claimed: !!n.claimedBy });

/* ---------- OAuth ---------- */
const PROVIDERS = {
  google: {
    on: env => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    auth: (env, redirect, state) => "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirect, response_type: "code", scope: "openid email profile", state, prompt: "select_account" }),
    token: "https://oauth2.googleapis.com/token", id: env => env.GOOGLE_CLIENT_ID, secret: env => env.GOOGLE_CLIENT_SECRET,
    userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
  },
  x: {
    on: env => !!(env.X_CLIENT_ID && env.X_CLIENT_SECRET),
    auth: (env, redirect, state, challenge) => "https://x.com/i/oauth2/authorize?" + new URLSearchParams({ response_type: "code", client_id: env.X_CLIENT_ID, redirect_uri: redirect, scope: "users.read tweet.read", state, code_challenge: challenge, code_challenge_method: "S256" }),
    token: "https://api.x.com/2/oauth2/token", id: env => env.X_CLIENT_ID, secret: env => env.X_CLIENT_SECRET, pkce: true, basic: true,
    userinfo: "https://api.x.com/2/users/me?user.fields=profile_image_url",
  },
  linkedin: {
    on: env => !!(env.LINKEDIN_CLIENT_ID && env.LINKEDIN_CLIENT_SECRET),
    auth: (env, redirect, state) => "https://www.linkedin.com/oauth/v2/authorization?" + new URLSearchParams({ response_type: "code", client_id: env.LINKEDIN_CLIENT_ID, redirect_uri: redirect, state, scope: "openid profile email" }),
    token: "https://www.linkedin.com/oauth/v2/accessToken", id: env => env.LINKEDIN_CLIENT_ID, secret: env => env.LINKEDIN_CLIENT_SECRET,
    userinfo: "https://api.linkedin.com/v2/userinfo",
  },
};
function redirectTo(location, cookies = []) {
  const h = new Headers({ location, "cache-control": "no-store" });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(null, { status: 302, headers: h });
}
async function oauthStart(url, env, st, name) {
  const p = PROVIDERS[name];
  if (!p.on(env)) return fail(503, `${name} sign-in isn't set up yet.`);
  const state = rand(24);
  const verifier = p.pkce ? rand(48) : "";
  const challenge = p.pkce ? b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier)))) : "";
  await st.put("aw_oauth", await sha(state), { provider: name, next: safeNext(url.searchParams.get("next")), exp: Date.now() + 600e3, verifier });
  return redirectTo(p.auth(env, `${url.origin}${BASE}/auth/${name}/callback`, state, challenge), [`${STATE_COOKIE}=${state}; Max-Age=600; ${cookieAttrs}`]);
}
async function oauthCallback(req, url, env, st, name) {
  const p = PROVIDERS[name];
  const state = url.searchParams.get("state") || "", code = url.searchParams.get("code") || "";
  const back = msg => redirectTo(`${BASE}/?signin=${encodeURIComponent(msg)}`, [`${STATE_COOKIE}=; Max-Age=0; ${cookieAttrs}`]);
  if (!p.on(env)) return back("unavailable");
  if (!state || state !== cookieOf(req, STATE_COOKIE)) return back("expired");
  const sid = await sha(state);
  const saved = await st.get("aw_oauth", sid);
  await st.del("aw_oauth", sid);
  if (!saved || saved.provider !== name || saved.exp < Date.now() || !code) return back("expired");
  const form = { grant_type: "authorization_code", code, redirect_uri: `${url.origin}${BASE}/auth/${name}/callback`, client_id: p.id(env) };
  if (p.pkce) form.code_verifier = saved.verifier || "";
  if (!p.basic) form.client_secret = p.secret(env);
  const th = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (p.basic) th.authorization = "Basic " + btoa(`${p.id(env)}:${p.secret(env)}`);
  const tr = await fetch(p.token, { method: "POST", headers: th, body: new URLSearchParams(form) }).catch(() => null);
  const tok = tr && tr.ok ? await tr.json().catch(() => null) : null;
  if (!tok?.access_token) return back("failed");
  const ur = await fetch(p.userinfo, { headers: { authorization: `Bearer ${tok.access_token}` } }).catch(() => null);
  let info = ur && ur.ok ? await ur.json().catch(() => null) : null;
  if (name === "x" && info?.data?.id) {
    const d = info.data;
    info = { sub: d.id, name: d.name || d.username, picture: String(d.profile_image_url || "").replace("_normal.", "_400x400."), username: d.username };
  }
  if (!info?.sub) return back("failed");
  const uid = `${name}:${info.sub}`;
  const prev = await st.get("aw_user", uid);
  const user = await st.put("aw_user", uid, {
    provider: name, sub: String(info.sub), email: String(info.email || "").toLowerCase().slice(0, 254),
    emailVerified: info.email_verified === true || info.email_verified === "true",
    name: line(info.name || [info.given_name, info.family_name].filter(Boolean).join(" "), 100),
    picture: /^https:\/\//.test(info.picture || "") ? String(info.picture).slice(0, 2000) : "",
    createdAt: prev?.createdAt || now(), banned: !!prev?.banned, linkedin: prev?.linkedin || "",
    x: name === "x" && /^[A-Za-z0-9_]{1,15}$/.test(info.username || "") ? info.username : (prev?.x || ""),
    ...(name === "x" && !info.email && prev?.email ? { email: prev.email, emailVerified: !!prev.emailVerified } : {}),
  });
  // Claimed nominees re-sync their LinkedIn headshot whenever it changes.
  if (name === "linkedin" && user.picture && prev?.picture !== user.picture) {
    const mine = (await st.list("aw_nominee")).filter(n => n.claimedBy === uid && n.photoSource === "linkedin_oidc");
    for (const n of mine) {
      const ph = await fetchPhoto(user.picture);
      if (ph) { await st.put("aw_photo", n.id, ph); await st.put("aw_nominee", n.id, { ...n, hasPhoto: true, photoAt: now() }); }
    }
    bust();
  }
  const token = rand(32);
  await st.put("aw_sess", await sha("s:" + token), { uid, exp: Date.now() + SESSION_DAYS * 864e5 });
  return redirectTo(saved.next, [`${COOKIE}=${token}; Max-Age=${SESSION_DAYS * 86400}; ${cookieAttrs}`, `${STATE_COOKIE}=; Max-Age=0; ${cookieAttrs}`]);
}

/* ---------- CSV ---------- */
const csvCell = v => { let s = v == null ? "" : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const csv = (rows, cols) => [cols.join(","), ...rows.map(r => cols.map(c => csvCell(r[c])).join(","))].join("\n");

/* ---------- main handler ---------- */
export async function handleAwards(req, env, ctx, url, st) {
  const path = url.pathname;
  const page = async (asset, extra = {}) => {
    const res = await env.ASSETS.fetch(new Request(url.origin + asset, req));
    const out = new Response(res.body, res);
    out.headers.set("x-content-type-options", "nosniff");
    out.headers.set("referrer-policy", "strict-origin-when-cross-origin");
    for (const [k, v] of Object.entries(extra)) out.headers.set(k, v);
    return out;
  };

  if (path === BASE) return Response.redirect(url.origin + BASE + "/", 301);
  if (path === BASE + "/leaderboard" || path === BASE + "/leaderboard/") return Response.redirect(url.origin + BASE + "/#leaderboard", 302);
  if (path === BASE + "/rules" || path === BASE + "/rules/") return Response.redirect(url.origin + BASE + "/#rules", 302);
  if (/^\/awards\/n\/[^/]+\/?$/.test(path)) {
    const res = await page(BASE + "/nominee", { "cache-control": "no-store" });
    if (typeof HTMLRewriter === "undefined" || !res.ok) return res;
    let id = ""; try { id = decodeURIComponent(path.split("/")[3] || "").toLowerCase(); } catch {}
    const n = id ? await st.get("aw_nominee", id) : null;
    if (!n || n.status !== "approved") return res;
    const noms = (await st.list("aw_nom")).filter(x => x.nomineeId === id && x.status !== "rejected");
    const award = [...new Set(noms.map(x => CAT[x.cat]?.name).filter(Boolean))].join(" and ") || "Cracked Closers";
    const title = `Back ${n.name} for ${award}`, desc = `${n.name}${n.role ? `, ${n.role}` : ""}${n.company ? ` at ${n.company}` : ""}, is nominated for ${award} at Cracked Closers. Back them.`;
    const img = n.ogAt ? `https://crackedgtm.ai${BASE}/api/og/${encodeURIComponent(id)}.png?v=${encodeURIComponent(n.ogAt)}` : null;
    const url2 = `https://crackedgtm.ai${BASE}/n/${encodeURIComponent(id)}`;
    const set = (sel, v) => ({ element: el => el.setAttribute("content", v) });
    let rw = new HTMLRewriter()
      .on('meta[property="og:title"]', set(0, title)).on('meta[name="twitter:title"]', set(0, title))
      .on('meta[property="og:description"]', set(0, desc)).on('meta[name="twitter:description"]', set(0, desc))
      .on('meta[property="og:url"]', set(0, url2))
      .on("title", { element: el => el.setInnerContent(`${title} | Cracked Closers`) });
    if (img) rw = rw.on('meta[property="og:image"]', set(0, img)).on('meta[name="twitter:image"]', set(0, img));
    return rw.transform(res);
  }
  if (path === BASE + "/admin" || path === BASE + "/admin/") return page(BASE + "/admin", { "cache-control": "no-store", "x-robots-tag": "noindex", "x-frame-options": "DENY" });

  const auth = path.match(/^\/awards\/auth\/(google|linkedin|x)(\/callback)?$/);
  if (auth) return auth[2] ? oauthCallback(req, url, env, st, auth[1]) : oauthStart(url, env, st, auth[1]);
  if (path === BASE + "/auth/logout") {
    const tok = cookieOf(req, COOKIE);
    if (tok && tok.length <= 100) await st.del("aw_sess", await sha("s:" + tok));
    return redirectTo(BASE + "/", [`${COOKIE}=; Max-Age=0; ${cookieAttrs}`]);
  }

  if (!path.startsWith(BASE + "/api/")) return page(path);

  // Every write must come from our own pages.
  if (req.method !== "GET" && req.method !== "HEAD") {
    const origin = req.headers.get("origin");
    if (!origin || origin !== url.origin) return fail(403, "Bad origin.");
  }
  try {
    return await api(req, env, ctx, url, st, path.slice((BASE + "/api").length));
  } catch (e) {
    if (e && e.status) return fail(e.status, e.error);
    console.error("awards", e?.stack || e);
    return fail(500, "Something broke. Try again.");
  }
}

async function api(req, env, ctx, url, st, route) {
  const user = await currentUser(req, st);
  const admin = isAdmin(user, env);
  const s = await settings(st, env);
  const body = req.method === "POST" && route !== "/act" ? await req.json().catch(() => { throw { status: 400, error: "Bad request." }; }) : null;
  const need = () => { if (!user) throw { status: 401, error: "Sign in first." }; if (user.banned) throw { status: 403, error: "This account can't submit." }; };
  const writes = async (who) => {
    if (!s.nominationsOpen) throw { status: 403, error: "Nominations are closed." };
    if (!(await turnstileOk(env, body?.turnstile, req))) throw { status: 400, error: "Bot check failed. Refresh and try again." };
    const ip = await ipHash(req, env);
    if (await limited(st, [[`u:${who || "anon"}`, USER_WRITES_PER_HOUR], [`ip:${ip}`, IP_WRITES_PER_HOUR]])) throw { status: 429, error: "Slow down. Try again in an hour." };
    return ip;
  };
  const actorFor = async (opts) => { if (user && !user.banned) return user; if (user?.banned) throw { status: 403, error: "This account can't submit." }; return await formActor(st, body, opts); };

  /* ----- public reads ----- */
  if (route === "/me" && req.method === "GET") {
    return json({
      user: user ? { name: user.name, email: user.email, provider: user.provider, picture: user.picture, linkedin: user.linkedin, x: user.x, banned: !!user.banned } : null,
      admin, providers: { linkedin: PROVIDERS.linkedin.on(env), x: PROVIDERS.x.on(env), google: PROVIDERS.google.on(env) },
      turnstileSiteKey: env.TURNSTILE_SECRET ? (env.TURNSTILE_SITE_KEY || "") : "",
    });
  }
  if (route === "/act" && (req.method === "GET" || req.method === "POST")) {
    const q = url.searchParams, a = q.get("a"), id = String(q.get("id") || ""), nom = String(q.get("nom") || ""), exp = Number(q.get("exp"));
    const okSig = ["approve", "decline"].includes(a) && exp > Date.now() && env.AWARDS_SALT && q.get("sig") === await actSig(env, a, id, nom, exp);
    if (!okSig) return actPage("Link expired", `<h1>This link expired or isn't valid.</h1><p><a href="${BASE}/admin">Open admin →</a></p>`);
    const n = await st.get("aw_nominee", id);
    if (!n) return actPage("Not found", `<h1>That nominee is gone.</h1><p>They may have been merged or deleted. <a href="${BASE}/admin">Open admin →</a></p>`);
    const nm = nom ? await st.get("aw_nom", nom) : null;
    const award = CAT[nm?.cat]?.name || "";
    if (req.method === "GET") {
      const verb = a === "approve" ? "Approve" : "Decline";
      return actPage(`${verb} ${n.name}?`, `<h1>${verb} ${escH(n.name)}${award ? ` for ${escH(award)}` : ""}?</h1><p>Right now: <b>${escH(n.status)}</b>.${nm ? ` Nominated by ${escH(nm.nominatorName || "someone")}.` : ""}</p>${nm?.why ? `<blockquote>${escH(nm.why)}</blockquote>` : ""}<p><a href="https://www.linkedin.com/in/${encodeURIComponent(id)}" target="_blank" rel="noopener">Check their LinkedIn ↗</a></p><form method="post"><button class="${a === "approve" ? "ok" : "no"}">${verb}</button><a class="b no" href="${BASE}/admin">Open admin</a></form>`);
    }
    const status = a === "approve" ? "approved" : "rejected";
    await st.put("aw_nominee", id, { ...n, status, approvedAt: status === "approved" ? (n.approvedAt || now()) : n.approvedAt });
    if (nm && nm.status !== status) await st.put("aw_nom", nom, { ...nm, status });
    await syncNominees(st, env, ctx, [id]);
    if (status === "approved" && n.status !== "approved") ctx?.waitUntil?.(notifyApproved(st, env, id));
    await audit(st, { email: "slack" }, "nominee.status", id, { status, via: "slack" });
    bust();
    slack(env, ctx, `${status === "approved" ? ":white_check_mark: Approved" : ":x: Declined"}: *${n.name}*${award ? ` for ${award}` : ""} (from Slack)`);
    return actPage("Done", status === "approved"
      ? `<h1>Approved: ${escH(n.name)}</h1><p>Their page is live and the nominator has been emailed. They show on the leaderboard once 2 people back them.</p><p><a class="b ok" href="${BASE}/n/${encodeURIComponent(id)}">See their page</a></p>`
      : `<h1>Declined: ${escH(n.name)}</h1><p>They won't show anywhere. You can undo this in admin.</p><p><a class="b no" href="${BASE}/admin">Open admin</a></p>`);
  }

  if (route === "/config" && req.method === "GET") {
    const t = await tallies(st);
    const winners = s.phase === "winners" ? Object.fromEntries(Object.entries(s.winners || {}).map(([c, id]) => [c, t.approved.get(id) ? publicNominee(t.approved.get(id)) : null]).filter(([, v]) => v)) : {};
    return json({ cats: CATS, relationships: RELS, phase: s.phase, nominationsOpen: s.nominationsOpen, closesAt: s.closesAt, leaderboard: s.leaderboard, minBacks: minBacks(env), winners, show: { date: "2027-01-23T02:00:00Z", rsvp: /^https:\/\/(lu\.ma|luma\.com)\//.test(env.AWARDS_SHOW_URL || "") ? env.AWARDS_SHOW_URL : "" } }, 200, { "cache-control": "public, max-age=30" });
  }
  if (route === "/leaderboard" && req.method === "GET") {
    const cat = url.searchParams.get("cat") || CATS[0].slug;
    if (!CAT[cat]) return fail(400, "Unknown category.");
    const state = admin ? "live" : s.leaderboard;
    if (state === "hidden") return json({ cat, state, rows: [] });
    const t = await tallies(st);
    const rows = ranked(t, cat, env).slice(0, 50).map((r, i) => ({ rank: i + 1, ...publicNominee(r.n), backs: state === "frozen" ? null : r.backs }));
    return json({ cat, state, rows }, 200, { "cache-control": admin ? "no-store" : "public, max-age=20" });
  }
  if (route === "/search" && req.method === "GET") {
    const q = normName(url.searchParams.get("q")).slice(0, 60);
    const slug = linkedinSlug(url.searchParams.get("linkedin"));
    const t = await tallies(st);
    let hits = [];
    if (slug && t.approved.get(slug)) hits = [t.approved.get(slug)];
    else if (q.length >= 3) hits = [...t.approved.values()].filter(n => normName(n.name).includes(q)).slice(0, 8);
    return json({ results: hits.map(publicNominee) });
  }
  let m = route.match(/^\/nominee\/([^/]+)$/);
  if (m && req.method === "GET") {
    const id = decodeURIComponent(m[1]).toLowerCase();
    const t = await tallies(st);
    const n = t.approved.get(id) || (admin ? t.nominees.find(x => x.id === id) : null);
    if (!n) return fail(404, "Not found.");
    const cats = CATS.map(c => {
      const all = ranked(t, c.slug, env, true);
      const i = all.findIndex(r => r.n.id === id);
      if (i < 0) return null;
      const backs = all[i].backs, onBoard = backs >= minBacks(env);
      const pub = all.filter(r => r.backs >= minBacks(env));
      return { slug: c.slug, name: c.name, power: c.power, cape: c.cape, backs: s.leaderboard === "live" || admin ? backs : null, onBoard, rank: onBoard && s.leaderboard !== "hidden" ? pub.findIndex(r => r.n.id === id) + 1 : null };
    }).filter(Boolean);
    const quotes = t.noms.filter(x => x.nomineeId === id && x.status === "approved").map(x => ({ cat: x.cat, why: x.why, by: x.showName ? x.nominatorName : null, rel: x.relationship, at: x.updatedAt }))
      .concat(t.backs.filter(x => x.nomineeId === id && x.status === "approved" && x.note).map(x => ({ cat: x.cat, why: x.note, by: x.showName ? x.backerName : null, rel: null, at: x.updatedAt })))
      .sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 40);
    const mineBacked = user ? t.backs.filter(b => b.uid === user.id && b.nomineeId === id).map(b => b.cat).concat(t.noms.filter(x => x.uid === user.id && x.nomineeId === id).map(x => x.cat)) : [];
    return json({
      ...publicNominee(n), linkedin: `https://www.linkedin.com/in/${encodeURIComponent(n.id)}`, x: n.x ? `https://x.com/${n.x}` : "",
      status: admin ? n.status : undefined, cats, quotes, youBacked: [...new Set(mineBacked)],
      youClaimed: !!(user && n.claimedBy === user.id), claimPending: !!(user && n.claimRequest?.uid === user.id),
    });
  }
  m = route.match(/^\/og\/([^/]+?)(\.png)?$/);
  if (m && req.method === "GET") {
    const id = decodeURIComponent(m[1]).toLowerCase();
    const n = await st.get("aw_nominee", id);
    const og = n && (admin || n.status === "approved") ? await st.get("aw_og", id) : null;
    if (!og) return Response.redirect(url.origin + BASE + "/og.png", 302);
    const bytes = Uint8Array.from(atob(og.b64), c => c.charCodeAt(0));
    return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" } });
  }
  m = route.match(/^\/photo\/([^/]+)$/);
  if (m && req.method === "GET") {
    const id = decodeURIComponent(m[1]).toLowerCase();
    const n = await st.get("aw_nominee", id);
    if (!n || (!admin && (n.status !== "approved" || !n.photoPublic))) return new Response("Not found", { status: 404 });
    const ph = await st.get("aw_photo", id);
    if (!ph) return new Response("Not found", { status: 404 });
    const bytes = Uint8Array.from(atob(ph.b64), c => c.charCodeAt(0));
    return new Response(bytes, { headers: { "content-type": ph.type, "cache-control": admin ? "no-store" : "public, max-age=3600", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" } });
  }

  /* ----- newsletter ----- */
  if (route === "/subscribe" && req.method === "POST") {
    if (!(await turnstileOk(env, body?.turnstile, req))) return fail(400, "Bot check failed. Refresh and try again.");
    if (await limited(st, [[`sub:${await ipHash(req, env)}`, 10]])) return fail(429, "Slow down. Try again in an hour.");
    const email = String(body?.email || "").trim().toLowerCase();
    if (!validEmail(email)) return fail(400, "That email doesn't look right.");
    await subscribe(st, env, ctx, email, body?.name, "awards-page");
    return json({ ok: true });
  }

  /* ----- nominate ----- */
  if (route === "/nominate" && req.method === "POST") {
    if (!s.nominationsOpen) return fail(403, "Nominations are closed.");
    const user = await actorFor({ emailOk: true });
    const ip = await writes(user.id);
    const cat = String(body.category || "");
    if (!CAT[cat]) return fail(400, "Pick an award.");
    const rel = String(body.relationship || "");
    if (rel && !RELS.includes(rel)) return fail(400, "Pick how you know them.");
    const name = line(body.nomineeName, 80), company = line(body.company, 80), role = line(body.role, 80);
    const nomineeEmail = String(body.nomineeEmail || "").trim().toLowerCase().slice(0, 254);
    if (nomineeEmail && !validEmail(nomineeEmail)) return fail(400, "Their email doesn't look right.");
    const slug = linkedinSlug(body.nomineeLinkedin);
    const xh = xHandle(body.nomineeX);
    const myLi = linkedinSlug(body.yourLinkedin), myX = xHandle(body.yourX);
    const closed = text(body.closed, 1000), why = text(body.why, 1000);
    if (name.length < 2) return fail(400, "Add their name.");
    if (!slug) return fail(400, "Paste their LinkedIn link, like linkedin.com/in/their-name.");
    if (xh === null) return fail(400, "Their X link doesn't look right.");
    if (String(body.yourLinkedin || "").trim() && !myLi) return fail(400, "Your LinkedIn link doesn't look right (linkedin.com/in/...).");
    if (myX === null) return fail(400, "Your X/Twitter handle doesn't look right.");
    if (why.length < 8) return fail(400, "Add a line on why you're cracking them.");

    if (!user.email) {
      const em = String(body.yourEmail || "").trim().toLowerCase();
      if (!validEmail(em)) return fail(400, "Add your email.");
      user.email = em.slice(0, 254); user.emailVerified = false;
    }
    const myLiAll = myLi || user.linkedin || "";

    // Hard self-nomination blocks
    if ((myLiAll && slug === myLiAll) || sameName(name, user.name)) return fail(400, "No self-noms. Nominate someone else.");
    const existing = await st.get("aw_nominee", slug);
    if (existing?.claimedBy === user.id) return fail(400, "No self-noms. Nominate someone else.");
    const nomId = `${user.id}~${cat}`;
    const prevNom = await st.get("aw_nom", nomId);
    if (prevNom) return fail(409, `You already nominated someone for ${CAT[cat].name}. One per category.`);
    // One nominator per nominee per award. A second person nominating the same closer counts as a back,
    // so repeat nominations push them onto the leaderboard instead of erroring.
    const taken = (await st.list("aw_nom")).find(x => x.nomineeId === slug && x.cat === cat && x.status !== "rejected");
    if (taken && existing?.status !== "rejected") {
      if (taken.uid === user.id) return fail(409, `You already nominated them for ${CAT[cat].name}.`);
      const backId = `${user.id}~${slug}~${cat}`;
      if (await st.get("aw_back", backId)) return fail(409, `You already backed ${existing?.name || name} for ${CAT[cat].name}.`);
      const allBacks = await st.list("aw_back");
      if (allBacks.some(b => b.nomineeId === slug && b.cat === cat && b.ipHash === ip && b.status !== "rejected") || taken.ipHash === ip)
        return fail(409, `Someone on this Wi-Fi already nominated or backed ${existing?.name || name} for ${CAT[cat].name}.`);
      const bflags = [];
      if (DISPOSABLE.includes(String(user.email || "").split("@")[1] || "")) bflags.push("disposable email");
      const savedBack = await st.put("aw_back", backId, { uid: user.id, nomineeId: slug, cat, note: why, via: "nomination", showName: body.showName !== false, backerName: user.name, backerEmail: user.email, status: bflags.length ? "flagged" : "approved", flags: bflags, ipHash: ip, createdAt: now() });
      { const { id: _uid, ...rest } = user; await st.put("aw_user", user.id, rest); }
      sheetPush(env, ctx, "back", [sheetRow("back", savedBack, { nomineeName: existing?.name || name, nomineeStatus: existing?.status })]);
      if (body.newsletter === true && user.email) await subscribe(st, env, ctx, user.email, user.name, "nomination");
      await upsertContact(st, env, ctx, user, "back", `${existing?.name || name} for ${CAT[cat].name} (via nomination)`);
      bust();
      slack(env, ctx, `:repeat: *Nominated again (counted as a back):* *${existing?.name || name}* for ${CAT[cat].name}, by ${user.name}${user.email ? ` (${user.email})` : ""}\n> ${why.slice(0, 200)}`);
      return json({ ok: true, backed: true, handle: slug, nomineeStatus: existing?.status || "pending", flagged: bflags.length > 0 });
    }
    let nominee = existing;
    if (!nominee) nominee = await st.put("aw_nominee", slug, { name, company, role, x: xh || "", email: nomineeEmail, status: "pending", createdAt: now(), createdBy: user.id });
    else if ((!nominee.x && xh) || (!nominee.company && company) || (!nominee.role && role) || (!nominee.email && nomineeEmail)) nominee = await st.put("aw_nominee", slug, { ...nominee, x: nominee.x || xh || "", company: nominee.company || company, role: nominee.role || role, email: nominee.email || nomineeEmail });

    // Soft flags: still saved, but not counted until an admin approves
    const flags = [];
    const domain = String(user.email || "").split("@")[1] || "";
    if (DISPOSABLE.includes(domain)) flags.push("disposable email");
    if (!user.emailVerified && !["x", "form"].includes(user.provider)) flags.push("unverified email");
    const allNoms = await st.list("aw_nom");
    const mine = allNoms.filter(x => x.uid === user.id);
    if (Date.now() - Date.parse(user.createdAt) < 864e5 && mine.length >= 2) flags.push("new account nominating in 3+ categories");
    const sameText = allNoms.filter(x => normName(x.why) === normName(why)).length;
    if (sameText >= 2) flags.push("copy-pasted reason");
    if (allNoms.filter(x => x.ipHash === ip && x.nomineeId === slug).length >= 2) flags.push("same network nominating the same person");

    const savedNom = await st.put("aw_nom", nomId, {
      uid: user.id, nomineeId: slug, cat, relationship: rel, closed, why, showName: body.showName !== false,
      nominatorName: user.name, nominatorEmail: user.email, nominatorLinkedin: myLiAll, nominatorX: myX || user.x || "",
      status: flags.length ? "flagged" : "approved", flags, ipHash: ip, createdAt: now(),
    });
    { const { id: _uid, ...rest } = user; await st.put("aw_user", user.id, { ...rest, linkedin: myLiAll, x: user.provider === "x" ? user.x : (myX || user.x || "") }); }
    sheetPush(env, ctx, "nomination", [sheetRow("nomination", savedNom, { nomineeName: nominee.name || name, nomineeTitle: role || nominee.role, nomineeCompany: company || nominee.company, nomineeX: nominee.x || xh, nomineeEmail: nominee.email, nomineeStatus: nominee.status })]);
    if (nominee.status === "approved") ctx?.waitUntil?.(notifyApproved(st, env, slug));
    if (body.newsletter === true && user.email) await subscribe(st, env, ctx, user.email, user.name, "nomination");
    await upsertContact(st, env, ctx, { ...user, linkedin: myLiAll, x: myX || user.x || "" }, "nominate", `${name} for ${CAT[cat].name}`);
    bust();
    {
      const head = `:egg: *New nomination:* *${name}* for ${CAT[cat].name}\nBy ${user.name}${user.email ? ` (${user.email})` : ""}\n> ${why.slice(0, 300)}${flags.length ? `\n:warning: Flagged: ${flags.join(", ")}` : ""}`;
      const needs = nominee.status === "pending" || flags.length;
      const blocks = [{ type: "section", text: { type: "mrkdwn", text: head + (needs ? "" : `\nAlready live: ${SITE}${BASE}/n/${encodeURIComponent(slug)}`) } }];
      if (needs) blocks.push({ type: "actions", elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: "Approve" }, url: await actLink(env, "approve", slug, nomId) },
        { type: "button", style: "danger", text: { type: "plain_text", text: "Decline" }, url: await actLink(env, "decline", slug, nomId) },
        { type: "button", text: { type: "plain_text", text: "LinkedIn" }, url: `https://www.linkedin.com/in/${encodeURIComponent(slug)}` },
      ] });
      slack(env, ctx, `New nomination: ${name} for ${CAT[cat].name}`, blocks);
    }
    return json({ ok: true, handle: slug, nomineeStatus: nominee.status, flagged: flags.length > 0 });
  }

  /* ----- back someone already on the board ----- */
  if (route === "/back" && req.method === "POST") {
    if (!s.nominationsOpen) return fail(403, "Nominations are closed.");
    const user = await actorFor();
    const ip = await writes(user.id);
    const id = String(body.handle || "").toLowerCase(), cat = String(body.category || "");
    if (!CAT[cat]) return fail(400, "Pick an award.");
    const n = await st.get("aw_nominee", id);
    if (!n || n.status !== "approved") return fail(404, "That nominee isn't on the board.");
    if (n.claimedBy === user.id || sameName(n.name, user.name) || (user.linkedin && user.linkedin === id)) return fail(400, "You can't back yourself.");
    const t = await tallies(st);
    if (!t.noms.some(x => x.nomineeId === id && x.cat === cat)) return fail(400, "They haven't been nominated for that award.");
    const backId = `${user.id}~${id}~${cat}`;
    if (await st.get("aw_back", backId) || t.noms.some(x => x.uid === user.id && x.nomineeId === id && x.cat === cat)) return fail(409, "You already backed them for this award.");
    const flags = [];
    if (!user.emailVerified && !["x", "form"].includes(user.provider)) flags.push("unverified email");
    if (DISPOSABLE.includes(String(user.email || "").split("@")[1] || "")) flags.push("disposable email");
    if (t.backs.some(b => b.nomineeId === id && b.cat === cat && b.ipHash === ip && b.status !== "rejected")) return fail(409, "Someone on this Wi-Fi already backed them for this award.");
    const tenMin = Date.now() - 600e3;
    if (t.backs.filter(b => b.nomineeId === id && Date.parse(b.createdAt) > tenMin).length >= 5) flags.push("burst of backs");
    const savedBack = await st.put("aw_back", backId, { uid: user.id, nomineeId: id, cat, note: text(body.note, 280), showName: body.showName === true, backerName: user.name, backerEmail: user.email, status: flags.length ? "flagged" : "approved", flags, ipHash: ip, createdAt: now() });
    sheetPush(env, ctx, "back", [sheetRow("back", savedBack, { nomineeName: n.name })]);
    await upsertContact(st, env, ctx, user, "back", `${n.name} for ${CAT[cat].name}`);
    bust();
    slack(env, ctx, `:raised_hands: *New back:* ${user.name}${user.email ? ` (${user.email})` : ""} backed *${n.name}* for ${CAT[cat].name}${flags.length ? ` _(flagged: ${flags.join(", ")})_` : ""}\n${SITE}/awards/n/${encodeURIComponent(id)}`);
    return json({ ok: true, flagged: flags.length > 0 });
  }

  /* ----- claim your egg ----- */
  if (route === "/claim" && req.method === "POST") {
    need();
    if (!s.nominationsOpen && s.phase === "nominations") return fail(403, "Claims are paused.");
    if (user.provider !== "linkedin") return fail(400, "Sign in with LinkedIn to claim this page.");
    const id = String(body.handle || "").toLowerCase();
    const n = await st.get("aw_nominee", id);
    if (!n || n.status !== "approved") return fail(404, "Not found.");
    if (n.claimedBy) return fail(409, n.claimedBy === user.id ? "You already claimed this page." : "This page is already claimed.");
    if (await limited(st, [[`claim:${user.id}`, 5]])) return fail(429, "Slow down. Try again in an hour.");
    await st.put("aw_nominee", id, { ...n, claimRequest: { uid: user.id, name: user.name, email: user.email, picture: user.picture, at: now(), nameMatch: sameName(n.name, user.name) } });
    bust();
    slack(env, ctx, `Claim request: ${user.name} wants to claim ${n.name}'s egg.`);
    return json({ ok: true });
  }
  if (route === "/photo/remove" && req.method === "POST") {
    need();
    const id = String(body.handle || "").toLowerCase();
    const n = await st.get("aw_nominee", id);
    if (!n || n.claimedBy !== user.id) return fail(403, "Only the person who claimed this page can do that.");
    await st.del("aw_photo", id);
    await st.put("aw_nominee", id, { ...n, hasPhoto: false, photoPublic: false, photoSource: "", photoAt: now() });
    bust();
    return json({ ok: true });
  }

  /* ----- admin ----- */
  if (route.startsWith("/admin")) {
    if (!admin) return fail(user ? 403 : 401, user ? "Not an admin." : "Sign in first.");
    if (route === "/admin/data" && req.method === "GET") {
      const t = await tallies(st);
      const users = await st.list("aw_user");
      const subs = await st.list("aw_sub");
      const auditLog = (await st.list("aw_audit")).slice(0, 100);
      // Supporters per nominee per award (nominator + backers, one per person), counted even while the nominee is pending,
      // so admins can see who is getting nominated more than once.
      const scores = {};
      for (const x of [...t.noms, ...t.backs]) if (x.status !== "rejected") (((scores[x.nomineeId] ||= {})[x.cat]) ||= new Set()).add(x.uid);
      for (const id in scores) for (const c in scores[id]) scores[id][c] = scores[id][c].size;
      return json({
        settings: s, cats: CATS, minBacks: minBacks(env),
        nominees: t.nominees.map(n => ({ ...n, scores: scores[n.id] || {}, photo: n.hasPhoto ? `${BASE}/api/photo/${encodeURIComponent(n.id)}?v=${encodeURIComponent(n.photoAt || "")}` : null })),
        nominations: t.noms, backs: t.backs,
        users: users.map(u => ({ id: u.id, name: u.name, email: u.email, provider: u.provider, banned: !!u.banned, createdAt: u.createdAt, linkedin: u.linkedin, x: u.x })),
        subscribers: subs.length, contacts: (await st.list("aw_contact")).length, sheet: !!(env.SHEET_WEBHOOK_URL && env.SHEET_TOKEN), email: !!env.RESEND_API_KEY, beehiiv: !!(env.BEEHIIV_API_KEY && env.BEEHIIV_PUBLICATION_ID), audit: auditLog,
      });
    }
    if (route === "/admin/export" && req.method === "GET") {
      const what = url.searchParams.get("what");
      let out;
      if (what === "nominations") out = csv((await st.list("aw_nom")).map(x => ({ ...x, category: CAT[x.cat]?.name, flags: (x.flags || []).join("; ") })), ["createdAt", "status", "category", "nomineeId", "relationship", "closed", "why", "nominatorName", "nominatorEmail", "nominatorLinkedin", "nominatorX", "showName", "flags"]);
      else if (what === "nominees") out = csv((await st.list("aw_nominee")).map(n => ({ ...n, linkedin: `https://www.linkedin.com/in/${n.id}` })), ["id", "status", "name", "company", "role", "linkedin", "x", "claimedBy", "createdAt"]);
      else if (what === "backs") out = csv((await st.list("aw_back")).map(x => ({ ...x, category: CAT[x.cat]?.name, flags: (x.flags || []).join("; ") })), ["createdAt", "status", "category", "nomineeId", "backerName", "backerEmail", "note", "flags"]);
      else if (what === "subscribers") out = csv(await st.list("aw_sub"), ["email", "name", "source", "firstAt"]);
      else if (what === "contacts") out = csv((await st.list("aw_contact")).map(c => ({ ...c, linkedin: c.linkedin ? `https://www.linkedin.com/in/${c.linkedin}` : "", x: c.x ? `https://x.com/${c.x}` : "" })), ["email", "name", "linkedin", "x", "nominations", "backs", "lastAction", "lastDetail", "newsletter", "provider", "firstAt", "lastAt"]);
      else return fail(400, "Unknown export.");
      return new Response(out, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="cracked-closers-${what}.csv"`, "cache-control": "no-store" } });
    }
    if (route === "/admin/action" && req.method === "POST") {
      const a = String(body.action || "");
      const id = String(body.id || "");
      const done = async (detail) => { await audit(st, user, a, id, detail); bust(); return json({ ok: true }); };
      if (a === "nominee.status") {
        const n = await st.get("aw_nominee", id); if (!n) return fail(404, "Not found.");
        if (!["approved", "rejected", "pending"].includes(body.status)) return fail(400, "Bad status.");
        await st.put("aw_nominee", id, { ...n, status: body.status, approvedAt: body.status === "approved" ? (n.approvedAt || now()) : n.approvedAt });
        await syncNominees(st, env, ctx, [id]);
        if (body.status === "approved") ctx?.waitUntil?.(notifyApproved(st, env, id));
        return done({ status: body.status });
      }
      if (a === "nominee.edit") {
        const n = await st.get("aw_nominee", id); if (!n) return fail(404, "Not found.");
        const f = body.fields || {};
        const xh = f.x === undefined ? n.x : xHandle(f.x);
        if (xh === null) return fail(400, "Bad X handle.");
        await st.put("aw_nominee", id, { ...n, name: f.name !== undefined ? line(f.name, 80) || n.name : n.name, company: f.company !== undefined ? line(f.company, 80) : n.company, role: f.role !== undefined ? line(f.role, 80) : n.role, x: xh || "", email: f.email !== undefined ? (validEmail(String(f.email).trim().toLowerCase()) ? String(f.email).trim().toLowerCase() : "") : (n.email || "") });
        await syncNominees(st, env, ctx, [id]);
        return done(f);
      }
      if (a === "nom.status" || a === "back.status") {
        const kind = a === "nom.status" ? "aw_nom" : "aw_back";
        const r = await st.get(kind, id); if (!r) return fail(404, "Not found.");
        if (!["approved", "rejected", "flagged"].includes(body.status)) return fail(400, "Bad status.");
        await st.put(kind, id, { ...r, status: body.status });
        await syncNominees(st, env, ctx, [r.nomineeId]);
        return done({ status: body.status });
      }
      if (a === "user.ban") {
        const u = await st.get("aw_user", id); if (!u) return fail(404, "Not found.");
        await st.put("aw_user", id, { ...u, banned: !!body.banned });
        if (body.banned) {
          const noms = (await st.list("aw_nom")).filter(x => x.uid === id).map(x => ({ ...x, status: "rejected" }));
          const backs = (await st.list("aw_back")).filter(x => x.uid === id).map(x => ({ ...x, status: "rejected" }));
          await st.putMany("aw_nom", noms); await st.putMany("aw_back", backs);
          await syncNominees(st, env, ctx, [...noms, ...backs].map(x => x.nomineeId));
        }
        return done({ banned: !!body.banned });
      }
      if (a === "claim.approve" || a === "claim.reject") {
        const n = await st.get("aw_nominee", id); if (!n?.claimRequest) return fail(404, "No claim.");
        if (a === "claim.reject") { const { claimRequest: _c, ...rest } = n; await st.put("aw_nominee", id, rest); return done({}); }
        const cr = n.claimRequest;
        const u = await st.get("aw_user", cr.uid);
        const ph = u?.picture ? await fetchPhoto(u.picture) : null;
        if (ph) await st.put("aw_photo", id, ph);
        const { claimRequest: _c, ...rest } = n;
        await st.put("aw_nominee", id, { ...rest, claimedBy: cr.uid, claimedAt: now(), ...(ph ? { hasPhoto: true, photoPublic: true, photoSource: "linkedin_oidc", photoAt: now() } : {}) });
        return done({ uid: cr.uid, photo: !!ph });
      }
      if (a === "photo.public") {
        const n = await st.get("aw_nominee", id); if (!n) return fail(404, "Not found.");
        await st.put("aw_nominee", id, { ...n, photoPublic: !!body.value });
        return done({ value: !!body.value });
      }
      if (a === "photo.upload") {
        const n = await st.get("aw_nominee", id); if (!n) return fail(404, "Not found.");
        if (!["image/jpeg", "image/png", "image/webp"].includes(body.type) || typeof body.b64 !== "string" || body.b64.length > 700_000) return fail(400, "JPG, PNG or WebP under 500 KB.");
        await st.put("aw_photo", id, { type: body.type, b64: body.b64 });
        await st.put("aw_nominee", id, { ...n, hasPhoto: true, photoSource: "upload", photoAt: now(), photoPublic: !!body.public });
        return done({});
      }
      if (a === "merge") {
        const from = String(body.from || ""), to = String(body.to || "");
        const A = await st.get("aw_nominee", from), B = await st.get("aw_nominee", to);
        if (!A || !B || from === to) return fail(400, "Pick two different nominees.");
        const noms = (await st.list("aw_nom")).filter(x => x.nomineeId === from).map(x => ({ ...x, nomineeId: to }));
        await st.putMany("aw_nom", noms);
        const backs = (await st.list("aw_back")).filter(x => x.nomineeId === from);
        for (const b of backs) {
          const nid = `${b.uid}~${to}~${b.cat}`;
          if (!(await st.get("aw_back", nid))) await st.put("aw_back", nid, { ...b, nomineeId: to });
          await st.del("aw_back", b.id);
        }
        await st.put("aw_nominee", to, { ...B, x: B.x || A.x || "", company: B.company || A.company, role: B.role || A.role });
        await st.del("aw_nominee", from);
        await syncNominees(st, env, ctx, [to]);
        return done({ from, to, moved: noms.length + backs.length });
      }
      if (a === "beehiiv.backfill") {
        if (!env.BEEHIIV_API_KEY || !env.BEEHIIV_PUBLICATION_ID) return fail(400, "Beehiiv isn't set up (BEEHIIV_API_KEY + BEEHIIV_PUBLICATION_ID).");
        let sent = 0;
        for (const r of await st.list("aw_sub")) if (await beehiivAdd(env, r.email, r.source)) sent++;
        await audit(st, user, a, "beehiiv", { sent }); return json({ ok: true, sent });
      }
      if (a === "nominee.og") {
        const n = await st.get("aw_nominee", id); if (!n) return fail(404, "Not found.");
        if (typeof body.b64 !== "string" || body.b64.length > 1_400_000 || !/^[A-Za-z0-9+/=]+$/.test(body.b64)) return fail(400, "PNG under 1 MB.");
        await st.put("aw_og", id, { b64: body.b64 });
        await st.put("aw_nominee", id, { ...n, ogAt: now() });
        return done({});
      }
      if (a === "sheet.backfill") {
        if (!env.SHEET_WEBHOOK_URL || !env.SHEET_TOKEN) return fail(400, "Google Sheet sync isn't set up (SHEET_WEBHOOK_URL + SHEET_TOKEN).");
        const nominees = new Map((await st.list("aw_nominee")).map(n => [n.id, n]));
        const sets = [
          ["nomination", (await st.list("aw_nom")).map(r => sheetRow("nomination", r, nomExtra(nominees.get(r.nomineeId))))],
          ["back", (await st.list("aw_back")).map(r => sheetRow("back", r, nomExtra(nominees.get(r.nomineeId))))],
          ["contact", (await st.list("aw_contact")).map(r => sheetRow("contact", r))],
          ["subscriber", (await st.list("aw_sub")).map(r => sheetRow("subscriber", r))],
        ];
        let sent = 0;
        for (const [type, rows] of sets) for (let i = 0; i < rows.length; i += 200) { if (await sheetPush(env, null, type, rows.slice(i, i + 200).reverse())) sent += Math.min(200, rows.length - i); }
        await audit(st, user, a, "sheet", { sent }); return json({ ok: true, sent });
      }
      if (a === "settings") {
        const next = { ...s };
        if (typeof body.nominationsOpen === "boolean") next.nominationsOpen = body.nominationsOpen;
        if (["live", "frozen", "hidden"].includes(body.leaderboard)) next.leaderboard = body.leaderboard;
        if (["nominations", "judging", "winners"].includes(body.phase)) next.phase = body.phase;
        const saved = await st.get("aw_setting", "main") || {};
        await st.put("aw_setting", "main", { ...DEFAULT_SETTINGS, ...saved, nominationsOpen: next.nominationsOpen, leaderboard: next.leaderboard, phase: next.phase });
        return done({ nominationsOpen: next.nominationsOpen, leaderboard: next.leaderboard, phase: next.phase });
      }
      if (a === "winner") {
        const cat = String(body.cat || "");
        if (!CAT[cat]) return fail(400, "Unknown category.");
        const saved = await st.get("aw_setting", "main") || {};
        const winners = { ...(saved.winners || {}) };
        if (body.nomineeId) { const n = await st.get("aw_nominee", String(body.nomineeId)); if (!n || n.status !== "approved") return fail(400, "Pick an approved nominee."); winners[cat] = n.id; }
        else delete winners[cat];
        await st.put("aw_setting", "main", { ...DEFAULT_SETTINGS, ...saved, winners });
        return done({ cat, nomineeId: body.nomineeId || null });
      }
      return fail(400, "Unknown action.");
    }
  }
  return fail(404, "Not found.");
}

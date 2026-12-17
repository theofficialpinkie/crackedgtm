// Shared helpers for the Cracked Closers pages.
(() => {
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  async function api(path, body) {
    const r = await fetch("/awards/api" + path, body === undefined ? { credentials: "same-origin" } : { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(d.error || "Something went wrong."); e.data = d; throw e; }
    return d;
  }
  const EGG = "M110 18 C160 18 190 100 190 160 C190 215 155 248 110 248 C65 248 30 215 30 160 C30 100 60 18 110 18 Z";
  let n = 0;
  // Full egg. photo: URL from our own /awards/api/photo (never a third-party host).
  function egg({ photo = null, cape = "#e3170a" } = {}) {
    const id = "e" + (++n);
    const ph = photo && photo.startsWith("/awards/api/photo/");
    return `<svg viewBox="0 0 220 260" aria-hidden="true"><defs><clipPath id="${id}"><path d="${EGG}"/></clipPath></defs>
<path d="M60 120 Q20 200 40 250 L180 250 Q200 200 160 120 Z" fill="${esc(cape)}" stroke="#0b0b0f" stroke-width="6" stroke-linejoin="round"/>
<path d="${EGG}" fill="#fffdf4"/>
${ph ? `<image href="${esc(photo)}" x="30" y="18" width="160" height="230" preserveAspectRatio="xMidYMid slice" clip-path="url(#${id})"/>` : `
<path d="M52 112 Q110 92 168 112 L162 140 Q136 128 110 140 Q84 128 58 140 Z" fill="#0b1b4d" stroke="#0b0b0f" stroke-width="5" stroke-linejoin="round"/>
<ellipse cx="84" cy="122" rx="10" ry="7" fill="#fff"/><ellipse cx="136" cy="122" rx="10" ry="7" fill="#fff"/>
<circle cx="86" cy="123" r="4" fill="#0b0b0f"/><circle cx="134" cy="123" r="4" fill="#0b0b0f"/>
<path d="M90 168 Q110 186 130 168" fill="none" stroke="#0b0b0f" stroke-width="5" stroke-linecap="round"/>`}
<path d="M58 52 L76 70 L90 56 L104 78 L118 60 L132 80 L148 62 L162 74" fill="none" stroke="#0b0b0f" stroke-width="5" stroke-linejoin="round" stroke-linecap="round"/>
<path d="${EGG}" fill="none" stroke="#0b0b0f" stroke-width="6"/>
<circle cx="110" cy="222" r="20" fill="#ffd400" stroke="#0b0b0f" stroke-width="5"/>
<path d="M104 211 H116 L110 221 H118 L102 237 L106 225 H100 Z" fill="#e3170a" stroke="#0b0b0f" stroke-width="2.5" stroke-linejoin="round"/></svg>`;
  }
  function miniEgg(name, photo) {
    const id = "m" + (++n);
    const ini = String(name || "?").split(/\s+/).filter(Boolean).map(w => w[0]).join("").slice(0, 2).toUpperCase();
    const ph = photo && photo.startsWith("/awards/api/photo/");
    const E = "M26 3C40 3 49 24 49 38C49 51 39 58 26 58C13 58 3 51 3 38C3 24 12 3 26 3Z";
    return `<svg class="av" viewBox="0 0 52 60" aria-hidden="true"><defs><clipPath id="${id}"><path d="${E}"/></clipPath></defs><path d="${E}" fill="#fffdf4"/>${ph ? `<image href="${esc(photo)}" x="3" y="3" width="46" height="55" preserveAspectRatio="xMidYMid slice" clip-path="url(#${id})"/>` : `<path d="M8 27 Q26 21 44 27 L42 34 Q26 30 10 34 Z" fill="#0b1b4d"/><text x="26" y="50" text-anchor="middle" font-family="Bangers,Impact" font-size="14" fill="#e3170a">${esc(ini)}</text>`}<path d="M12 13 L17 18 L21 14 L25 19 L29 14 L33 19 L38 14" fill="none" stroke="#0b0b0f" stroke-width="2.5" stroke-linejoin="round"/><path d="${E}" fill="none" stroke="#0b0b0f" stroke-width="3"/></svg>`;
  }
  const here = () => location.pathname + location.search;
  const firstProvider = me => me.providers.linkedin ? "linkedin" : me.providers.x ? "x" : me.providers.google ? "google" : "";
  function signinButtons(me, next = here()) {
    const q = "?next=" + encodeURIComponent(next);
    const b = [];
    if (me.providers.linkedin) b.push(`<a class="btn" href="/awards/auth/linkedin${q}">Sign in with LinkedIn</a>`);
    if (me.providers.x) b.push(`<a class="btn alt" href="/awards/auth/x${q}">Sign in with X</a>`);
    if (me.providers.google && !me.providers.linkedin && !me.providers.x) b.push(`<a class="btn alt" href="/awards/auth/google${q}">Sign in with Google</a>`);
    return b.length ? `<div class="signin">${b.join("")}</div>` : `<p class="callout">Sign-in isn't switched on yet. Check back soon.</p>`;
  }
  const STAR = `<svg viewBox="-12 -12 324 324" aria-hidden="true"><polygon points="150,5 178,70 240,25 225,100 295,90 245,145 300,185 230,195 260,265 190,230 170,295 140,235 90,285 90,215 15,235 60,170 5,130 75,110 40,45 110,70" fill="#e3170a" stroke="#0b0b0f" stroke-width="16" stroke-linejoin="round"/></svg>`;
  function header(me, cfg) {
    const el = document.getElementById("bar");
    if (!el) return;
    const open = !cfg || cfg.nominationsOpen;
    const msg = !cfg || cfg.phase === "nominations" ? (open ? "Nominations are open" : "Nominations are closed") : cfg.phase === "judging" ? "The crew is picking winners" : "The 2026 class is in";
    const closes = cfg && cfg.closesAt && open ? "Nominations close " + new Date(Date.parse(cfg.closesAt) - 60e3).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Los_Angeles" }) : null;
    const tick = [msg, closes, "4 awards", "Award show Jan 22", "Winners get a trophy + an omelette made by Khaled", "AEs, SDRs, sales leaders, founders"].filter(Boolean).map(t => `<span>${esc(t)}</span><i aria-hidden="true">✸</i>`).join("");
    const who = me.user
      ? `<details class="acct"><summary>${me.user.picture ? `<img src="${esc(me.user.picture)}" alt="" referrerpolicy="no-referrer">` : `<b>${esc((me.user.name || "?")[0])}</b>`}<span class="sr">Account</span></summary><div class="menu"><div class="nm">${esc(me.user.name || me.user.email)}</div>${me.admin ? `<a href="/awards/admin">Admin</a>` : ""}<a href="/awards/auth/logout">Sign out</a></div></details>`
      : "";
    const cta = open ? `<a class="navcta" href="/awards/nominate">Nominate<span aria-hidden="true"> →</span></a>` : `<a class="navcta" href="/awards/#leaderboard">See the board</a>`;
    el.innerHTML = `
<a class="ticker" href="${open ? "/awards/nominate" : "/awards/#leaderboard"}" aria-label="${esc(msg)}"><div class="track">${tick}${tick}${tick}${tick}</div></a>
<nav class="nav wrap" aria-label="Awards">
  <a class="brand" href="/awards/">${STAR}<span><b>Cracked Closers</b><small>by Cracked GTM</small></span></a>
  <div class="links">${cfg && cfg.phase === "winners" ? `<a href="/awards/#winners">Winners</a>` : ""}<a href="/awards/#categories">Awards</a><a href="/awards/#leaderboard">Leaderboard</a><a href="/awards/#show">Award show</a><a href="/" class="home">Cracked GTM ↗</a></div>
  <div class="right">${who}${cta}</div>
</nav>`;
    if (!/\/awards\/(nominate|admin)/.test(location.pathname) && !document.querySelector(".fab") && open) document.body.insertAdjacentHTML("beforeend", `<a class="btn red fab" href="/awards/nominate">+ Nominate a closer</a>`);
  }
  // Cloudflare Turnstile, only when the Worker has it configured.
  let tsLoad = null;
  function turnstile(me, el) {
    if (!me.turnstileSiteKey || !el) return { token: () => "", reset() {} };
    let tok = "", wid = null;
    tsLoad ||= new Promise((res, rej) => { const s = document.createElement("script"); s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"; s.async = true; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
    tsLoad.then(() => { wid = window.turnstile.render(el, { sitekey: me.turnstileSiteKey, appearance: "interaction-only", callback: t => { tok = t; }, "expired-callback": () => { tok = ""; } }); }).catch(() => { el.textContent = "Bot check couldn't load. Turn off blockers and refresh."; });
    return { token: () => tok, reset: () => { tok = ""; if (wid !== null) window.turnstile.reset(wid); } };
  }
  const SIGNIN_ERR = { expired: "That sign-in link expired. Try again.", failed: "Sign-in didn't go through. Try again.", unavailable: "That sign-in option isn't switched on yet." };
  window.CC = { esc, api, egg, miniEgg, signinButtons, header, turnstile, SIGNIN_ERR, firstProvider,
    boot: async () => { const [me, cfg] = await Promise.all([api("/me"), api("/config")]); header(me, cfg); return { me, cfg }; } };
})();

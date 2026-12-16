# crackedgtm.ai — notes for Claude

Cloudflare Worker (`dry-bird-b050`) + static assets from the repo root. **Every push to `main` deploys to production** (`.github/workflows/deploy.yml`). Work on a branch and open a PR; only merge when asked.

- `index.html` and other root `.html` files: static pages (landing, client proposals). Served as-is.
- `worker/index.js`: routes `/onboarding*`, `/api/*`, password-gated client pages, `/fortune*` and `/awards*` (see `run_worker_first` in `wrangler.jsonc`). Everything else is static.
- Storage: one Durable Object `Store` (SQLite `docs` table keyed by `kind` + `id`). Each feature uses its own kinds.
- Secrets live in the Cloudflare dashboard (`keep_vars: true`). Never commit secrets. This repo is public.
- Files at the repo root are publicly served unless listed in `.assetsignore`. Put docs and notes there.
- Setup docs per feature: `README-onboarding.md`.

## Cracked Closers 2026 awards (`/awards`, branch `awards`, PR #6)

Public awards site for sales people and sales leaders, run by Cracked GTM (Khaled + Priyanka).

**Code**
- `worker/awards/handler.js`: categories (`CATS`), Google + LinkedIn OIDC sign-in, sessions, nominate, back, leaderboard, nominee API, claim-your-egg headshots, newsletter, contacts, admin actions, CSV exports. Data kinds: `aw_user, aw_sess, aw_oauth, aw_nominee, aw_nom, aw_back, aw_photo, aw_sub, aw_contact, aw_setting, aw_audit, aw_rate`.
- `awards/`: `index.html` (landing + leaderboard + newsletter), `nominate.html`, `nominee.html` (served at `/awards/n/<linkedin-slug>`), `admin.html`, shared `awards.css` and `awards.js` (egg SVGs, header, API, Turnstile).

**Product decisions (keep these)**
- Comic-book superhero look: Bangers + Inter, red `#e3170a`, yellow `#ffd400`, navy `#0b1b4d`, black `#0b0b0f`, cream `#fff8e1`, thick black borders, hard drop shadows, halftone dots. Winners become superhero **eggs** (not cards).
- Top bar modeled on Cosign/Webbys: scrolling yellow ticker, red starburst + "Cracked Closers '26 / by Cracked GTM", tabs (Categories, Leaderboard, Rules, Winners when live), Sign in, red "Nominate →".
- Hero has ONE big "Nominate a closer" button. No paste-a-LinkedIn box. Nominating must stay dead simple: 5 required fields (their LinkedIn, name, category, why, relationship + not-self box); everything else optional under "Add more details".
- Categories are plain "X of the Year" names; egg puns live in the badges: Founding AE (Golden Yolk), AE (Hard Boiled), SDR (Scrambler), GTM Engineer (Egghead), Rookie (Fresh Cracked), Sales Manager (Mother Hen), Sales Leader = Head of Sales/VP (The Yolkfather), CRO (Eggsecutive), Founder-Led Sales GOAT (OG Egg). Puns in headings ("Pick your egg", "How it cracks", "No rotten eggs", "The pecking order", "Winners get cracked"); forms and errors stay plain.
- Anti-gaming: sign-in required; one nomination per person per category; self-noms blocked (LinkedIn match, name match vs sign-in, claimed egg); soft flags held for review; new nominees private until admin approves; 2+ backers to show on the board; rate limits; Origin check; Turnstile; `AWARDS_CLOSED=1` kill switch.
- Every nominator/backer email is saved as a contact (`aw_contact`), exportable, optional `CONTACTS_WEBHOOK_URL`. Newsletter only for people who tick the box.
- Headshots only via LinkedIn claim (admin approves) or admin upload; copied into our storage. Never hotlink LinkedIn images. Unclaimed nominees show a plain egg.
- Write copy in Khaled's voice: short, punchy, direct. No corporate filler.

**Testing**: keep a harness that calls `handleAwards` with an in-memory Store (all flows: nominate, self-nom blocks, duplicates, backs, threshold, claims, photos, flags, rate limits, cross-origin, kill switch, frozen board, winners, exports, contacts, ban, merge, OAuth state). Also smoke-test with `npx wrangler dev --local-protocol https` (the Worker redirects http to https).

## Launch checklist (status as of Dec 15, 2026)
- [x] LinkedIn Company Page "Cracked GTM" created (linkedin.com/company/crackedgtm, id 144266281)
- [ ] LinkedIn developer app "Cracked GTM": form filled and tied to the page; Khaled must tick the API terms and click Create app. Then: Products > add "Sign In with LinkedIn using OpenID Connect"; Auth > add redirect URL `https://crackedgtm.ai/awards/auth/linkedin/callback`; copy Client ID.
- [ ] Cloudflare (account Khaled@crackedgtm.ai, confirm it owns worker `dry-bird-b050`): Turnstile > Add widget "Cracked Closers", hostname `crackedgtm.ai`, Managed mode.
- [ ] Worker variables (Settings > Variables and secrets): `AWARDS_ADMIN_EMAILS` (Khaled's + Priyanka's emails), `LINKEDIN_CLIENT_ID`, `TURNSTILE_SITE_KEY`, `AWARDS_SALT` (random). **Secrets Khaled pastes himself**: `LINKEDIN_CLIENT_SECRET`, `TURNSTILE_SECRET`. Optional: Google client ID/secret, `CONTACTS_WEBHOOK_URL`, `NEWSLETTER_WEBHOOK_URL`, `AWARDS_SLACK_WEBHOOK_URL`.
- [ ] Merge PR #6 (deploys). Test sign-in, nominate, admin on production.

## Next up (not built)
- Per-nominee share images (OG PNG 1200×630: egg + name + category) for X/LinkedIn link previews.
- Emails to nominees ("you've been nominated", "you made the shortlist") via Resend.
- Clay webhook for contacts; newsletter tool hookup (ask which tool).
- Nomination deadline date in the ticker once Khaled picks one.

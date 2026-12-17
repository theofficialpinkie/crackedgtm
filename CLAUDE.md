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
- `worker/awards/handler.js`: categories (`CATS`), LinkedIn OIDC + X OAuth2 (PKCE) sign-in (Google only as hidden fallback), sessions, nominate, back, leaderboard, nominee API, claim-your-egg headshots, newsletter, contacts, admin actions, CSV exports. Data kinds: `aw_user, aw_sess, aw_oauth, aw_nominee, aw_nom, aw_back, aw_photo, aw_sub, aw_contact, aw_setting, aw_audit, aw_rate`.
- `awards/`: `index.html` (landing + leaderboard + newsletter), `nominate.html`, `nominee.html` (served at `/awards/n/<linkedin-slug>`), `admin.html`, shared `awards.css` and `awards.js` (egg SVGs, header, API, Turnstile).

**Product decisions (keep these)**
- Comic-book superhero look: Bangers + Inter, red `#e3170a`, yellow `#ffd400`, navy `#0b1b4d`, black `#0b0b0f`, cream `#fff8e1`, thick black borders, hard drop shadows, halftone dots. Winners become superhero **eggs** (not cards).
- Top bar modeled on Cosign/Webbys: scrolling yellow ticker, red starburst + "Cracked Closers '26 / by Cracked GTM", tabs (Categories, Leaderboard, Rules, Winners when live), Sign in, red "Nominate →".
- **No sign-up to nominate or back.** Form is one question per screen, 4 screens, no nav/ticker/boxes (Dec 16, after "form is so much friction" + "way too much on the screen" feedback): their LinkedIn (name guessed from the slug, editable), award (4 tap cards), "Why are you cracking them?" (one line, 8+ chars), your email. Title/company/X optional (admin fills them on approval). No notSelf checkbox (server still blocks self-noms); show-name defaults on; newsletter box (pre-checked) on the email screen. Done screen has See their page + award show RSVP (`AWARDS_SHOW_URL`). Nominator identity = LinkedIn if signed in, else email (`aw_user` id `em:<email>`). Backers: LinkedIn only. Sign-in (LinkedIn/X) is only for admin and claim-your-egg.
- One nominator per nominee per award; later people are told to back them instead.
- Hero has ONE big "Nominate a closer" button. No paste-a-LinkedIn box. Nominating must stay dead simple.
- Four awards only (Dec 16): Founder-Led Sales GOAT (OG Egg), AE of the Year (Hard Boiled), SDR of the Year (Scrambler), Sales Leader of the Year (The Yolkfather; Head of Sales, VP or CRO). Plain "X of the Year" names; egg puns live in the badges. Headings are plain (Dec 16: "home page is hella confusing"): homepage = hero (one plain line + Nominate + 3-step strip), The 4 awards, Leaderboard, The award show (RSVP), collapsed Rules + newsletter. Puns live only in the badges.
- Anti-gaming (no sign-in): one nomination per LinkedIn per award; one back per network per nominee per award; self-noms blocked (LinkedIn match, name match vs sign-in, claimed egg); soft flags held for review; new nominees private until admin approves; 2+ backers to show on the board; rate limits; Origin check; Turnstile; `AWARDS_CLOSED=1` kill switch.
- Every nominator/backer email is saved as a contact (`aw_contact`), exportable, optional `CONTACTS_WEBHOOK_URL`. Newsletter box on the nominate form is pre-checked (Khaled's call, Dec 16, after being told pre-ticked boxes aren't valid consent under GDPR/CASL). Unticking it opts out.
- Headshots only via LinkedIn claim (admin approves) or admin upload; copied into our storage. Never hotlink LinkedIn images. Unclaimed nominees show a plain egg.
- Write copy in Khaled's voice: short, punchy, direct. No corporate filler.

**Testing**: keep a harness that calls `handleAwards` with an in-memory Store (all flows: nominate, self-nom blocks, duplicates, backs, threshold, claims, photos, flags, rate limits, cross-origin, kill switch, frozen board, winners, exports, contacts, ban, merge, OAuth state). Also smoke-test with `npx wrangler dev --local-protocol https` (the Worker redirects http to https).

## Launch checklist (status as of Dec 15, 2026)
- [x] LinkedIn Company Page "Cracked GTM" (linkedin.com/company/crackedgtm, id 144266281): starburst logo, "We place closers." banner, overview.
- [x] LinkedIn app "Cracked GTM" (app 264656577, client ID `86tu8s4eost6m4`): Sign In with LinkedIn (OIDC) added; redirect `https://crackedgtm.ai/awards/auth/linkedin/callback`.
- [x] Turnstile widget "Cracked Closers" for crackedgtm.ai, created in **Khaled@crackedgtm.ai's** Cloudflare account (no Turnstile access in Priyanka's). Site key `0x4AAAAAAGx3Ho2-eCYfMdPv`.
- [x] Worker `dry-bird-b050` lives in **Priyanka@feedz.co's** Cloudflare account. Set: `AWARDS_ADMIN_EMAILS` (khaled@crackedgtm.ai, alameldin.khaled@gmail.com = Khaled's LinkedIn email; add Priyanka), `TURNSTILE_SITE_KEY`, `LINKEDIN_CLIENT_ID`, `AWARDS_SALT` (secret).
- [x] Existing API keys/tokens on the worker converted from plain Variables to Secrets. Rotate OpenAI + Kalpa keys (they were exposed in plain text).
- [ ] X sign-in: create X developer app (OAuth 2.0 confidential client, callback `https://crackedgtm.ai/awards/auth/x/callback`), buy pay-per-use credits, set `X_CLIENT_ID` (var) + `X_CLIENT_SECRET` (secret).
- [x] `LINKEDIN_CLIENT_SECRET` and `TURNSTILE_SECRET` set (LinkedIn admin sign-in tested Dec 15).
- [x] Google Sheet sync live: "Cracked Closers 2026 — Database" (khaled@crackedgtm.ai Drive, id 1TavRf7NPgzj_VAsTB7gqLJ6csCXqJ-P87gGzznv1poY), Apps Script web app from `worker/awards/sheet.gs`; `SHEET_WEBHOOK_URL` + `SHEET_TOKEN` are Secrets. Tested Dec 15.
- [x] PRs #6, #7, #8 merged and live.

## Built Dec 16 (PR awards-followups)
- Sheet rows upsert by ID; admin approve/reject/edit/merge/ban re-syncs that nominee's rows (Nominee status column).
- Emails via Resend on first nominee approval: nominators get a share kit, nominee gets "you've been nominated" if the optional nominee email was given. Needs `RESEND_API_KEY` (secret) + crackedgtm.ai verified in Resend. `EMAIL_FROM`, `EMAIL_REPLY_TO` optional.
- Beehiiv: newsletter opt-ins POST to Beehiiv publication "SuperEmployee's Newsletter" (`BEEHIIV_PUBLICATION_ID` set Dec 16). Site copy calls it the SuperEmployee newsletter. Needs `BEEHIIV_API_KEY` (secret) + `BEEHIIV_PUBLICATION_ID`. Admin > Exports has a backfill button.
- Per-nominee share images: drawn on a canvas in admin.html when you approve/edit a nominee, stored as `aw_og`, served at `/awards/api/og/<slug>.png`; nominee pages get per-nominee og tags via HTMLRewriter. Default `awards/og.png` otherwise.

## Slack (Dec 17)
- `AWARDS_SLACK_WEBHOOK_URL` (secret, Slack incoming webhook) gets: new nominations (with Approve / Decline / LinkedIn buttons when the nominee is pending or flagged), repeat nominations counted as backs, backs, newsletter signups, claims, and a confirmation after each Slack approve/decline.
- Buttons are signed links to `/awards/api/act` (HMAC-ish sha with `AWARDS_SALT`, 14-day expiry). GET shows a confirm page (safe against link previews); the POST approves/declines the nominee and that nomination, emails the nominator, syncs the Sheet, audits as `via: slack`. Share image isn't drawn on Slack approvals (that happens in admin); default og.png is used until edited in admin.

## Next up (not built)
- Clay webhook for contacts.
- Nominations auto-close Dec 31, 2026 11:59pm PT (`NOMINATIONS_CLOSE_AT` overrides; shown in ticker + rules).
- Branding is just "Cracked Closers" (no '26 / 2026 in names). No radiating sunburst rays anywhere (read as Rising Sun flag); use halftone dots + jagged comic starbursts.
- Luma: luma.com/j6k0xpy4 (private/unlisted, asks LinkedIn + X required).
- Award show Fri Jan 22, 2027, in SF + livestream. Winners get a trophy and an omelette made by Khaled (Dec 16 copy; not "golden omelette trophy"). RSVP button uses `AWARDS_SHOW_URL` (Luma link, var).

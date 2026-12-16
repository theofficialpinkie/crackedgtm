# Onboarding Engine (crackedgtm.ai/onboarding)

Private tool for onboarding Cracked GTM clients. The landing page is untouched: the Worker only runs for `/onboarding*` and `/api/*`. Everything else is still served as static files.

## Flow (one screen per client)
1. **Their website**: pulled automatically from the URL (homepage plus pricing, about, customers and product pages).
2. **Customer URLs**: one per line, or pulled from a client's Stripe restricted key.
3. **Team members + buyers**: for each customer, reads their site and finds leaders in Prospeo (1 credit each). You tick the real buyer.
4. **Patterns and ICP**: Claude finds patterns across customers (counted as "x of N" with domains), then builds the ICP with qualification and disqualification criteria.
5. **Leads**: pulls 25 people per click from Prospeo (1 credit), then scores every lead against the ICP with a hook. CSV export.
6. **Onboarding email**: drafted with the Stripe and guide links from Settings.

Extras: more evidence (won/lost calls, kickoff notes, new site copy), backtest, mega prompt, access checklist.

## One-time setup (Cloudflare dashboard > Workers > dry-bird-b050 > Settings > Variables and secrets)
Add these as **Secrets**:

| Name | What |
|---|---|
| `ONBOARDING_PASSWORD` | Shared team password. Required. |
| `ANTHROPIC_API_KEY` | From console.anthropic.com. Builds ICPs, patterns, scores. |
| `PROSPEO_API_KEY` | From app.prospeo.io > API. Team lookup and lead pulls. |

Optional variable `CLAUDE_MODEL` (default `claude-sonnet-5-5`).

Or from a terminal in this repo: `npx wrangler secret put ONBOARDING_PASSWORD` (repeat for each).

Data lives in a Durable Object (SQLite) created automatically on first deploy. No database to set up.

## Local dev
Create `.dev.vars` with `ONBOARDING_PASSWORD=...` (and the API keys if you want live calls), then `npx wrangler dev`.

# Fortune phone (crackedgtm.ai/fortune)

Live, password-protected demo of the Kalpa × Copi fortune phone, ported from `theofficialpinkie/magic-eight-phone`. Brief at `/fortune/brief`. Code in `worker/fortune/`, front-end and brief in `fortune/`.

Secrets (Cloudflare > Workers > dry-bird-b050 > Settings > Variables and secrets):

| Name | What |
|---|---|
| `FORTUNE_PASSWORD` | What viewers type at `/fortune/login`. 10+ characters, different from the admin token. Nothing under /fortune is served until it's set. |
| `FORTUNE_ADMIN_TOKEN` | 24+ random characters. Only `curl -H "Authorization: Bearer <token>" https://crackedgtm.ai/fortune/api/export` returns opted-in contacts. Never give it to viewers. |
| `OPENAI_API_KEY` | Live readings. Optional var `OPENAI_MODEL` (default `gpt-4o-mini`). |
| `KALPA_API_KEY` | Kalpa voice for the web demo and every phone prompt. Get it at kalpalabs.ai/dashboard/keys. Optional: `KALPA_VOICE_ID` (default: Arjun), `KALPA_MODEL` (default: Kalpa's default). Text works without it. |
| `TWILIO_AUTH_TOKEN` | The booth phone. From the Twilio console. Every webhook's signature is checked against it. |

Sessions last 12 hours; `/fortune/logout` revokes. Contacts, logins and phone audio live in the same Durable Object as the onboarding tool (kinds `fortune_session`, `fortune_login`, `fortune_throttle`, `fortune_prompt`, `fortune_media`).

**Booth phone:** point the Twilio SIP domain's incoming-call webhook at `https://crackedgtm.ai/fortune/twilio/incoming` (HTTP POST). Prompts and the reading play in the Kalpa voice (8 kHz WAV), falling back to Twilio's voice if Kalpa errors. Fixed prompts are generated once and cached; warm them (and test the Kalpa key) with:

```
curl -X POST -H "Authorization: Bearer $FORTUNE_ADMIN_TOKEN" https://crackedgtm.ai/fortune/api/voice-check
```

# Cracked Closers 2026 awards (crackedgtm.ai/awards)

Public awards site. People sign in with LinkedIn or Google, nominate someone else, back nominees, and climb a per-category leaderboard. Winners become superhero eggs. Code: `worker/awards/handler.js` (API, sign-in, anti-gaming) and `awards/` (pages). Data lives in the same Durable Object under kinds `aw_*`.

Pages: `/awards/` (landing + live leaderboard + newsletter), `/awards/nominate`, `/awards/n/<linkedin-slug>` (nominee page, back + claim + share), `/awards/admin`.

## Setup (Cloudflare > Workers > dry-bird-b050 > Settings > Variables and secrets)

| Name | What |
|---|---|
| `AWARDS_ADMIN_EMAILS` | Comma-separated emails allowed into `/awards/admin`. Must match the email you sign in with. |
| `LINKEDIN_CLIENT_ID` / `LINKEDIN_CLIENT_SECRET` | linkedin.com/developers > Create app > Products: add **Sign In with LinkedIn using OpenID Connect**. Auth tab > Authorized redirect URL: `https://crackedgtm.ai/awards/auth/linkedin/callback` |
| `X_CLIENT_ID` / `X_CLIENT_SECRET` | developer.x.com > Projects & Apps > your app > User authentication settings: OAuth 2.0, type **Web App (confidential client)**, permissions Read, callback `https://crackedgtm.ai/awards/auth/x/callback`, website `https://crackedgtm.ai`. Keys & tokens tab > OAuth 2.0 Client ID and Client Secret. Needs X API pay-per-use credits (each sign-in is one profile read). X doesn't share emails, so X users type theirs once on the form. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Optional fallback; hidden whenever LinkedIn or X is on.  console.cloud.google.com > APIs & Services > Credentials > OAuth client ID (Web). Redirect URI: `https://crackedgtm.ai/awards/auth/google/callback`. Consent screen scopes: openid, email, profile. |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET` | Cloudflare dashboard > Turnstile > Add widget for crackedgtm.ai. Bot check on every write. Strongly recommended before sharing the link. |
| `AWARDS_SALT` | Any long random string. Used to hash IPs (raw IPs are never stored). |

Optional: `AWARDS_CLOSED=1` (instant kill switch for every write), `AWARDS_MIN_BACKS` (default 2), `NEWSLETTER_WEBHOOK_URL` (POST `{email,name,source}` per new subscriber, e.g. a Zapier/Make hook into Beehiiv or Substack), `AWARDS_SLACK_WEBHOOK_URL` (ping per nomination and claim).

Nothing works until at least one sign-in provider is set. With none, the pages say sign-in isn't on yet.

## How it stays clean
- Sign-in required for every nomination and back. One nomination per person per category, one back per person per nominee per category.
- Self-noms blocked: nominee LinkedIn vs yours, name match against your sign-in name, and anyone who claimed that egg.
- Soft flags (saved but not counted until approved): disposable or unverified email, copy-pasted reasons, same network stuffing one nominee, bursts of backs, brand-new accounts nominating everywhere.
- New nominees stay private until approved in admin. Nominees need 2+ backers to show on the board.
- Rate limits per user and per hashed IP. Writes must come from crackedgtm.ai (Origin check). Turnstile when configured.
- Public responses never include nominator emails, LinkedIns or IP hashes. "What they closed" stays private to admins.

## Claim your egg (headshots)
A nominee signs in with LinkedIn on their page and requests a claim. You approve it in admin (Claims tab shows their LinkedIn photo and whether the name matches). On approval the headshot is copied into our own storage and shown inside their egg; it re-syncs when they sign in again with a new photo. No LinkedIn image URLs are ever served. Admins can also upload a photo per nominee.

## Running the awards
Admin > settings: Nominations open/closed, Leaderboard live/frozen (no counts)/hidden, Phase nominations/judging/winners. Winners tab picks a winner per category; Phase "winners live" shows the winners wall on the landing page. Exports tab: CSVs of nominations (with nominator details), nominees, backs, newsletter subscribers.

## Google Sheet sync (awards)
Every nomination, back, contact and newsletter signup is also pushed to a Google Sheet ("Cracked Closers 2026 — Database").
1. Open the sheet > Extensions > Apps Script. Paste `worker/awards/sheet.gs`. Run `setup()` once: it creates the tabs and logs a random token.
2. Deploy > New deployment > Web app. Execute as: Me. Who has access: Anyone. Authorize. Copy the `/exec` URL.
3. On the worker: `SHEET_WEBHOOK_URL` = that URL, `SHEET_TOKEN` = the logged token (both as Secrets).
4. /awards/admin > Exports > "Send everything to the sheet" to backfill. Tabs (Nominations, Backs, Contacts, Newsletter) are created on first write. Contacts and Newsletter upsert by email.

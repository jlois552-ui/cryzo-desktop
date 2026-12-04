# Cryzo Free model gateway

Separate from the paused website. OpenCode's desktop UI is preserved; its Rust agent, files, terminal and tool approvals remain local. This Convex service handles Google authentication, quotas and streaming from OpenRouter.

## Development and deployment

The whole gateway runs on Convex: Better Auth routes (`/api/auth/*`), the device page (`/device`), `/v1/models`, `/v1/chat/completions` and `/health` are HTTP actions in `convex/http.ts` and `convex/gateway.ts`. There is no separate web host.

Run `bun install`, then `bunx convex dev` from this directory (`bunx convex dev --once` pushes once). Generated bindings are checked in. Deploy production with `bunx convex deploy`.

Set these on the Convex deployment with `bunx convex env set NAME value`:

| Variable | Value |
| --- | --- |
| `SITE_URL` | The deployment's `https://<name>.convex.site` origin |
| `BETTER_AUTH_SECRET` | Random 32 bytes |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google Cloud web OAuth client with redirect URI `${SITE_URL}/api/auth/callback/google` |
| `OPENROUTER_API_KEY` | Owner key from openrouter.ai/settings/keys, set with `.\set-secrets.ps1` (hidden prompt). Give the key a monthly credit limit in OpenRouter: that is the hard cap on spending. |
| `FREE_DAILY_CALLS`, `FREE_MAX_CONCURRENT`, `FREE_REQUESTS_PER_MINUTE` | Optional limits; defaults 100 per user per UTC day, 20 generations at once, 300 requests a minute |

Build the desktop with `CRYZO_GATEWAY_URL` set to the same `SITE_URL`. No Google client secret or OpenRouter key belongs in the desktop bundle.

The development deployment is `moonlit-mosquito-262` in the `cryzo-desktop-models` project. Production is `benevolent-rhinoceros-399`; use `--prod` with Convex CLI and build production desktop updates with `CRYZO_GATEWAY_URL=https://benevolent-rhinoceros-399.convex.site`. Keep Google sign-in (`cryzo-sign-in`) separate from the YouTube Marketing OAuth project (`cryzo-desktop`).

## Behavior

- Better Auth owns accounts, sessions and RFC 8628 device authorization. The user signs in with Google in their browser, confirms the desktop's code, then approves or denies. Device requests expire after ten minutes; polling has a five-second minimum. Desktop tokens stay in the OS credential store.
- The local auth component extends the pinned package's unmodified `baseSchema.ts` with the device plugin table and indexes.
- Eight models are offered, each wired to its own OpenRouter ID (never `openrouter/free`): DeepSeek V4.1 Flash 1017 (the default), GLM-5.3 Flash, MiMo-V2.6-Flash, Hy4 Flash, Beam, Nemotron 3.5 Lightning, Nemotron 3.5 Super VL and Flint. The list mirrors OpenCode's free tier where OpenRouter carries the model. The Nemotrons try OpenRouter's `:free` variant first and fall back to the paid one, since `:free` allows only 1,000 requests a day across the whole account; Flint exists only as `:free`. Clients can't choose providers, other models or plugins.
- Each admitted model step consumes one of the user's daily calls (`FREE_DAILY_CALLS`, default 100, UTC), including failed upstream attempts. Duplicate step IDs cannot invoke the model again. One generation per user at a time; defaults across the account are 20 at once and 300 requests a minute. The gateway's 270-second upstream timeout is shorter than its 330-second quota lease. A model that sends no response within 60 seconds is reported as temporarily unavailable and releases the user's slot; `bunx convex run diagnose:models` reports each model's status, the OpenRouter model that answered and the latency.
- Atomic Convex mutations enforce limits. Quota mutations are internal: only the gateway's HTTP actions can call them, after resolving the Better Auth bearer session. An upstream Retry-After blocks the shared pool temporarily.
- Prompts, tool arguments, credentials and provider bodies are not logged. Model messages and tool schemas are sent to OpenRouter and the model's provider; tools execute locally under native approvals.
- Paid calls are billed to the owner's OpenRouter credit. Free `:free` endpoints (the Nemotron first attempts and Flint) may log prompts or use them to improve the model; the paid models follow their providers' terms on OpenRouter.

## Web search

Set `BRAVE_SEARCH_API_KEY` in the Convex deployment environment. The `/search/web` route uses a Cryzo account token, applies daily user and deployment quotas, and returns up to six Brave result links with snippets. The native engine connects this route to the web search tool. `bun test test/search.test.ts` exercises the provider and error responses with fixtures.

## Marketing

`convex/market/` serves the desktop's Marketing tab under `/market/*`, behind the same Better Auth session as Cryzo Free. The desktop engine forwards these requests with the token from the OS credential store.

- `store.ts`: accounts, groups, posts, deliveries, media and the analytics cache. Every function takes the user resolved by the HTTP layer.
- `lib/providers/`: one module per network (X, LinkedIn, Facebook, Instagram, YouTube, TikTok, Reddit) with its OAuth sign-in, token refresh, profile, Page or account choice, publishing and analytics, called directly over each network's REST API. The flow follows Postiz's integrations; no Postiz code is used.
- `worker.ts` (Node): finishes sign-ins, refreshes tokens ten minutes before expiry, publishes and reads analytics. A post is scheduled with `ctx.scheduler.runAt`. Each network gets one delivery with a 5-minute lease; a dispatch that never reports back becomes `unknown` and is never retried automatically, to avoid duplicate posts. TikTok publishing is confirmed by polling its status.
- `http.ts`: the routes. `POST /market/accounts/connect` returns the network's sign-in URL; the browser comes back to `/market/oauth/<network>/callback`, where a single-use, 10-minute state row identifies the user. `GET /market/providers` lists which networks are set up and which wait on platform approval.

Tokens are sealed with AES-256-GCM (`lib/crypto.ts`, key `MARKET_TOKEN_KEY`) and never returned to clients. Changing the key disconnects every channel. Facebook, Instagram and LinkedIn post as a chosen Page, business account, member or organization; when a sign-in finds exactly one, it is chosen automatically. Facebook, Instagram and LinkedIn (without partner refresh tokens) cannot refresh, so those channels show Reconnect after about 60 days.

Configuration (Convex env), set with `.\set-market-secrets.ps1` (hidden prompts; pass `-Network x` for one network). It generates `MARKET_TOKEN_KEY` on first run and prints the callback URLs to register:

| Network | Env | Callback path |
|---|---|---|
| X | `X_CLIENT_ID`, `X_CLIENT_SECRET` | `/market/oauth/x/callback` |
| LinkedIn | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | `/market/oauth/linkedin/callback` |
| YouTube | `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET` | `/market/oauth/youtube/callback` |
| TikTok | `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | `/market/oauth/tiktok/callback` |
| Facebook, Instagram | `META_APP_ID`, `META_APP_SECRET` | `/market/oauth/facebook/callback`, `/market/oauth/instagram/callback` |
| Reddit | `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET` | `/market/oauth/reddit/callback` |

`MARKET_PENDING` lists networks or features still waiting on platform approval (currently `reddit,linkedin-page,youtube,tiktok`); the desktop shows them as pending, and LinkedIn requests organization scopes only once `linkedin-page` is removed. Platform review status and demo-recording scripts are in `native/MARKET-REVIEW.md`.

Production sets `MARKET_CALLBACK_BASE=https://www.cryzo.me/api/market`. Register that website base plus `/oauth/<network>/callback`, not the deployment-local fallback paths in the table, in production provider portals. The website callback proxy forwards to the production gateway. Its policies are `/privacy`, `/terms` and `/data-deletion` on `https://www.cryzo.me`.

Credentials being present does not establish platform approval or a connected account. `/health` checks gateway configuration only; use authenticated `/market/providers`, the Channels screen, real OAuth returns and permitted read operations for separate verification. See `../../native/MARKET-REVIEW.md` for the current production setup and exact remaining blockers. Never publish a real post during verification without explicit approval for that post.

`bun run test` runs the quota and marketing suites in separate processes: Convex scheduled-function timers from one suite must not run into the other.
## Published apps: sign-in, email and domains

Like ChatGPT Sites, every published app gets sign-in, email and its own-domain support without setup.

- **Sign in with Cryzo** is a small OAuth 2.0 authorization-code provider (`/apps/authorize`, `/apps/token`, `/apps/userinfo`, in `convex/apps/signin.ts`). Each app is a client whose ID is its address and whose secret (`CRYZO_CLIENT_SECRET`) is set on its first publish; only its SHA-256 is stored here. A visitor approves on Cryzo's page, signing in with Google if needed, and the app gets their name, email and an ID that differs on every app. Codes last five minutes and work once; access tokens last ten minutes. PKCE (S256) is checked when the app sends it, and codes only return to the app's own addresses. The starter's "Continue with Google" button uses it with `via=google`, which takes a visitor who isn't signed in to Cryzo straight to Google, so apps get Google sign-in with no setup until they add their own Google keys.
- **Email** for password reset and address confirmation: set `APP_EMAIL_FROM` (for example `noreply@cryzo.dev`) once Cloudflare Email Sending is on for that domain (`npx wrangler email sending enable cryzo.dev`). Each app published after that gets a `send_email` binding limited to that sender. Without it, apps publish without email and don't require confirmation. Sending to any address needs the Workers Paid plan.
- **Custom domains** use Cloudflare for SaaS on the app zone, which is turned on once under the zone's SSL/TLS > Custom Hostnames (usage based: the first 100 hostnames are free). Then run `bunx convex run --prod apps/cloudflare:setupDomains` once: it adds an originless `domains.<app domain>` record and makes it the zone's fallback origin (`APP_DOMAIN_TARGET` overrides the name). The API token also needs three permissions on that zone: DNS Edit (for this one-time record), SSL and Certificates Edit, and Workers Routes Edit. Users CNAME their domain to that target; each domain gets a custom hostname (HTTP validation, so the certificate follows the CNAME) and a Worker route to the app. Up to three per app; the first 100 across the zone are free, then $0.10 a month each.
- **Versions** come from Cloudflare's Worker versions: after each publish the gateway records the version now live (`appVersions`, the last 20), and Restore deploys an earlier one at 100%. The database is never rolled back.
- **Analytics** read the app zone's `httpRequestsAdaptiveGroups` (HTML responses as page views, `visits` as visits) for the app's addresses, up to 30 days. The API token needs Analytics Read on the app zone.
- **Scheduled jobs:** Wrangler's `triggers.crons` (up to 3, checked by `readSchedules`) are set with the Workers schedules API on every publish; an empty list clears them. A private app's gate passes `scheduled` events straight to the app.
- **Sharing:** a private app's gate shows "Sign in with Cryzo"; after the visitor signs in, it asks `POST /apps/access` whether their address was invited (`appInvites`) or they own the app.
- **Buying domains** uses the Cloudflare Registrar API (beta). The domain is registered in Cryzo's account with the user's contact details (never stored), then served by the app's Worker as Workers Custom Domains on its own zone, for both the domain and `www`. The account needs a default payment method and the Domain Registration Agreement accepted in the dashboard, and the API token needs Registrar Domains Edit, Zone Edit (account-wide, to create the zone if registration doesn't) and Workers Routes Edit on all zones. Until Cryzo takes payments, only account IDs in `DOMAIN_BUYERS` (comma-separated) can buy; `DOMAIN_MARGIN_USD` adds Cryzo's margin to Cloudflare's price. Registrations are one year without auto-renew for now.


## Verification

Run `bun test`, `bunx tsc --noEmit`, and `bunx convex dev --once`. Before public access verify Google approval/denial, expired tokens, device-code polling, current model availability, cancellation, quotas and upstream errors. `/health` reports configuration presence, not verified Google or OpenRouter access.

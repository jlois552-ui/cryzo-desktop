# This app

A Cryzo app: a React site with a Cloudflare Worker behind it, a SQLite database (Cloudflare D1) and sign-in (Better Auth). It runs the same way on your computer, on Cryzo's hosting and on your own Cloudflare account.

## Commands

- Cryzo installs the packages when it creates the app, and `preview` waits for that to finish. Run `npm install` with the `shell` tool only when `node_modules` is missing or after adding a package.
- Run the app with the `preview` tool: program `npm`, args `["run", "dev"]`. It starts the site, API and a local database, and shows the app in Cryzo's browser pane as soon as it answers. Never start it with `shell` (it would stop after 120 seconds), and don't open the local address in another browser. Use `preview_logs` to read errors.
- `npm run check` type-checks the site and the Worker.
- `npm run build` writes the publishable app to `dist/`. Run it when the app works, then call the `publish` tool. It checks the app and publishes it privately: only the user can open it, from the card it leaves in the chat. Making it public is the user's choice.

## Where things go

- `src/client/` is the React site. Style with Tailwind classes. `auth.ts` is the sign-in client: `authClient.useSession()`, `authClient.signIn.email(...)`, `authClient.signIn.social({ provider })` with the provider from `/api/sign-in-options`, `authClient.signOut()`. `App.tsx` already has the sign-in screen (Continue with Google, email and password, forgot password) and the `/reset-password` page; keep them when you replace the example.
- `src/worker/index.ts` is the API (Hono). Every route lives under `/api`; any other path serves the site, so client-side routes work on reload.
- `src/worker/db.ts` holds the table types and `database(env)`, a Kysely query builder. Use it for all data access instead of raw `env.DB` calls.
- `src/worker/auth.ts` configures Better Auth. In a route, `await auth(c.env, c.req.raw).api.getSession({ headers: c.req.raw.headers })` returns the signed-in user or `null`.
- `migrations/` holds numbered SQL files. They run automatically, once each, on the first request (locally and when published).
- The notes feature (`/api/notes`, `Notes` in `App.tsx`, `0002_notes.sql`) is an example. Replace it with what the user asked for.

## Adding file uploads

Only add file storage when the app needs uploads (photos, documents, audio, video). Records belong in the database. When it does:

1. Add `"r2_buckets": [{ "binding": "FILES", "bucket_name": "app" }]` to `wrangler.jsonc`, and `FILES?: R2Bucket` to `Env`. Cryzo creates the bucket on the next publish, and `npm run dev` simulates one locally.
2. Serve files through Worker routes under `/api`, never from a public bucket. Check the session first, and store each user's files under a `${session.user.id}/` key prefix.
3. If `env.FILES` is missing, answer 503 with a clear message. That happens when the host has no file storage yet.
4. Limit upload size (for example 10 MB) and save the original file name and type with `put(key, file.stream(), { httpMetadata: { contentType }, customMetadata: { name } })`.
5. When serving, show images inline (not SVG). Send every other file with `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`, so an uploaded HTML file can never run on the app's address.
6. If files need searching or sorting, keep their details (owner, name, size, key) in a database table too.

## Adding scheduled jobs

Only add one when the app must do something on its own at set times (send reminders, a daily digest, clean up old rows). When it does:

1. Add `"triggers": { "crons": ["0 9 * * *"] }` to `wrangler.jsonc`. Times are UTC, written as cron (minute, hour, day of month, month, day of week). An app can have up to 3. Cryzo sets them up on the next publish; removing them there stops them.
2. Put the job in its own function in `src/worker/`, and change the last line of `src/worker/index.ts` to `export default { fetch: app.fetch, scheduled: (controller, env, ctx) => ctx.waitUntil(job(env, controller.cron)) } satisfies ExportedHandler<Env>`.
3. Jobs run on the published app only, with no visitor and no session: they act on every user's data, so filter and limit what they touch, and keep each run short.
4. To try one in `npm run dev`, call the function from a temporary route under `/api` and remove the route afterwards.

## Local and live data

`npm run dev` uses its own database (and file storage, if the app has uploads) on this computer, in `.wrangler/`. The published app has separate live ones. Nothing you run locally can read or change live data, so test freely.

- To test with real data, ask the user to click **Download data** next to the app under **Publish**. It saves a `.sql` file to their Downloads folder. To load it locally, stop the dev server, delete `.wrangler/state`, run `npx wrangler d1 execute DB --local --file=<that file>`, and start `npm run dev` again. The file holds the app's users and their data, so never copy it into the project or publish it.
- Live data changes only through migrations, and each publish is checked against the live database:
  - Publishing is blocked if a migration that already ran live was edited or deleted.
  - A new migration that drops a table or column, or deletes rows, needs the user's confirmation. Prefer adding columns and tables over removing them.

## Rules

- **Changing the database:** add a new file such as `migrations/0003_tasks.sql` and the matching type in `db.ts`. Never edit or delete a migration that may have run; write a new one instead. Use SQLite syntax and end each statement with `;` at the end of a line.
- **Protecting data:** every route that reads or changes a user's data must check the session and filter by `session.user.id`. Never trust a user ID sent from the browser.
- **Secrets:** never put API keys or passwords in files, not even in `.env`, and never ask the user to paste one into the chat. Read them from `env` in the Worker (add each to `Env` in `src/worker/env.d.ts`, optional, so the app still runs without it). Tell the user the exact name to add under **Publish → Secrets** next to the published app. The value goes straight to the app's host and nobody can view it again, including you. Cryzo blocks publishing when it finds a secret in the project.
- **Sign-in** works with no setup once published:
  - **Continue with Google** works on every published app with no setup. Until the app has its own Google keys it goes through Sign in with Cryzo (set up by Cryzo on publish; Cryzo accounts are Google accounts), so Google's screen says Cryzo. Visitors share only their name and email, and their user ID differs on every app. It isn't available in `npm run dev`, where the screen shows only email and password.
  - **Email and password**, with password reset and email confirmation. Published, Cryzo sends the emails and new accounts confirm their address before signing in. In `npm run dev` nothing is emailed: each link is printed to the dev server's log instead (read it with `preview_logs`, lines starting `[email to`).
  - **The app's own Google keys** (only when the user wants Google to show the app's name): add the `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` secrets, and the same button switches to them. The Google OAuth client needs `<app address>/api/auth/callback/google` as a redirect URI, once for each of the app's addresses. Existing users keep their accounts, matched by email.
  - `GET /api/sign-in-options` says which provider the Google button uses (`google`, `cryzo` or `null`), so the screen only shows buttons that work.
- Secrets only exist on the published app. Code that needs one must handle it being missing in `npm run dev`, for example by showing that the feature isn't set up yet.
- **Keep it portable:** stay on Workers-compatible packages (no native Node addons, no filesystem writes) and keep `wrangler.jsonc` as the single source of the app's settings.

## Publishing

Publishing gives the app its own address on cryzo.dev, a database, a file bucket and scheduled jobs if `wrangler.jsonc` declares them, `APP_URL`, `BETTER_AUTH_SECRET`, Sign in with Cryzo (`CRYZO_AUTH_URL`, `CRYZO_CLIENT_ID`, `CRYZO_CLIENT_SECRET`) and email for sign-in (`EMAIL`, `EMAIL_FROM`). The user can add their own domain, or buy one, on the app's page under **Apps → Domains**; the app then answers on both addresses, so build links from the current address, never a hard-coded one. Make sure `npm run build` succeeds first, then call the `publish` tool: it lists anything that blocks publishing, and otherwise publishes the app privately, so only the user can open it. The user makes it public, or publishes it themselves, with Cryzo's Publish button.

## Moving to the user's own setup

When the user wants to run the app on their own accounts:

- A domain bought through Cryzo is registered to the user. To move it to their own registrar, they ask Cryzo support for its transfer code (the Cloudflare Registrar API can't transfer domains out yet).

1. **Their own Cloudflare account:** run `npx wrangler login`, then `npx wrangler d1 create <name>`, and put the printed id in `wrangler.jsonc`. If the app has uploads, run `npx wrangler r2 bucket create <name>` and put that name under `r2_buckets`. Then run `npx wrangler secret put BETTER_AUTH_SECRET` (the user types a new random value), set `APP_URL` under `vars` and run `npm run deploy`. Sign in with Cryzo only works on Cryzo's hosting, so its button disappears. For reset and confirmation emails, onboard a domain with `npx wrangler email sending enable <domain>`, add `"send_email": [{ "name": "EMAIL" }]` to `wrangler.jsonc` and an address on that domain as `EMAIL_FROM` under `vars`. To keep the data, import an export of the Cryzo database with `npx wrangler d1 execute <name> --remote --file=<export.sql>`.
2. **Postgres (for example Neon or Supabase):** change `database()` in `db.ts` to Kysely's Postgres dialect, change `type: "sqlite"` to `"postgres"` in `auth.ts`, and convert the migrations to Postgres syntax.

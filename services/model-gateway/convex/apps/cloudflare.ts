// Publishing to Cloudflare. The desktop sends a manifest of the build output, uploads the files
// straight to Cloudflare with the short-lived upload token from `begin`, then calls `finish`,
// which deploys the Worker, points `<slug>.<app domain>` at it and sets its sign-in secret.
// The Cloudflare API token stays here; the desktop and the app never see it.
import { v } from "convex/values"
import { internal } from "../_generated/api"
import { internalAction, type ActionCtx } from "../_generated/server"
import {
  bucketName,
  GATE_MODULE,
  gateModule,
  hostnameProblem,
  managedSecret,
  MAX_DOMAINS,
  manifestProblem,
  scriptName,
  secretProblem,
  slugProblem,
  STATIC_MODULE,
  viewLink,
  type Manifest,
} from "../lib/apps"
import { sha256 } from "../lib/signin"

const API = "https://api.cloudflare.com/client/v4"

function config() {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID?.trim()
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim()
  const zone = process.env.CLOUDFLARE_ZONE_ID?.trim()
  const domain = process.env.CLOUD_APP_DOMAIN?.trim()
  if (!account || !token || !zone || !domain) throw new Error("Publishing is not set up on the Cryzo cloud yet.")
  return { account, token, zone, domain }
}

/** Calls Cloudflare's API: zone paths as they are, everything else under the account. */
async function cloudflare(path: string, init: RequestInit = {}) {
  const settings = config()
  const response = await fetch(path.startsWith("/zones/") ? `${API}${path}` : `${API}/accounts/${settings.account}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${settings.token}`, ...init.headers },
    signal: AbortSignal.timeout(60_000),
  })
  // Deleting something that is already gone has done what was asked.
  if (response.status === 404 && init.method === "DELETE") return {}
  const body = (await response.json().catch(() => null)) as { success?: boolean; result?: unknown; errors?: { message?: string }[] } | null
  if (!response.ok || !body?.success) throw new Error(`Cloudflare refused the request: ${body?.errors?.[0]?.message ?? response.status}`)
  return body.result as Record<string, unknown>
}

const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body), headers: { "Content-Type": "application/json" } })

type Begun = { jwt: string; buckets: string[][]; upload: string; warning?: string }

const storage = v.object({ database: v.string(), files: v.optional(v.string()) })

export const begin = internalAction({
  // `storage` is checked by `readStorage` at the HTTP boundary.
  args: { user: v.string(), slug: v.string(), manifest: v.any(), storage },
  handler: async (ctx, args): Promise<Begun> => {
    const problem = slugProblem(args.slug) ?? manifestProblem(args.manifest)
    if (problem) throw new Error(problem)
    const settings = config()
    const script = scriptName(args.slug)
    const app = await ctx.runMutation(internal.apps.store.claim, { user: args.user, slug: args.slug, script })
    // Every app gets its own database on first publish, so sign-in and data work without setup.
    if (!app.database) {
      const created = await cloudflare("/d1/database", { method: "POST", ...json({ name: script }) })
      await ctx.runMutation(internal.apps.store.update, { user: args.user, slug: args.slug, database: String(created.uuid) })
    }
    // A file bucket only when the app's settings ask for one, so plain apps don't need R2. If R2
    // can't make one, the app still publishes without file storage and the next publish retries.
    let warning: string | undefined
    if (args.storage.files && !app.bucket) {
      const created = await cloudflare("/r2/buckets", { method: "POST", ...json({ name: bucketName(args.slug) }) }).then(
        () => true,
        // Creating it again after a lost response is fine; the bucket is already there.
        (error: unknown) => error instanceof Error && /already exists/i.test(error.message),
      )
      if (created) await ctx.runMutation(internal.apps.store.update, { user: args.user, slug: args.slug, bucket: bucketName(args.slug) })
      else warning = "Published without file storage, which isn't available yet. File uploads in this app will say they aren't set up."
    }
    const session = await cloudflare(`/workers/scripts/${script}/assets-upload-session`, {
      method: "POST",
      ...json({ manifest: args.manifest as Manifest }),
    })
    return {
      jwt: String(session.jwt),
      buckets: (session.buckets as string[][] | undefined) ?? [],
      upload: `${API}/accounts/${settings.account}/workers/assets/upload?base64=true`,
      ...(warning && { warning }),
    }
  },
})

const routing = v.object({
  not_found_handling: v.union(v.literal("single-page-application"), v.literal("404-page"), v.literal("none")),
  html_handling: v.optional(
    v.union(v.literal("auto-trailing-slash"), v.literal("force-trailing-slash"), v.literal("drop-trailing-slash"), v.literal("none")),
  ),
  run_worker_first: v.optional(v.union(v.boolean(), v.array(v.string()))),
})

export const finish = internalAction({
  args: {
    user: v.string(),
    slug: v.string(),
    jwt: v.string(),
    // Checked by `readModules` and `readAssetRouting` at the HTTP boundary.
    modules: v.array(v.object({ name: v.string(), content: v.string() })),
    routing,
    storage,
    migrations: v.array(v.object({ name: v.string(), hash: v.string() })),
    visibility: v.union(v.literal("private"), v.literal("public")),
  },
  handler: async (ctx, args): Promise<{ url: string; view?: string }> => {
    const settings = config()
    const app = await ctx.runQuery(internal.apps.store.get, { user: args.user, slug: args.slug })
    if (!app?.database) throw new Error("Start publishing again; this app's upload was not found.")
    const hostname = `${args.slug}.${settings.domain}`
    const url = `https://${hostname}`
    const own = args.modules.length > 0 ? args.modules : [{ name: "index.js", content: STATIC_MODULE }]
    const hidden = args.visibility === "private"
    // A private app runs every request through the gate, which then routes it as the app's settings say.
    const modules = hidden
      ? [{ name: GATE_MODULE, content: gateModule({ slug: args.slug, main: args.modules[0]?.name, routing: args.routing }) }, ...own]
      : own
    const viewKey = hidden ? (app.viewKey ?? hex(32)) : app.viewKey
    // Set once Cloudflare Email Sending is set up for this domain; until then apps can't send email.
    const sender = process.env.APP_EMAIL_FROM?.trim()
    const form = new FormData()
    form.append(
      "metadata",
      new Blob(
        [
          JSON.stringify({
            main_module: modules[0]!.name,
            compatibility_date: "2026-11-01",
            compatibility_flags: ["nodejs_compat"],
            assets: { jwt: args.jwt, config: hidden ? { ...args.routing, run_worker_first: true } : args.routing },
            bindings: [
              { type: "assets", name: "ASSETS" },
              { type: "d1", name: args.storage.database, id: app.database },
              ...(app.bucket && args.storage.files ? [{ type: "r2_bucket", name: args.storage.files, bucket_name: app.bucket }] : []),
              { type: "plain_text", name: "APP_URL", text: url },
              // Sign in with Cryzo: the app is a client of Cryzo's sign-in, and its address is the client ID.
              { type: "plain_text", name: "CRYZO_AUTH_URL", text: process.env.SITE_URL! },
              { type: "plain_text", name: "CRYZO_CLIENT_ID", text: args.slug },
              // Password reset and address confirmation emails, from the one sender address set on the gateway.
              ...(sender
                ? [
                    { type: "send_email", name: "EMAIL", allowed_sender_addresses: [sender] },
                    { type: "plain_text", name: "EMAIL_FROM", text: sender },
                  ]
                : []),
            ],
            // Secrets are set once below and must survive every later deploy.
            keep_bindings: ["secret_text"],
          }),
        ],
        { type: "application/json" },
      ),
    )
    for (const module of modules)
      form.append(module.name, new Blob([module.content], { type: "application/javascript+module" }), module.name)
    await cloudflare(`/workers/scripts/${app.script}`, { method: "PUT", body: form })
    // Only the app's own address serves it, not a second workers.dev one.
    await cloudflare(`/workers/scripts/${app.script}/subdomain`, { method: "POST", ...json({ enabled: false, previews_enabled: false }) })
    await cloudflare("/workers/domains", {
      method: "PUT",
      ...json({ environment: "production", hostname, service: app.script, zone_id: settings.zone }),
    })
    if (!app.secret) {
      await cloudflare(`/workers/scripts/${app.script}/secrets`, {
        method: "PUT",
        ...json({ name: "BETTER_AUTH_SECRET", text: hex(32), type: "secret_text" }),
      })
    }
    const signin = app.signinHash ? undefined : hex(32)
    if (signin)
      await cloudflare(`/workers/scripts/${app.script}/secrets`, {
        method: "PUT",
        ...json({ name: "CRYZO_CLIENT_SECRET", text: signin, type: "secret_text" }),
      })
    // Until this lands the gate turns everyone away, so a private app is never briefly open.
    if (hidden)
      await cloudflare(`/workers/scripts/${app.script}/secrets`, {
        method: "PUT",
        ...json({ name: "CRYZO_VIEW_KEY", text: viewKey, type: "secret_text" }),
      })
    // The migrations now run on the live database the first time the new code serves a request.
    await ctx.runMutation(internal.apps.store.update, {
      user: args.user,
      slug: args.slug,
      secret: true,
      url,
      publishedAt: Date.now(),
      migrations: args.migrations,
      visibility: args.visibility,
      viewKey,
      ...(signin && { signinHash: await sha256(signin) }),
    })
    return hidden && viewKey ? { url, view: await viewLink(url, args.slug, viewKey) } : { url }
  },
})

const hex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("")

/** The owner's way into one of their apps: a fresh private link, or the public address. */
export const view = internalAction({
  args: { user: v.string(), slug: v.string() },
  handler: async (ctx, args): Promise<{ url: string; visibility: "private" | "public" }> => {
    const app = await ctx.runQuery(internal.apps.store.get, { user: args.user, slug: args.slug })
    if (!app?.url) throw new Error("This app isn't published.")
    if (app.visibility === "private" && app.viewKey)
      return { url: await viewLink(app.url, args.slug, app.viewKey), visibility: "private" }
    return { url: app.url, visibility: "public" }
  },
})

/** Takes the app offline and deletes its database, freeing the user's app slot. */
export const unpublish = internalAction({
  args: { user: v.string(), slug: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const app = await ctx.runQuery(internal.apps.store.get, { user: args.user, slug: args.slug })
    if (!app) return
    for (const domain of await ctx.runQuery(internal.apps.store.domains, { slug: args.slug })) await detach(domain)
    // `force` also removes the app's address on the app domain.
    await cloudflare(`/workers/scripts/${app.script}?force=true`, { method: "DELETE" })
    if (app.database) await cloudflare(`/d1/database/${app.database}`, { method: "DELETE" })
    if (app.bucket) await deleteBucket(app.bucket)
    await ctx.runMutation(internal.apps.store.remove, args)
  },
})

// App secrets: API keys and the like, stored only as Cloudflare Worker secrets. Values go in and
// are never read back, so neither the desktop, the agent nor this gateway can show them again.

async function published(ctx: ActionCtx, user: string, slug: string) {
  const app = await ctx.runQuery(internal.apps.store.get, { user, slug })
  if (!app?.url) throw new Error("Publish the app first, then add its secrets.")
  return app
}

/** The names of the app's own secrets (not the ones Cryzo manages). */
export const secrets = internalAction({
  args: { user: v.string(), slug: v.string() },
  handler: async (ctx, args): Promise<string[]> => {
    const app = await published(ctx, args.user, args.slug)
    const list = (await cloudflare(`/workers/scripts/${app.script}/secrets`)) as unknown as { name: string }[]
    return list
      .map((secret) => secret.name)
      .filter((name) => !managedSecret(name))
      .sort()
  },
})

/** Adds or replaces a secret. The app restarts with it right away. */
export const setSecret = internalAction({
  args: { user: v.string(), slug: v.string(), name: v.string(), value: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const problem = secretProblem(args.name, args.value)
    if (problem) throw new Error(problem)
    const app = await published(ctx, args.user, args.slug)
    await cloudflare(`/workers/scripts/${app.script}/secrets`, {
      method: "PUT",
      ...json({ name: args.name, text: args.value, type: "secret_text" }),
    })
  },
})

export const deleteSecret = internalAction({
  args: { user: v.string(), slug: v.string(), name: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const problem = secretProblem(args.name)
    if (problem) throw new Error(problem)
    const app = await published(ctx, args.user, args.slug)
    await cloudflare(`/workers/scripts/${app.script}/secrets/${args.name}`, { method: "DELETE" })
  },
})

/** R2 deletes only empty buckets, so the app's files go first. */
async function deleteBucket(name: string) {
  for (;;) {
    const page = await list(`/r2/buckets/${name}/objects?per_page=1000`)
    if (page === undefined) return
    const keys = page.map((object) => object.key)
    if (keys.length === 0) break
    for (let index = 0; index < keys.length; index += 20)
      await Promise.all(
        keys.slice(index, index + 20).map((key) => cloudflare(`/r2/buckets/${name}/objects/${encodeURIComponent(key)}`, { method: "DELETE" })),
      )
  }
  await cloudflare(`/r2/buckets/${name}`, { method: "DELETE" })
}

/** A Cloudflare list result, or undefined when the parent is already gone. */
async function list(path: string) {
  const settings = config()
  const response = await fetch(`${API}/accounts/${settings.account}${path}`, {
    headers: { Authorization: `Bearer ${settings.token}` },
    signal: AbortSignal.timeout(60_000),
  })
  if (response.status === 404) return undefined
  const body = (await response.json().catch(() => null)) as { success?: boolean; result?: { key: string }[]; errors?: { message?: string }[] } | null
  if (!response.ok || !body?.success) throw new Error(`Cloudflare refused the request: ${body?.errors?.[0]?.message ?? response.status}`)
  return body.result ?? []
}

/**
 * A download link for the live database as SQL. Cloudflare cancels an export that isn't polled,
 * so this keeps asking until the file is ready; the link works for an hour.
 */
export const exportData = internalAction({
  args: { user: v.string(), slug: v.string() },
  handler: async (ctx, args): Promise<{ url: string; filename: string }> => {
    const app = await published(ctx, args.user, args.slug)
    if (!app.database) throw new Error("This app has no database yet.")
    let bookmark: string | undefined
    for (let attempt = 0; attempt < 240; attempt++) {
      const result = (await cloudflare(`/d1/database/${app.database}/export`, {
        method: "POST",
        ...json({ output_format: "polling", ...(bookmark && { current_bookmark: bookmark }) }),
      })) as { at_bookmark?: string; status?: string; error?: string; result?: { filename?: string; signed_url?: string } }
      if (result.error) throw new Error(`Cloudflare couldn't export the data: ${result.error}`)
      if (result.result?.signed_url) return { url: result.result.signed_url, filename: result.result.filename ?? `${args.slug}.sql` }
      bookmark = result.at_bookmark ?? bookmark
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    throw new Error("Exporting the data took too long. Try again.")
  },
})

// The user's own domains, like ChatGPT Sites' "Add domain": Cloudflare for SaaS issues the
// certificate once the domain points here, and a Worker route sends its requests to the app.

/** Where users point their domain. It is the zone's fallback origin; see `setupDomains`. */
const target = () => process.env.APP_DOMAIN_TARGET?.trim() || `domains.${config().domain}`

const SSL = { method: "http", type: "dv", settings: { min_tls_version: "1.2" } }

type CustomHostname = {
  status?: string
  verification_errors?: string[]
  ownership_verification?: { name?: string; value?: string }
  ssl?: { status?: string; validation_errors?: { message?: string }[] }
}

type Domain = ReturnType<typeof describe>

/** A domain as the desktop shows it: whether it works yet, and the DNS records it needs. */
function describe(hostname: string, result: CustomHostname) {
  const active = result.status === "active" && result.ssl?.status === "active"
  return {
    hostname,
    status: active ? ("active" as const) : ("pending" as const),
    records: [
      { type: "CNAME", name: hostname, value: target() },
      ...(result.ownership_verification?.name && result.ownership_verification.value && !active
        ? [{ type: "TXT", name: result.ownership_verification.name, value: result.ownership_verification.value }]
        : []),
    ],
    problems: [
      ...(result.verification_errors ?? []),
      ...(result.ssl?.validation_errors ?? []).flatMap((error) => (error.message ? [error.message] : [])),
    ],
  }
}

export const addDomain = internalAction({
  args: { user: v.string(), slug: v.string(), hostname: v.string() },
  handler: async (ctx, args): Promise<Domain> => {
    const settings = config()
    const hostname = args.hostname.trim().toLowerCase().replace(/\.$/, "")
    const problem = hostnameProblem(hostname, settings.domain)
    if (problem) throw new Error(problem)
    const app = await published(ctx, args.user, args.slug)
    const taken = await ctx.runQuery(internal.apps.store.domain, { hostname })
    if (taken) throw new Error(taken.slug === args.slug ? `${hostname} is already added.` : `${hostname} is used by another app.`)
    if ((await ctx.runQuery(internal.apps.store.domains, { slug: args.slug })).length >= MAX_DOMAINS)
      throw new Error(`An app can have up to ${MAX_DOMAINS} domains. Remove one first.`)
    const created = (await cloudflare(`/zones/${settings.zone}/custom_hostnames`, {
      method: "POST",
      ...json({ hostname, ssl: SSL }),
    })) as CustomHostname & { id: string }
    // Without its route the domain would reach no app, so it isn't kept.
    const route = await cloudflare(`/zones/${settings.zone}/workers/routes`, {
      method: "POST",
      ...json({ pattern: `${hostname}/*`, script: app.script }),
    }).catch(async (error: unknown) => {
      await cloudflare(`/zones/${settings.zone}/custom_hostnames/${created.id}`, { method: "DELETE" })
      throw error
    })
    await ctx.runMutation(internal.apps.store.addDomain, {
      user: args.user,
      slug: args.slug,
      hostname,
      hostnameId: created.id,
      routeId: String(route.id),
    })
    return describe(hostname, created)
  },
})

/**
 * The app's domains with their current state from Cloudflare. A domain still waiting on validation
 * is sent back for it: Cloudflare checks a waiting domain less and less often, so one whose
 * DNS records were added hours later could otherwise stay pending long after they're right.
 */
export const domains = internalAction({
  args: { user: v.string(), slug: v.string() },
  handler: async (ctx, args): Promise<Domain[]> => {
    const settings = config()
    await published(ctx, args.user, args.slug)
    const rows = await ctx.runQuery(internal.apps.store.domains, { slug: args.slug })
    return Promise.all(
      rows.map(async (row) => {
        const path = `/zones/${settings.zone}/custom_hostnames/${row.hostnameId}`
        const current = (await cloudflare(path)) as CustomHostname
        // Only while validation is what it waits on: a certificate already issuing would start over.
        const waiting = current.status !== "active" || current.ssl?.status === "pending_validation"
        const result = (
          waiting ? await cloudflare(path, { method: "PATCH", ...json({ ssl: SSL }) }) : current
        ) as CustomHostname
        const domain = describe(row.hostname, result)
        if ((domain.status === "active") !== row.active)
          await ctx.runMutation(internal.apps.store.setDomain, { hostname: row.hostname, active: domain.status === "active" })
        return domain
      }),
    )
  },
})

export const removeDomain = internalAction({
  args: { user: v.string(), slug: v.string(), hostname: v.string() },
  handler: async (ctx, args) => {
    await published(ctx, args.user, args.slug)
    const row = await ctx.runQuery(internal.apps.store.domain, { hostname: args.hostname })
    if (!row || row.slug !== args.slug) return
    await detach(row)
    await ctx.runMutation(internal.apps.store.removeDomain, { hostname: args.hostname })
  },
})

async function detach(domain: { hostnameId: string; routeId?: string }) {
  const settings = config()
  if (domain.routeId) await cloudflare(`/zones/${settings.zone}/workers/routes/${domain.routeId}`, { method: "DELETE" })
  await cloudflare(`/zones/${settings.zone}/custom_hostnames/${domain.hostnameId}`, { method: "DELETE" })
}

/**
 * One-time setup for custom domains on the app zone: an originless, proxied `domains` record for
 * users to point their domains at, made the zone's Cloudflare for SaaS fallback origin. Run with
 * `bunx convex run apps/cloudflare:setupDomains` (add `--prod` for production).
 */
export const setupDomains = internalAction({
  args: {},
  handler: async () => {
    const settings = config()
    const name = target()
    const existing = (await cloudflare(`/zones/${settings.zone}/dns_records?name=${encodeURIComponent(name)}`)) as unknown as unknown[]
    if (existing.length === 0)
      await cloudflare(`/zones/${settings.zone}/dns_records`, {
        method: "POST",
        ...json({ type: "AAAA", name, content: "100::", proxied: true, comment: "Cryzo app custom domains point here" }),
      })
    const fallback = await cloudflare(`/zones/${settings.zone}/custom_hostnames/fallback_origin`, { method: "PUT", ...json({ origin: name }) })
    return { target: name, fallback: fallback.status }
  },
})

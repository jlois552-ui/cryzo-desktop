// Sign in with Cryzo's endpoints: the page a visitor approves on, the code-for-token exchange the
// app's server makes, and the profile it then reads. See lib/signin.ts.
import { v } from "convex/values"
import { internal } from "../_generated/api"
import { httpAction, internalMutation, internalQuery, type ActionCtx } from "../_generated/server"
import { createAuth } from "../auth"
import {
  authorizePage,
  back,
  CODE_SECONDS,
  pkceMatches,
  randomToken,
  readAuthorize,
  redirectAllowed,
  sha256,
  subject,
  TOKEN_SECONDS,
} from "../lib/signin"

const security = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'",
}
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...security, "Content-Type": "application/json" } })
const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { ...security, "Content-Type": "text/html; charset=utf-8" } })
// OAuth's token and user-info errors, in the shape clients expect.
const refuse = (error: string, status = 400) => reply({ error }, status)

/** The app and its addresses, when the request names a real app and returns to one of its addresses. */
async function checked(ctx: ActionCtx, params: URLSearchParams) {
  const request = readAuthorize(params)
  if (typeof request === "string") return request
  const client = await ctx.runQuery(internal.apps.signin.client, { slug: request.slug })
  if (!client) return "This app isn't published on Cryzo."
  if (!redirectAllowed(request.redirect, client.origins)) return "This sign-in link doesn't go back to the app it came from."
  return { ...request, host: new URL(request.redirect).host }
}

export const authorize = httpAction(async (ctx, request) => {
  const result = await checked(ctx, new URL(request.url).searchParams)
  if (typeof result === "string")
    return html(`<!doctype html><meta charset="utf-8"><title>Sign in with Cryzo</title><p style="font:16px system-ui;max-width:400px;margin:20vh auto">${result}</p>`, 400)
  return html(authorizePage(result.host))
})

export const decide = httpAction(async (ctx, request) => {
  // Only Cryzo's own page can approve, so another site can't sign a visitor in behind their back.
  if (request.headers.get("origin") !== new URL(process.env.SITE_URL!).origin || !request.headers.get("content-type")?.startsWith("application/json"))
    return reply({ error: "Open the sign-in link from the app again." }, 403)
  const result = await checked(ctx, new URL(request.url).searchParams)
  if (typeof result === "string") return reply({ error: result }, 400)
  const body = (await request.json().catch(() => null)) as { decision?: unknown } | null
  if (body?.decision === "deny") return reply({ redirect: back(result.redirect, result.state, { error: "access_denied" }) })
  const session = await createAuth(ctx).api.getSession({ headers: request.headers }).catch(() => null)
  if (!session) return reply({ error: "Sign in to continue." }, 401)
  const code = randomToken()
  await ctx.runMutation(internal.apps.signin.issue, {
    kind: "code",
    hash: await sha256(code),
    slug: result.slug,
    user: session.user.id,
    redirect: result.redirect,
    challenge: result.challenge,
    profile: { email: session.user.email, name: session.user.name || session.user.email, image: session.user.image ?? undefined },
    expiresAt: Date.now() + CODE_SECONDS * 1000,
  })
  return reply({ redirect: back(result.redirect, result.state, { code }) })
})

export const token = httpAction(async (ctx, request) => {
  const form = new URLSearchParams(await request.text())
  if (form.get("grant_type") !== "authorization_code") return refuse("unsupported_grant_type")
  const slug = form.get("client_id") ?? ""
  const client = await ctx.runQuery(internal.apps.signin.client, { slug })
  if (!client?.signinHash || (await sha256(form.get("client_secret") ?? "")) !== client.signinHash) return refuse("invalid_client", 401)
  const grant = await ctx.runMutation(internal.apps.signin.redeem, { kind: "code", hash: await sha256(form.get("code") ?? "") })
  if (!grant || grant.slug !== slug || grant.redirect !== form.get("redirect_uri")) return refuse("invalid_grant")
  if (grant.challenge && !(await pkceMatches(form.get("code_verifier") ?? "", grant.challenge))) return refuse("invalid_grant")
  const access = randomToken()
  await ctx.runMutation(internal.apps.signin.issue, {
    kind: "token",
    hash: await sha256(access),
    slug,
    user: grant.user,
    profile: grant.profile,
    expiresAt: Date.now() + TOKEN_SECONDS * 1000,
  })
  return reply({ access_token: access, token_type: "Bearer", expires_in: TOKEN_SECONDS, scope: "profile email" })
})

export const userinfo = httpAction(async (ctx, request) => {
  const authorization = request.headers.get("authorization") ?? ""
  if (!authorization.startsWith("Bearer ")) return refuse("invalid_token", 401)
  const grant = await ctx.runQuery(internal.apps.signin.lookup, { hash: await sha256(authorization.slice(7)) })
  if (!grant) return refuse("invalid_token", 401)
  const sub = await subject(process.env.BETTER_AUTH_SECRET!, grant.slug, grant.user)
  return reply({
    sub,
    // Better Auth's generic OAuth keys a plain OAuth account on `id`, an OpenID one on `sub`.
    id: sub,
    email: grant.profile.email,
    // Cryzo accounts come from Google, which has verified the address.
    email_verified: true,
    name: grant.profile.name,
    ...(grant.profile.image && { picture: grant.profile.image }),
  })
})

/**
 * A private app's gate asks this, with the token from a visitor's Sign in with Cryzo, whether they
 * may open the app: its owner, or someone it invited. The answer names the address they used.
 */
export const access = httpAction(async (ctx, request) => {
  const authorization = request.headers.get("authorization") ?? ""
  if (!authorization.startsWith("Bearer ")) return refuse("invalid_token", 401)
  const grant = await ctx.runQuery(internal.apps.signin.lookup, { hash: await sha256(authorization.slice(7)) })
  if (!grant) return refuse("invalid_token", 401)
  const allowed = await ctx.runQuery(internal.apps.store.allowed, { slug: grant.slug, user: grant.user, email: grant.profile.email })
  return reply({ allowed, email: grant.profile.email })
})

/** A published app as a sign-in client: the addresses it may return to and its secret's hash. */
export const client = internalQuery({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const app = await ctx.db
      .query("cloudApps")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .unique()
    if (!app?.url) return null
    const domains = await ctx.db
      .query("appDomains")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .take(10)
    const bought = await ctx.db
      .query("boughtDomains")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .take(10)
    return {
      signinHash: app.signinHash,
      origins: [
        new URL(app.url).origin,
        ...domains.filter((domain) => domain.active).map((domain) => `https://${domain.hostname}`),
        ...bought.filter((domain) => domain.status === "active").flatMap((domain) => [`https://${domain.domain}`, `https://www.${domain.domain}`]),
      ],
    }
  },
})

const profile = v.object({ email: v.string(), name: v.string(), image: v.optional(v.string()) })

export const issue = internalMutation({
  args: {
    kind: v.union(v.literal("code"), v.literal("token")),
    hash: v.string(),
    slug: v.string(),
    user: v.string(),
    redirect: v.optional(v.string()),
    challenge: v.optional(v.string()),
    profile,
    expiresAt: v.number(),
  },
  handler: async (ctx, args) => {
    // Expired codes and tokens are cleared a few at a time as new ones are made.
    const expired = await ctx.db
      .query("appGrants")
      .withIndex("by_expiry", (q) => q.lt("expiresAt", Date.now()))
      .take(20)
    for (const row of expired) await ctx.db.delete(row._id)
    await ctx.db.insert("appGrants", args)
  },
})

/** Uses up a code: it works once, within its few minutes. */
export const redeem = internalMutation({
  args: { kind: v.literal("code"), hash: v.string() },
  handler: async (ctx, args) => {
    const grant = await ctx.db
      .query("appGrants")
      .withIndex("by_hash", (q) => q.eq("hash", args.hash))
      .unique()
    if (!grant || grant.kind !== args.kind) return null
    await ctx.db.delete(grant._id)
    return grant.expiresAt > Date.now() ? grant : null
  },
})

export const lookup = internalQuery({
  args: { hash: v.string() },
  handler: async (ctx, args) => {
    const grant = await ctx.db
      .query("appGrants")
      .withIndex("by_hash", (q) => q.eq("hash", args.hash))
      .unique()
    return grant?.kind === "token" && grant.expiresAt > Date.now() ? grant : null
  },
})

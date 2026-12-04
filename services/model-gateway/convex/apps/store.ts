// Published app records. The HTTP layer resolves the user; cloudflare.ts deploys.
import { ConvexError, v } from "convex/values"
import { internalMutation, internalQuery } from "../_generated/server"
import { FREE_APPS } from "../lib/apps"

/** Reserves an address for the user, or explains why they can't have it. */
export const claim = internalMutation({
  args: { user: v.string(), slug: v.string(), script: v.string() },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("cloudApps")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .unique()
    if (existing && existing.user !== args.user) throw new Error("That address is taken. Choose another one.")
    if (existing) return existing
    // FREE_APPS on the deployment overrides the plan's limit, as the owner does while Cryzo has one user.
    const limit = Number(process.env.FREE_APPS ?? FREE_APPS)
    const owned = await ctx.db
      .query("cloudApps")
      .withIndex("by_user", (q) => q.eq("user", args.user))
      .take(limit)
    // The code lets the desktop show the user's apps to unpublish one from, not just this text.
    if (owned.length >= limit)
      throw new ConvexError({
        code: "app_limit",
        message:
          limit === 1
            ? `The free plan includes 1 published app. Unpublish ${owned[0].slug} to publish a different one.`
            : `The free plan includes ${limit} published apps. Unpublish one to publish a different one.`,
      })
    const id = await ctx.db.insert("cloudApps", { user: args.user, slug: args.slug, script: args.script, secret: false })
    return (await ctx.db.get(id))!
  },
})

export const update = internalMutation({
  args: {
    user: v.string(),
    slug: v.string(),
    database: v.optional(v.string()),
    bucket: v.optional(v.string()),
    migrations: v.optional(v.array(v.object({ name: v.string(), hash: v.string() }))),
    secret: v.optional(v.boolean()),
    url: v.optional(v.string()),
    publishedAt: v.optional(v.number()),
    visibility: v.optional(v.union(v.literal("private"), v.literal("public"))),
    viewKey: v.optional(v.string()),
    signinHash: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("cloudApps")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .unique()
    if (!row || row.user !== args.user) throw new Error("This app was unpublished while it was being published.")
    const { user: _user, slug: _slug, ...fields } = args
    await ctx.db.patch(row._id, fields)
  },
})

export const get = internalQuery({
  args: { user: v.string(), slug: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("cloudApps")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .unique()
    return row && row.user === args.user ? row : null
  },
})

export const list = internalQuery({
  args: { user: v.string() },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("cloudApps")
      .withIndex("by_user", (q) => q.eq("user", args.user))
      .take(50)
    return rows.map((row) => ({
      slug: row.slug,
      url: row.url ?? null,
      publishedAt: row.publishedAt ?? null,
      visibility: row.visibility ?? "public",
    }))
  },
})

export const remove = internalMutation({
  args: { user: v.string(), slug: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("cloudApps")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .unique()
    if (!row || row.user !== args.user) return
    await ctx.db.delete(row._id)
    const domains = await ctx.db
      .query("appDomains")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .take(50)
    for (const domain of domains) await ctx.db.delete(domain._id)
    // Its versions and invites go with it. Domains it bought stay the user's, and come back when
    // an app is published at this address again.
    const versions = await ctx.db
      .query("appVersions")
      .withIndex("by_slug_and_number", (q) => q.eq("slug", args.slug))
      .take(100)
    const invites = await ctx.db
      .query("appInvites")
      .withIndex("by_slug_and_email", (q) => q.eq("slug", args.slug))
      .take(100)
    for (const row of [...versions, ...invites]) await ctx.db.delete(row._id)
  },
})

export const domains = internalQuery({
  args: { slug: v.string() },
  handler: (ctx, args) =>
    ctx.db
      .query("appDomains")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .take(50),
})

export const domain = internalQuery({
  args: { hostname: v.string() },
  handler: (ctx, args) =>
    ctx.db
      .query("appDomains")
      .withIndex("by_hostname", (q) => q.eq("hostname", args.hostname))
      .unique(),
})

export const addDomain = internalMutation({
  args: { user: v.string(), slug: v.string(), hostname: v.string(), hostnameId: v.string(), routeId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await ctx.db.insert("appDomains", { ...args, active: false })
  },
})

export const setDomain = internalMutation({
  args: { hostname: v.string(), active: v.boolean() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("appDomains")
      .withIndex("by_hostname", (q) => q.eq("hostname", args.hostname))
      .unique()
    if (row) await ctx.db.patch(row._id, { active: args.active })
  },
})

export const removeDomain = internalMutation({
  args: { hostname: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("appDomains")
      .withIndex("by_hostname", (q) => q.eq("hostname", args.hostname))
      .unique()
    if (row) await ctx.db.delete(row._id)
  },
})

// How many earlier publishes an app keeps to go back to.
const KEPT_VERSIONS = 20

export const addVersion = internalMutation({
  args: { user: v.string(), slug: v.string(), versionId: v.string(), visibility: v.union(v.literal("private"), v.literal("public")) },
  handler: async (ctx, args) => {
    const last = await ctx.db
      .query("appVersions")
      .withIndex("by_slug_and_number", (q) => q.eq("slug", args.slug))
      .order("desc")
      .first()
    await ctx.db.insert("appVersions", { ...args, number: (last?.number ?? 0) + 1, publishedAt: Date.now() })
    const old = await ctx.db
      .query("appVersions")
      .withIndex("by_slug_and_number", (q) => q.eq("slug", args.slug))
      .order("desc")
      .collect()
    for (const row of old.slice(KEPT_VERSIONS)) await ctx.db.delete(row._id)
  },
})

export const versions = internalQuery({
  args: { slug: v.string() },
  handler: (ctx, args) =>
    ctx.db
      .query("appVersions")
      .withIndex("by_slug_and_number", (q) => q.eq("slug", args.slug))
      .order("desc")
      .take(KEPT_VERSIONS),
})

const MAX_INVITES = 50

export const invites = internalQuery({
  args: { slug: v.string() },
  handler: async (ctx, args) =>
    (
      await ctx.db
        .query("appInvites")
        .withIndex("by_slug_and_email", (q) => q.eq("slug", args.slug))
        .take(MAX_INVITES)
    ).map((row) => row.email),
})

export const invite = internalMutation({
  args: { slug: v.string(), email: v.string() },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("appInvites")
      .withIndex("by_slug_and_email", (q) => q.eq("slug", args.slug).eq("email", args.email))
      .unique()
    if (existing) return
    const count = (
      await ctx.db
        .query("appInvites")
        .withIndex("by_slug_and_email", (q) => q.eq("slug", args.slug))
        .take(MAX_INVITES)
    ).length
    if (count >= MAX_INVITES) throw new Error(`An app can have up to ${MAX_INVITES} invited people.`)
    await ctx.db.insert("appInvites", args)
  },
})

export const uninvite = internalMutation({
  args: { slug: v.string(), email: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("appInvites")
      .withIndex("by_slug_and_email", (q) => q.eq("slug", args.slug).eq("email", args.email))
      .unique()
    if (row) await ctx.db.delete(row._id)
  },
})

/** Whether the person signed in to Cryzo may open this private app: its owner, or someone invited. */
export const allowed = internalQuery({
  args: { slug: v.string(), user: v.string(), email: v.string() },
  handler: async (ctx, args) => {
    const app = await ctx.db
      .query("cloudApps")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .unique()
    if (!app) return false
    if (app.user === args.user) return true
    const invited = await ctx.db
      .query("appInvites")
      .withIndex("by_slug_and_email", (q) => q.eq("slug", args.slug).eq("email", args.email.toLowerCase()))
      .unique()
    return invited !== null
  },
})

export const boughtDomains = internalQuery({
  args: { slug: v.string() },
  handler: (ctx, args) =>
    ctx.db
      .query("boughtDomains")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .take(20),
})

export const boughtDomain = internalQuery({
  args: { domain: v.string() },
  handler: (ctx, args) =>
    ctx.db
      .query("boughtDomains")
      .withIndex("by_domain", (q) => q.eq("domain", args.domain))
      .unique(),
})

export const saveBoughtDomain = internalMutation({
  args: {
    domain: v.string(),
    user: v.string(),
    slug: v.string(),
    zoneId: v.optional(v.string()),
    status: v.union(v.literal("registering"), v.literal("active"), v.literal("failed")),
    expiresAt: v.optional(v.number()),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("boughtDomains")
      .withIndex("by_domain", (q) => q.eq("domain", args.domain))
      .unique()
    if (row) await ctx.db.patch(row._id, args)
    else await ctx.db.insert("boughtDomains", args)
  },
})

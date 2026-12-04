// Buying a domain for an app, which ChatGPT Sites can't do: Cloudflare Registrar registers it in
// Cryzo's Cloudflare account with the user as the registrant, then the app's Worker serves it and
// its www. The registrant's contact details go straight to the registry and are never stored here.
//
// Registration is charged to Cryzo's card and can't be refunded. Until Cryzo takes payments, only
// the accounts in DOMAIN_BUYERS can buy; everyone else can search and see prices.
import { v } from "convex/values"
import { internal } from "../_generated/api"
import type { Doc } from "../_generated/dataModel"
import { internalAction, internalMutation } from "../_generated/server"
import { attachBought, cloudflare, config, json } from "./cloudflare"
import { domainProblem, priced, type Checked } from "../lib/domains"

const contact = v.object({
  name: v.string(),
  organization: v.optional(v.string()),
  email: v.string(),
  phone: v.string(),
  street: v.string(),
  city: v.string(),
  state: v.string(),
  postalCode: v.string(),
  countryCode: v.string(),
})

/** Whether this account may buy now. Payments replace this check when Cryzo takes them. */
function canBuy(user: string) {
  return (process.env.DOMAIN_BUYERS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .includes(user)
}

const margin = () => Number(process.env.DOMAIN_MARGIN_USD ?? 0) || 0

/** Names like the one asked for, each with whether it can be registered and its yearly price. */
export const search = internalAction({
  args: { user: v.string(), query: v.string() },
  handler: async (_ctx, args) => {
    const query = args.query.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")
    if (query.length < 1 || query.length > 100) throw new Error("Enter a name to search for, like mycoolapp or mycoolapp.com.")
    const found = (await cloudflare(`/registrar/domain-search?q=${encodeURIComponent(query)}&limit=10`)) as unknown
    const names = [...new Set([...(query.includes(".") && !domainProblem(query) ? [query] : []), ...domainNames(found)])].slice(0, 12)
    if (names.length === 0) return { domains: [], canBuy: canBuy(args.user) }
    const checked = (await cloudflare("/registrar/domain-check", { method: "POST", ...json({ domains: names }) })) as unknown
    return { domains: priced(checkedDomains(checked), margin()), canBuy: canBuy(args.user) }
  },
})

export const buy = internalAction({
  args: { user: v.string(), slug: v.string(), domain: v.string(), price: v.string(), contact },
  handler: async (ctx, args): Promise<{ status: string }> => {
    if (!canBuy(args.user)) throw new Error("Buying domains is coming soon. You can connect a domain you already own.")
    const domain = args.domain.trim().toLowerCase()
    const problem = domainProblem(domain)
    if (problem) throw new Error(problem)
    const app = await ctx.runQuery(internal.apps.store.get, { user: args.user, slug: args.slug })
    if (!app?.url) throw new Error("Publish the app first, then buy its domain.")
    if (await ctx.runQuery(internal.apps.store.boughtDomain, { domain })) throw new Error(`${domain} is already bought through Cryzo.`)
    // The price the user agreed to must still be the price, since registration can't be undone.
    const [current] = priced(checkedDomains(await cloudflare("/registrar/domain-check", { method: "POST", ...json({ domains: [domain] }) })), margin())
    if (!current?.available) throw new Error(`${domain} can't be registered${current?.reason ? ` (${current.reason})` : ""}.`)
    if (current.price !== args.price) throw new Error(`The price of ${domain} changed to $${current.price}. Check it and buy again.`)
    await ctx.runMutation(internal.apps.store.saveBoughtDomain, { domain, user: args.user, slug: args.slug, status: "registering" })
    const registrant = {
      email: args.contact.email,
      phone: args.contact.phone,
      postal_info: {
        name: args.contact.name,
        ...(args.contact.organization && { organization: args.contact.organization }),
        address: {
          street: args.contact.street,
          city: args.contact.city,
          state: args.contact.state,
          postal_code: args.contact.postalCode,
          country_code: args.contact.countryCode.toUpperCase(),
        },
      },
    }
    await cloudflare("/registrar/registrations", {
      method: "POST",
      body: JSON.stringify({ domain_name: domain, contacts: { registrant }, privacy_mode: "redaction", auto_renew: false }),
      headers: { "Content-Type": "application/json", Prefer: "respond-async" },
    }).catch(async (error: unknown) => {
      await ctx.runMutation(internal.apps.store.saveBoughtDomain, {
        domain,
        user: args.user,
        slug: args.slug,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    })
    await ctx.scheduler.runAfter(5_000, internal.apps.registrar.settle, { domain, attempt: 0 })
    return { status: "registering" }
  },
})

const SETTLE_ATTEMPTS = 40

/** Follows a registration until it's done, then serves the domain from its app. */
export const settle = internalAction({
  args: { domain: v.string(), attempt: v.number() },
  handler: async (ctx, args): Promise<void> => {
    const row = await ctx.runQuery(internal.apps.store.boughtDomain, { domain: args.domain })
    if (row?.status !== "registering") return
    const status = (await cloudflare(`/registrar/registrations/${args.domain}/registration-status`)) as { state?: string; error?: { message?: string } }
    const fail = (error: string) => ctx.runMutation(internal.apps.store.saveBoughtDomain, { ...fields(row), status: "failed", error })
    if (status.state === "failed" || status.state === "blocked" || status.state === "action_required")
      return void (await fail(status.error?.message ?? `Cloudflare reported the registration as ${status.state}.`))
    if (status.state !== "succeeded") {
      if (args.attempt >= SETTLE_ATTEMPTS) return void (await fail("The registration is taking longer than usual. Contact Cryzo support."))
      await ctx.scheduler.runAfter(15_000, internal.apps.registrar.settle, { domain: args.domain, attempt: args.attempt + 1 })
      return
    }
    const registration = (await cloudflare(`/registrar/registrations/${args.domain}`)) as { context?: { registration?: { expires_at?: string } } }
    const expires = Date.parse(registration.context?.registration?.expires_at ?? "")
    const zoneId = await zoneFor(args.domain)
    const app = await ctx.runQuery(internal.apps.store.get, { user: row.user, slug: row.slug })
    if (app?.url) await attachBought(args.domain, zoneId, app.script)
    await ctx.runMutation(internal.apps.store.saveBoughtDomain, {
      ...fields(row),
      zoneId,
      status: "active",
      ...(Number.isFinite(expires) && { expiresAt: expires }),
    })
  },
})

function fields(row: { domain: string; user: string; slug: string }) {
  return { domain: row.domain, user: row.user, slug: row.slug }
}

/** The domain's zone in Cryzo's account, made if registration didn't make one. */
async function zoneFor(domain: string) {
  const settings = config()
  const zones = (await cloudflare(`/zones?name=${encodeURIComponent(domain)}&account.id=${settings.account}`)) as unknown as { id: string }[]
  if (zones[0]) return zones[0].id
  const created = await cloudflare("/zones", { method: "POST", ...json({ name: domain, account: { id: settings.account }, type: "full" }) })
  return String(created.id)
}

/** The domains an app has bought, for its Domains tab. */
type Bought = { domain: string; status: string; expiresAt: number | null; error: string | null }

export const list = internalAction({
  args: { user: v.string(), slug: v.string() },
  handler: async (ctx, args): Promise<Bought[]> => {
    const app = await ctx.runQuery(internal.apps.store.get, { user: args.user, slug: args.slug })
    if (!app) return []
    const rows: Doc<"boughtDomains">[] = await ctx.runQuery(internal.apps.store.boughtDomains, { slug: args.slug })
    return rows.map((row) => ({
      domain: row.domain,
      status: row.status,
      expiresAt: row.expiresAt ?? null,
      error: row.error ?? null,
    }))
  },
})

/** Clears a failed purchase so the user can try again. Nothing was charged for it. */
export const dismiss = internalMutation({
  args: { user: v.string(), domain: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("boughtDomains")
      .withIndex("by_domain", (q) => q.eq("domain", args.domain))
      .unique()
    if (row && row.user === args.user && row.status === "failed") await ctx.db.delete(row._id)
  },
})

function domainNames(result: unknown): string[] {
  const list = Array.isArray(result) ? result : ((result as { domains?: unknown[] } | null)?.domains ?? [])
  return list.flatMap((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>
    const name = item.name ?? item.domain_name ?? item.domain
    return typeof name === "string" ? [name.toLowerCase()] : []
  })
}

function checkedDomains(result: unknown): Checked[] {
  const list = Array.isArray(result) ? result : ((result as { domains?: unknown[] } | null)?.domains ?? [])
  return list.flatMap((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>
    const name = item.name ?? item.domain_name ?? item.domain
    if (typeof name !== "string") return []
    const pricing = (item.pricing ?? {}) as Record<string, unknown>
    return [
      {
        domain: name.toLowerCase(),
        registrable: item.registrable === true,
        reason: typeof item.reason === "string" ? item.reason : undefined,
        currency: typeof pricing.currency === "string" ? pricing.currency : "USD",
        registration: typeof pricing.registration_cost === "string" ? pricing.registration_cost : undefined,
        renewal: typeof pricing.renewal_cost === "string" ? pricing.renewal_cost : undefined,
      },
    ]
  })
}

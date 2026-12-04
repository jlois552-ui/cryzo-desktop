// YouTube API Services policies on stored tokens and data: revoke on disconnect (III.D.2.c.1) and delete a revoking
// user's data within 30 days (III.D.2.c.2).
import { afterEach, expect, spyOn, test } from "bun:test"
import { convexTest } from "convex-test"
import schema from "../convex/schema"
import { internal } from "../convex/_generated/api"
import { seal } from "../convex/lib/crypto"

const modules = {
  "../convex/market/store.ts": () => import("../convex/market/store"),
  "../convex/market/worker.ts": () => import("../convex/market/worker"),
  "../convex/_generated/server.js": () => import("../convex/_generated/server"),
}

process.env.MARKET_TOKEN_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))

let transport: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined
afterEach(() => {
  transport?.mockRestore()
  transport = undefined
})

const day = 24 * 60 * 60_000
const key = { user: "alice", connectedAccountId: "youtube:1" }

async function setup() {
  const t = convexTest(schema, modules)
  const token = await seal({ access: "access-1", refresh: "refresh-1" })
  const id = await t.run(async (ctx) =>
    ctx.db.insert("marketAccounts", {
      ...key,
      channel: "youtube",
      providerUserId: "1",
      name: "Alu",
      token,
      refreshable: true,
      createdAt: Date.now(),
    }),
  )
  await t.mutation(internal.market.store.saveAnalytics, { ...key, days: 30, data: { metrics: [] } })
  return { t, id }
}

test("disconnecting YouTube revokes the refresh token at Google, then deletes the channel and its data", async () => {
  const { t } = await setup()
  const calls: { url: string; body: string }[] = []
  transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), body: String(init?.body) })
        return new Response("{}", { status: 200 })
      },
      { preconnect: fetch.preconnect },
    ),
  )
  await t.action(internal.market.worker.disconnect, key)
  expect(calls).toEqual([{ url: "https://oauth2.googleapis.com/revoke", body: "token=refresh-1" }])
  expect(await t.query(internal.market.store.account, key)).toBeNull()
  expect(await t.query(internal.market.store.analytics, { ...key, days: 30 })).toBeNull()
})

test("disconnecting still deletes everything when Google refuses the revoke", async () => {
  const { t } = await setup()
  transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => new Response('{"error":"invalid_token"}', { status: 400 }), { preconnect: fetch.preconnect }),
  )
  await t.action(internal.market.worker.disconnect, key)
  expect(await t.query(internal.market.store.account, key)).toBeNull()
})

test("access revoked at Google deletes the reports now and the channel within 30 days", async () => {
  const { t, id } = await setup()
  const healthy = await t.run(async (ctx) =>
    ctx.db.insert("marketAccounts", {
      user: "bob",
      connectedAccountId: "youtube:2",
      channel: "youtube",
      providerUserId: "2",
      name: "Bob",
      token: "sealed",
      refreshable: true,
      createdAt: Date.now() - 60 * day,
    }),
  )
  await t.mutation(internal.market.store.flagReconnect, { accountId: id })
  expect(await t.query(internal.market.store.analytics, { ...key, days: 30 })).toBeNull()
  const first = (await t.run(async (ctx) => ctx.db.get(id)))!.needsReconnectAt!
  await t.mutation(internal.market.store.flagReconnect, { accountId: id })
  expect((await t.run(async (ctx) => ctx.db.get(id)))!.needsReconnectAt).toBe(first)

  await t.mutation(internal.market.store.pruneAnalytics, {})
  expect(await t.run(async (ctx) => ctx.db.get(id))).not.toBeNull()
  await t.run(async (ctx) => ctx.db.patch(id, { needsReconnectAt: Date.now() - 26 * day }))
  await t.mutation(internal.market.store.pruneAnalytics, {})
  expect(await t.run(async (ctx) => ctx.db.get(id))).toBeNull()
  expect(await t.run(async (ctx) => ctx.db.get(healthy))).not.toBeNull()
})

import { beforeEach, expect, test } from "bun:test"
import { convexTest } from "convex-test"
import schema from "../convex/schema"
import { internal } from "../convex/_generated/api"
import { availableModels, inferenceBody, modelIDs, route } from "../convex/lib/models"

const modules = { "../convex/quota.ts": () => import("../convex/quota"), "../convex/_generated/server.js": () => import("../convex/_generated/server") }
beforeEach(() => { delete process.env.FREE_MAX_CONCURRENT; delete process.env.FREE_REQUESTS_PER_MINUTE; delete process.env.FREE_DAILY_CALLS })
function setup() {
  const t = convexTest(schema, modules)
  const actor = (user: string) => ({
    reserve: (step: string) => t.mutation(internal.quota.reserve, { user, step }),
    finish: (step: string, retryAfter?: number) => t.mutation(internal.quota.finish, { user, step, ...(retryAfter === undefined ? {} : { retryAfter }) }),
  })
  return { t, actor, user: actor("alice") }
}
test("catalog lists Cryzo Free's OpenRouter models with DeepSeek V4.1 Flash 1017 first", () => {
  expect(modelIDs[0]).toBe("deepseek/deepseek-v4.1-flash-1017")
  expect(modelIDs).toHaveLength(8)
  expect(availableModels().map((m) => m.id)).toEqual([...modelIDs])
})
test("gateway pins each model and drops client routing and billing options", () => {
  const result = inferenceBody({ model: modelIDs[0], messages: [{ role: "user", content: "hello" }], cryzo_step_id: "msg_fixture", provider: { order: ["paid"] }, models: ["openai/gpt-6"], route: "fallback", plugins: [{ id: "web" }], max_tokens: 9999999, stream: false })
  expect(result.body.stream).toBe(true)
  expect(result.body.max_tokens).toBe(16384)
  expect(result.body.provider).toBeUndefined()
  expect(result.body.plugins).toBeUndefined()
  expect(result.body.route).toBeUndefined()
  expect(result.body.models).toEqual(["deepseek/deepseek-v4.1-flash-1017"])
  expect(() => inferenceBody({ model: "openai/gpt-6" })).toThrow("unsupported free model")
  expect(() => inferenceBody({ model: "openrouter/free" })).toThrow("unsupported free model")
})
test("with the owner's DeepSeek key, DeepSeek V4.1 Flash goes straight to DeepSeek's API", () => {
  const messages = [{ role: "user", content: "hi" }]
  const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }]
  const input = { model: modelIDs[0], messages, cryzo_step_id: "msg_x", tools, reasoning_effort: "high", reasoning: { effort: "high" }, provider: { order: ["paid"] } }
  const direct = inferenceBody(input, true)
  expect(direct.upstream).toBe("deepseek")
  // DeepSeek's own name for V4.1 Flash 1017, and none of OpenRouter's routing or billing fields.
  expect(direct.body).toEqual({ model: "deepseek-flash", messages, stream: true, stream_options: { include_usage: true }, max_tokens: 16384, tools, reasoning_effort: "high" })
  expect(inferenceBody(input, false).upstream).toBe("openrouter")
  expect(inferenceBody({ ...input, model: "z-ai/glm-5.3-flash" }, true).upstream).toBe("openrouter")
})
test("Nemotron tries OpenRouter's free variant first, then the paid one", () => {
  expect(route("nvidia/nemotron-3.5-lightning")).toEqual(["nvidia/nemotron-3.5-lightning:free", "nvidia/nemotron-3.5-lightning"])
  expect(route("recursive/flint-v1.0:free")).toEqual(["recursive/flint-v1.0:free"])
  for (const id of modelIDs) {
    const body = inferenceBody({ model: id, messages: [{ role: "user", content: "hi" }], cryzo_step_id: "msg_x" }).body
    expect(body.models).toEqual(route(id))
    expect(body.model).toBe(route(id)[0])
  }
})
test("duplicate steps cannot invoke the provider again or consume another call", async () => {
  const { user } = setup()
  expect(await user.reserve("msg_one")).toEqual({ remaining: 99 })
  await user.finish("msg_one")
  await expect(user.reserve("msg_one")).rejects.toThrow("duplicate step")
  expect(await user.reserve("msg_two")).toEqual({ remaining: 98 })
})
test("active user and global pool limits are enforced transactionally", async () => {
  process.env.FREE_MAX_CONCURRENT = "2"
  const { t, actor, user } = setup()
  await user.reserve("msg_one")
  await expect(user.reserve("msg_two")).rejects.toThrow("one generation")
  const bob = actor("bob")
  await bob.reserve("msg_three")
  const claire = actor("claire")
  await expect(claire.reserve("msg_four")).rejects.toThrow("free service busy")
  await expect(bob.finish("msg_one")).rejects.toThrow("unknown step")
})
test("100-call daily cap and global retry-after are enforced", async () => {
  const { t, actor, user } = setup()
  await t.run(async (ctx) => { await ctx.db.insert("usage", { user: "alice", day: new Date().toISOString().slice(0, 10), calls: 99 }) })
  expect(await user.reserve("msg_last")).toEqual({ remaining: 0 })
  await user.finish("msg_last", 60)
  await expect(user.reserve("msg_excess")).rejects.toThrow("daily limit")
  const bob = actor("bob")
  await expect(bob.reserve("msg_wait")).rejects.toThrow("free service busy")
})
test("the daily cap follows FREE_DAILY_CALLS", async () => {
  process.env.FREE_DAILY_CALLS = "2"
  const { user } = setup()
  expect(await user.reserve("msg_one")).toEqual({ remaining: 1 })
  await user.finish("msg_one")
  expect(await user.reserve("msg_two")).toEqual({ remaining: 0 })
  await user.finish("msg_two")
  await expect(user.reserve("msg_three")).rejects.toThrow("daily limit")
})

test("web search checks both daily quotas before charging either bucket", async () => {
  const { t } = setup()
  await t.run(async (ctx) => {
    const day = new Date().toISOString().slice(0, 10)
    await ctx.db.insert("searchUsage", { bucket: "user:alice", day, calls: 19 })
    await ctx.db.insert("searchUsage", { bucket: "total", day, calls: 498 })
  })

  expect(await t.mutation(internal.quota.admitSearch, { user: "alice" })).toBe(true)
  expect(await t.mutation(internal.quota.admitSearch, { user: "alice" })).toBe(false)
  expect(await t.mutation(internal.quota.admitSearch, { user: "bob" })).toBe(true)
  expect(await t.mutation(internal.quota.admitSearch, { user: "claire" })).toBe(false)
  expect(await t.run(async (ctx) => (await ctx.db.query("searchUsage").collect()).map((row) => [row.bucket, row.calls]))).toEqual([
    ["user:alice", 20],
    ["total", 500],
    ["user:bob", 1],
  ])
})

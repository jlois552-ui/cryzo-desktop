import { expect, test } from "bun:test"
import { freeTag, isFreeModel, isModelLocked, latestModels, needsPlan, uniqueModels } from "./models"

const model = (provider: string, id: string, release_date: string, family?: string) => ({
  id,
  family,
  release_date,
  provider: { id: provider },
})

test("keeps the newest model of each provider and family", () => {
  expect(
    latestModels([
      model("a", "old", "2026-01-01", "f"),
      model("a", "new", "2026-03-01", "f"),
      model("a", "other", "2026-02-01", "g"),
      model("b", "b-only", "2026-01-01", "f"),
    ]),
  ).toEqual([
    { providerID: "a", modelID: "new" },
    { providerID: "a", modelID: "other" },
    { providerID: "b", modelID: "b-only" },
  ])
})

test("a tie in release date keeps the first model listed", () => {
  expect(
    latestModels([model("a", "first", "2026-01-01", "f"), model("a", "second", "2026-01-01", "f")]),
  ).toEqual([{ providerID: "a", modelID: "first" }])
})

test("groups free models apart from their paid twin", () => {
  const free = { ...model("opencode", "x-free", "2026-01-01", "x"), cost: { input: 0 } }
  const paid = { ...model("opencode", "x", "2026-01-01", "x"), cost: { input: 1 } }

  expect(latestModels([free, paid])).toEqual([
    { providerID: "opencode", modelID: "x-free" },
    { providerID: "opencode", modelID: "x" },
  ])
})

test("uniqueModels keeps the first of each model in order", () => {
  expect(
    uniqueModels([
      { providerID: "a", modelID: "1" },
      { providerID: "b", modelID: "1" },
      { providerID: "a", modelID: "1" },
      { providerID: "a", modelID: "2" },
    ]),
  ).toEqual([
    { providerID: "a", modelID: "1" },
    { providerID: "b", modelID: "1" },
    { providerID: "a", modelID: "2" },
  ])
})


test("Cryzo Free is free to the user without classifying personal NVIDIA keys as sponsored", () => {
  expect(isFreeModel({ provider: { id: "cryzo" }, cost: { input: 0 } })).toBe(true)
  expect(isFreeModel({ provider: { id: "nvidia" }, cost: { input: 0 } })).toBe(false)
  expect(isFreeModel({ provider: { id: "openrouter" } })).toBe(false)
})

test("Cryzo tags plan models Plan and OpenRouter's free models Free, and leaves DeepSeek and Qwen plain", () => {
  const plan = { id: "anthropic/claude-opus-5.5", provider: { id: "cryzo" }, cost: { input: 5 } }
  const allowance = { id: "deepseek/deepseek-v4.1-flash-1214", provider: { id: "cryzo" } }
  const openrouter = { id: "nvidia/nemotron-3-ultra-550b-a55b:free", provider: { id: "cryzo" } }
  expect(needsPlan(plan)).toBe(true)
  expect(needsPlan(allowance)).toBe(false)
  expect(freeTag(allowance)).toBe(false)
  expect(freeTag(openrouter)).toBe(true)
  expect(freeTag(plan)).toBe(false)
  expect(freeTag({ id: "x", provider: { id: "opencode" }, cost: { input: 0 } })).toBe(true)
})

test("Cryzo plan models are locked on free/signed-out plans and unlocked on paid plans", () => {
  const plan = { id: "openai/gpt-6.3-astra", provider: { id: "cryzo" }, cost: { input: 2.5 } }
  const free = { id: "deepseek/deepseek-v4.1-flash-1214", provider: { id: "cryzo" } }
  const byok = { id: "gpt-6.3-astra", provider: { id: "openai" }, cost: { input: 2.5 } }

  expect(isModelLocked(plan, "free")).toBe(true)
  expect(isModelLocked(plan, null)).toBe(true)
  expect(isModelLocked(plan, undefined)).toBe(true)
  expect(isModelLocked(plan, "starter")).toBe(false)
  expect(isModelLocked(plan, "pro")).toBe(false)
  expect(isModelLocked(free, "free")).toBe(false)
  expect(isModelLocked(byok, "free")).toBe(false)
})

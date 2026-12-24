import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { cryzoLimit, GoUpsellState, isChatGPTUsageLimit } from "./usage-exceeded-dialogs"
import { Persistence } from "@/runtime/persistence/schema"

const decode = Schema.decodeUnknownSync(
  Persistence.withInitial(GoUpsellState, {
    go_upsell_last_seen_at: null,
    go_upsell_dont_show: null,
    go_upsell_account_rate_limit_last_seen_at: null,
    go_upsell_account_rate_limit_dont_show: null,
  }),
)

describe("usage exceeded preferences", () => {
  test("defaults unseen prompts", () => {
    expect(decode({})).toEqual({
      go_upsell_last_seen_at: null,
      go_upsell_dont_show: null,
      go_upsell_account_rate_limit_last_seen_at: null,
      go_upsell_account_rate_limit_dont_show: null,
    })
  })

  test("preserves timestamps while recovering malformed siblings", () => {
    expect(
      decode({
        go_upsell_last_seen_at: 123,
        go_upsell_dont_show: "true",
        go_upsell_account_rate_limit_last_seen_at: Infinity,
        go_upsell_account_rate_limit_dont_show: 456,
      }),
    ).toEqual({
      go_upsell_last_seen_at: 123,
      go_upsell_dont_show: null,
      go_upsell_account_rate_limit_last_seen_at: null,
      go_upsell_account_rate_limit_dont_show: 456,
    })
  })
})

describe("Cryzo limits", () => {
  // The engine's wording, in native/engine/src/provider.rs.
  test.each([
    ["You've used this month's 25 Cryzo Free messages. They reset on the 1st (UTC).", "free"],
    ["You've used today's 5 Cryzo Free messages. More arrive in 3 hours.", "free"],
    ["You're out of Cryzo credits. Add more or upgrade in Plan & billing, or pick a free model to keep going.", "credits"],
    ["Claude, GPT, Gemini and Kimi come with any Cryzo plan, from $20 a month.", "model"],
    ["This message has used Cryzo Free's 80 steps. Send a new message to keep going.", undefined],
    ["Rate limit exceeded", undefined],
  ] as const)("%s opens the plans for %s", (message, reason) => {
    expect(cryzoLimit({ type: "provider.rate-limit", message })).toBe(reason)
  })
})

describe("ChatGPT usage limit", () => {
  const message =
    "ChatGPT usage limit reached. Try again after your allowance resets; check ChatGPT Settings → Usage for details."

  test.each([
    [{ type: "provider.rate-limit", message, status: 429 }, true],
    [{ type: "provider.unknown", message }, true],
    [{ type: "provider.rate-limit", message: "Rate limit exceeded", status: 429 }, false],
    [{ type: "provider.rate-limit", message: "ChatGPT usage limit reached" }, false],
  ] as const)("matches %o: %p", (failure, expected) => {
    expect(isChatGPTUsageLimit(failure)).toBe(expected)
  })
})

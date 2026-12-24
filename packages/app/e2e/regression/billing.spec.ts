import { expect, test } from "@playwright/test"
import { T0 } from "../utils/app"
import { openSession } from "../utils/workspace"

test("a message refused for want of credits opens the plans over the chat", async ({ page }) => {
  const sessionID = "ses_cryzo_limit"
  const model = { id: "big-pickle", providerID: "opencode" }

  const view = await openSession(page, {
    name: "CryzoLimit",
    sessions: [{ id: sessionID, agent: "build", model }],
    cryzoBilling: {
      plan: "free",
      credits: 0,
      subscribed: false,
      payments: true,
      referralCode: "ABCDEFGH",
      plans: [
        { id: "free", name: "Free", monthly: 0, credits: 0 },
        { id: "starter", name: "Starter", monthly: 20, credits: 100 },
      ],
      freeMessages: { monthly: 25, daily: 5, usedThisMonth: 25, usedToday: 2 },
    },
    pageMessages: () => ({
      items: [
        { id: "msg_user", type: "user", text: "Refactor the parser", time: { created: T0 } },
        { id: "msg_assistant", type: "assistant", agent: "build", model, content: [], time: { created: T0 + 1 } },
      ],
    }),
  })

  await expect(page.getByRole("button", { name: "Upgrade", exact: true })).toBeVisible()
  await expect(page.getByText("Refactor the parser", { exact: true })).toBeVisible()
  await view.push([
    {
      id: "evt_cryzo_limit",
      created: T0 + 2,
      type: "session.step.failed",
      location: { directory: view.directory },
      durable: { aggregateID: sessionID, seq: 1, version: 1 },
      data: {
        sessionID,
        assistantMessageID: "msg_assistant",
        error: {
          type: "provider.quota",
          message: "You've used this month's 25 Cryzo Free messages. They reset on the 1st (UTC).",
          status: 402,
        },
      },
    },
  ])

  const plans = page.getByRole("dialog", { name: "You've used your free messages" })
  await expect(plans).toContainText("They come back on the 1st")
  await expect(plans.getByRole("button", { name: "Upgrade to Starter" })).toBeEnabled()
})

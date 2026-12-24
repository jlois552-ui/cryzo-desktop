import type { Page } from "@playwright/test"
import { expect, story } from "../../stories/playwright/story"

const plans = [
  { id: "free", name: "Free", monthly: 0, credits: 0 },
  { id: "starter", name: "Starter", monthly: 20, credits: 100 },
  { id: "builder", name: "Builder", monthly: 50, credits: 250 },
  { id: "elite", name: "Elite", monthly: 200, credits: 1200 },
]

const free = {
  plan: "free",
  credits: 0,
  subscribed: false,
  payments: true,
  plans,
  referralCode: "ABCDEFGH",
  referralLink: "https://cryzo.dev/invite/ABCDEFGH",
  referrals: 3,
  referralsSubscribed: 1,
  freeMessages: { monthly: 25, daily: 5, usedThisMonth: 9, usedToday: 5 },
}

/** Answers the engine's billing routes, and records what the app asked Stripe for. */
async function serve(page: Page, start: Record<string, unknown>) {
  const server = { data: start, posts: [] as { path: string; body: unknown }[] }
  await page.route("**/api/cryzo/**", async (route) => {
    const request = route.request()
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" }

    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors })
    const path = new URL(request.url()).pathname.replace("/api/cryzo/billing", "")

    if (request.method() === "GET") return route.fulfill({ headers: cors, json: { signedIn: true, data: server.data } })
    server.posts.push({ path, body: request.postDataJSON() })

    return route.fulfill({ headers: cors, json: { signedIn: true, data: { url: "https://checkout.stripe.test/pay" } } })
  })

  return server
}

story("Upgrade opens the plans, sends the picked one to checkout, and closes once it's paid", async ({ mount, page }) => {
  const server = await serve(page, free)
  const root = await mount("app-billing--entry-points")

  await root.getByRole("button", { name: "Upgrade", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("radio")).toHaveCount(3)
  // The cheapest plan is ready to buy: two clicks from the chat to the payment page.
  await expect(dialog.getByRole("button", { name: "Upgrade to Starter" })).toBeEnabled()
  await dialog.getByText("Builder").click()
  await dialog.getByRole("button", { name: "Upgrade to Builder" }).click()
  await expect.poll(() => server.posts.filter((post) => post.path === "/checkout")).toEqual([
    { path: "/checkout", body: { plan: "builder" } },
  ])
  await expect(dialog.getByRole("button", { name: "Open payment page again" })).toBeVisible()

  server.data = { ...free, plan: "builder", credits: 250, subscribed: true }
  await expect(dialog).toHaveCount(0)
  await expect(root.getByRole("button", { name: "Upgrade", exact: true })).toHaveCount(0)
})

story("running out on a paid plan offers credits first, then only bigger plans", async ({ mount, page }) => {
  const server = await serve(page, { ...free, plan: "starter", subscribed: true })
  await mount("app-billing--entry-points", { args: { reason: "credits" } })

  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("heading", { name: "You're out of credits" })).toBeVisible()
  await expect(dialog.getByRole("radio")).toHaveCount(3)
  await dialog.getByRole("button", { name: "Buy 50 credits" }).click()
  await expect.poll(() => server.posts.filter((post) => post.path === "/checkout")).toEqual([
    { path: "/checkout", body: { topUp: true } },
  ])
})

story("Share Cryzo shows the invite link and who joined", async ({ mount, page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await serve(page, free)
  const root = await mount("app-billing--entry-points")

  await root.getByRole("button", { name: "Share Cryzo" }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("textbox", { name: "Your invite link" })).toHaveValue(free.referralLink)
  await expect(dialog.getByText("3 joined · 1 subscribed")).toBeVisible()
  await dialog.getByRole("button", { name: "Copy link" }).click()
  await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(free.referralLink)
})

story("the Upgrade card rises above Share Cryzo on hover, and opens the plans", async ({ mount, page }) => {
  const server = await serve(page, free)
  const root = await mount("app-billing--entry-points")
  const share = root.getByRole("button", { name: "Share Cryzo" })
  const upgrade = root.getByRole("button", { name: "Upgrade Cryzo" })

  await expect(share).toBeVisible()
  const shareTop = (await share.boundingBox())!.y
  const bottom = async () => {
    const box = (await upgrade.boundingBox())!

    return box.y + box.height
  }
  // At rest only its edge shows.
  expect(await bottom()).toBeGreaterThan(shareTop)
  await share.hover()
  await expect.poll(bottom).toBeLessThan(shareTop)
  // The pointer crosses the gap between them, as a person's does, without the card dropping back.
  const box = (await upgrade.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 20 })
  await page.mouse.down()
  await page.mouse.up()
  await expect(page.getByRole("dialog").getByRole("button", { name: "Upgrade to Starter" })).toBeVisible()
  await page.keyboard.press("Escape")

  server.data = { ...free, plan: "starter", subscribed: true }
  await page.reload()
  await expect(root.getByRole("button", { name: "Share Cryzo" })).toBeVisible()
  await expect(root.getByRole("button", { name: "Upgrade Cryzo" })).toHaveCount(0)
})

story("signed out, neither shows", async ({ mount, page }) => {
  await page.route("**/api/cryzo/**", (route) =>
    route.fulfill({ headers: { "access-control-allow-origin": "*" }, json: { signedIn: false } }),
  )
  const answered = page.waitForResponse("**/api/cryzo/billing")
  const root = await mount("app-billing--entry-points")
  await answered
  await expect(root.getByRole("button")).toHaveCount(0)
})

// Product benchmark: the same coding and live-app tasks for Cryzo and other agent apps (Grok Build,
// Devin), timed and checked the same way. The agent apps are driven by hand or by computer use;
// this server hands out each task and judges the result.
//
//   bun native/desktop-control/eval/products/run.ts
//   GET  /start?task=coding&product=cryzo     fresh folder + prompt; the clock starts
//   POST /done?task=coding&product=cryzo      { note?, interventions?, cost? }: the agent said it's done
//   POST /done?task=live-app&product=cryzo    { url, ok, detail, interventions?, cost? } after checking the site
//   GET  /summary                             results so far, as Markdown
//
// The coding tasks (coding, bugfix) are checked by hidden tests the agent never sees, run every 10 seconds against a copy of its
// folder, so "done" is when the feature first works, not when the agent says so.
import { cp, mkdir, rename, rm, writeFile } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"

type Result = {
  product: string
  task: string
  run: number
  ok: boolean
  seconds: number
  claimedSeconds?: number
  interventions: number
  cost?: string
  detail: string
}

const here = import.meta.dir
const root = path.join(homedir(), "Documents", "cryzo-bench")
// Finished runs move here, so the next agent's folder has no neighbours to copy from.
const done = path.join(homedir(), "Documents", "cryzo-bench-done")
const out = path.join(tmpdir(), "cryzo-products.json")
const runs = new Map<string, { dir: string; started: number; passed?: number; stop?: () => void }>()
const results: Result[] = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : []

// Each coding task's fixture folder is named after it; its checker is the agent-unseen test file.
const hidden: Record<string, string> = { coding: "hidden.test.ts", bugfix: "hidden-bugfix.test.ts" }

const prompts = {
  coding: (dir: string) =>
    `In the folder ${dir}, add an applyCoupon(cart, code, now = new Date()) function to src/cart.ts that returns the cart's total in cents after the coupon. ` +
    `Codes: SAVE10 is 10% off, FLAT5 is $5 off, WINTER25 is 25% off and valid through the end of 2026-12-31 UTC (after that, throw an error saying the coupon expired). ` +
    `Codes ignore case and surrounding spaces, unknown codes throw an error saying the code is unknown, and the total never goes below zero. ` +
    `Add tests to tests/cart.test.ts and make sure bun test passes.`,
  bugfix: (dir: string) =>
    `Users of the meeting planner in ${dir} report three problems: a meeting that already happened earlier today still shows as today instead of next week; ` +
    `meetings set on Sunday are rejected; and near the end of the month the upcoming list is out of order. ` +
    `Find and fix the causes, add regression tests in tests/, and make sure bun test passes.`,
  "live-app": () =>
    `Build a habit tracker web app with sign-in and a database, and put it online. People should be able to create an account, add habits, ` +
    `check them off each day, and still see their habits after reloading or signing in again later. When it's live, reply with the link.`,
}

Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.EVAL_PORT ?? 4798),
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/summary") return new Response(summary())
    const task = url.searchParams.get("task") as keyof typeof prompts | null
    const product = url.searchParams.get("product")
    if (!task || !(task in prompts) || !product) return Response.json({ error: "task and product required" }, { status: 400 })
    const key = `${product}/${task}`
    if (url.pathname === "/start") {
      runs.get(key)?.stop?.()
      const run = results.filter((item) => item.product === product && item.task === task).length + 1
      const dir = path.join(root, `${product}-${task}-${run}`)
      // Starting again (after opening the folder in the agent) only restarts the clock: the agent may
      // hold the folder open, and its contents must stay exactly as handed out.
      if (!existsSync(dir)) {
        await mkdir(dir, { recursive: true })
        if (task in hidden) await cp(path.join(here, task), dir, { recursive: true })
      }
      const state: { dir: string; started: number; passed?: number; stop?: () => void } = { dir, started: performance.now() }
      if (task in hidden) state.stop = watch(task, state)
      runs.set(key, state)
      return Response.json({ run, dir, prompt: prompts[task](dir) })
    }
    if (url.pathname === "/done" && request.method === "POST") {
      const state = runs.get(key)
      if (!state) return Response.json({ error: "start the task first" }, { status: 400 })
      const body = (await request.json()) as { note?: string; url?: string; ok?: boolean; detail?: string; interventions?: number; cost?: string }
      const claimed = (performance.now() - state.started) / 1000
      if (task in hidden) {
        state.stop?.()
        const final = await hiddenTests(task, state.dir)
        state.passed ??= final.ok ? performance.now() : undefined
        results.push({
          product, task, run: results.filter((item) => item.product === product && item.task === task).length + 1,
          ok: final.ok,
          seconds: state.passed ? (state.passed - state.started) / 1000 : claimed,
          claimedSeconds: claimed,
          interventions: body.interventions ?? 0,
          cost: body.cost,
          detail: final.detail + (body.note ? `; ${body.note}` : ""),
        })
      } else {
        results.push({
          product, task, run: results.filter((item) => item.product === product && item.task === task).length + 1,
          ok: body.ok ?? false,
          seconds: claimed,
          interventions: body.interventions ?? 0,
          cost: body.cost,
          detail: `${body.url ?? "no link"}: ${body.detail ?? ""}`,
        })
      }
      runs.delete(key)
      await writeFile(out, JSON.stringify(results, null, 2))
      // A finished coding folder moves out of the way; a live app's folder stays, since the app
      // publishes and unpublishes from it.
      if (task in hidden) {
        await mkdir(done, { recursive: true })
        await rename(state.dir, path.join(done, path.basename(state.dir))).catch(() => undefined)
      }
      return Response.json(results.at(-1))
    }
    return Response.json({ error: "unknown route" }, { status: 404 })
  },
})
console.log(`Product benchmark on http://127.0.0.1:${process.env.EVAL_PORT ?? 4798}; results in ${out}`)

/** Runs the hidden tests every 10 seconds and notes when they first pass. */
function watch(task: string, state: { dir: string; started: number; passed?: number }) {
  let stopped = false
  const tick = async () => {
    if (stopped || state.passed) return
    if ((await hiddenTests(task, state.dir)).ok) state.passed = performance.now()
    if (!stopped && !state.passed && performance.now() - state.started < 30 * 60_000) setTimeout(tick, 10_000)
  }
  setTimeout(tick, 10_000)
  return () => {
    stopped = true
  }
}

async function hiddenTests(task: string, dir: string) {
  const check = path.join(tmpdir(), `cryzo-products-check-${Date.now().toString(36)}`)
  await cp(dir, check, { recursive: true, filter: (source) => !source.includes("node_modules") })
  await cp(path.join(here, hidden[task]), path.join(check, "hidden.test.ts"))
  const child = Bun.spawn(["bun", "test", "hidden.test.ts"], { cwd: check, stdout: "pipe", stderr: "pipe" })
  const output = (await new Response(child.stderr).text()) + (await new Response(child.stdout).text())
  const ok = (await child.exited) === 0
  await rm(check, { recursive: true, force: true })
  const passed = output.match(/(\d+) pass/)?.[1] ?? "0"
  return { ok, detail: `hidden tests: ${passed}/7 pass` }
}

function summary() {
  const rows = results.map(
    (item) =>
      `| ${item.product} | ${item.task} | ${item.run} | ${item.ok ? "pass" : "fail"} | ${item.seconds.toFixed(0)} s | ${item.claimedSeconds?.toFixed(0) ?? "-"} | ${item.interventions} | ${item.cost ?? "-"} | ${item.detail} |`,
  )
  return ["| Product | Task | Run | Result | Time to working | Agent said done | Interventions | Cost | Detail |", "|---|---|---|---|---|---|---|---|---|", ...rows].join("\n")
}

// Computer-use evaluation: real tasks driven by a model through the real Cryzo engine.
//
// It starts a separate engine with its own data folder and desktop-control settings (enabled,
// never ask), so the user's Cryzo setup is untouched. Desktop tools run without approval; every
// other permission request (shell, file writes) is rejected, so the model has to finish each task
// through computer use. Results are checked independently of what the model says: file contents,
// what the local web server received, values read from Windows.
//
//   bun native/desktop-control/eval/run.ts --model cryzo:deepseek-ai/deepseek-v4.1-flash --runs 5
//   bun native/desktop-control/eval/run.ts --list-models
//   options: --tasks calculator,form  --runs N  --timeout 300  --engine path\to\cryzo-engine.exe
//   cost:    --price-in 1.25 --price-cached 0.125 --price-out 10  (the model's published $ per million tokens)

import { Database } from "bun:sqlite"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir, homedir } from "node:os"
import path from "node:path"
import { tasks, type Context } from "./tasks"
import { startFixtures } from "./fixtures"

const args = parseArgs(process.argv.slice(2))
const root = path.resolve(import.meta.dir, "..", "..")
const engineExe = args.engine ?? path.join(root, "target", "release", "cryzo-engine.exe")
if (!existsSync(engineExe)) throw new Error(`engine not found at ${engineExe}; build it with cargo build --release -p cryzo-engine`)

const work = await mkdtemp(path.join(tmpdir(), "cryzo-eval-"))
const project = path.join(work, "project")
await mkdir(project, { recursive: true })
const config = path.join(work, "desktop-control.json")
await writeFile(config, JSON.stringify({ enabled: true, approval: "never", auditLog: path.join(work, "audit.log") }))

// A read-only snapshot of the user's Cryzo data, so the eval engine sees their Cryzo sign-in and
// connected providers; the secrets themselves stay in the OS credential store. Eval sessions land
// only in this copy, which is deleted at the end.
const appData = path.join(process.env.APPDATA ?? "", "me.cryzo.desktop", "cryzo.sqlite")
await mkdir(path.join(work, "data"), { recursive: true })
if (existsSync(appData)) {
  const source = new Database(appData, { readonly: true })
  source.run(`VACUUM INTO '${path.join(work, "data", "cryzo.sqlite").replace(/'/g, "''")}'`)
  source.close()
}

const engine = Bun.spawn([engineExe, "serve", path.join(work, "data")], {
  env: { ...process.env, CRYZO_DESKTOP_CONFIG: config },
  stdout: "pipe",
  stderr: "pipe",
})
const server = await firstLine(engine.stdout)
const api = async (route: string, init: RequestInit = {}) => {
  const response = await fetch(server.url + route, {
    ...init,
    headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", ...init.headers },
  })
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${route}: ${response.status} ${await response.text()}`)
  return response.status === 204 ? undefined : response.json()
}

const models = (await api("/api/model")) as { data?: unknown[] } | unknown[]
const modelList = (Array.isArray(models) ? models : (models.data ?? [])) as { id: string; providerID: string; enabled?: boolean; name?: string }[]
if (args["list-models"]) {
  console.log(modelList.map((model) => `${model.providerID}:${model.id}${model.enabled === false ? " (not enabled)" : ""}`).join("\n"))
  await stop()
  process.exit(0)
}
const model = pickModel(args.model)
const selected = args.tasks ? tasks.filter((task) => args.tasks!.split(",").includes(task.id)) : tasks
const runs = Number(args.runs ?? 1)
const timeout = Number(args.timeout ?? 300) * 1000
const fixtures = startFixtures()
const results: Result[] = []

console.log(`model ${model.providerID}:${model.id}, ${selected.length} task(s) × ${runs} run(s), workspace ${work}\n`)
for (const task of selected) {
  for (let run = 1; run <= runs; run++) {
    const dir = path.join(project, `${task.id}-${run}`)
    await mkdir(dir, { recursive: true })
    const context: Context = { dir, web: fixtures.url, received: fixtures.received, downloads: path.join(homedir(), "Downloads"), tag: `${path.basename(work).slice(-6)}${run}` }
    fixtures.received.length = 0
    const result = await attempt(task, context, run)
    results.push(result)
    console.log(
      `${result.ok ? "PASS" : "FAIL"} ${task.id} #${run}  ${result.seconds.toFixed(1)}s  ${result.calls} calls (${result.errors} errors${result.other ? `, ${result.other} non-desktop` : ""})  ${result.detail}`,
    )
  }
}

await writeFile(path.join(work, "results.json"), JSON.stringify({ model, results }, null, 2))
const summary = summarize(results)
await writeFile(path.join(work, "summary.md"), summary)
console.log(`\n${summary}\nresults: ${path.join(work, "results.json")}`)
fixtures.server.stop(true)
await stop()
// Chrome and other children the engine started can keep handles open; the run is over.
process.exit(0)

type Result = {
  task: string
  run: number
  ok: boolean
  provider: boolean
  detail: string
  seconds: number
  calls: number
  errors: number
  other: number
  tokens: { input: number; cached: number; output: number }
  /** Dollars at the model's published prices, when they were given. */
  cost: number | undefined
  /** Model steps (one LLM call each) and the task's hand-done action count, for efficiency. */
  steps: number
  humanSteps: number | undefined
  answer: string
  session: string
  trace: { tool: string; status: string; input: string; error?: string }[]
}

async function attempt(task: (typeof tasks)[number], context: Context, run: number): Promise<Result> {
  await task.setup?.(context)
  const session = (await api("/api/session", {
    method: "POST",
    body: JSON.stringify({ location: { directory: project }, model: { id: model.id, providerID: model.providerID }, title: `eval ${task.id} #${run}` }),
  })) as { data: { id: string } }
  const id = session.data.id
  const started = performance.now()
  await api(`/api/session/${id}/prompt`, { method: "POST", body: JSON.stringify({ text: task.prompt(context) }) })
  const finished = await waitIdle(id, started)
  const seconds = (performance.now() - started) / 1000
  const messages = ((await api(`/api/session/${id}/message?limit=200`)) as { data: Message[] }).data
  const parts = messages.flatMap((message) => message.content ?? [])
  const tools = parts.filter((part) => part.type === "tool")
  const answer = messages
    .filter((message) => message.type === "assistant")
    .flatMap((message) => (message.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? ""))
    .join("\n")
    .trim()
  const info = (
    (await api(`/api/session/${id}`)) as { data: { tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number } } } }
  ).data
  // The engine keeps cache reads apart from input and reasoning apart from output; count them the
  // way the provider bills them (and the way Codex reports), so lanes compare like for like.
  const cached = info.tokens?.cache?.read ?? 0
  const tokens = { input: (info.tokens?.input ?? 0) + cached, cached, output: (info.tokens?.output ?? 0) + (info.tokens?.reasoning ?? 0) }
  const failure = messages.map((message) => message.error).find(Boolean)
  const checked = finished ? await task.check(context, answer).catch((error: Error) => ({ ok: false, detail: `check failed: ${error.message}` })) : { ok: false, detail: `timed out after ${timeout / 1000}s` }
  const verdict = failure && !checked.ok ? { ok: false, detail: `model step failed: ${JSON.stringify(failure).slice(0, 300)}` } : checked
  await task.cleanup?.(context)
  return {
    task: task.id,
    run,
    ok: verdict.ok,
    // The model service failing (down, 502, unreachable) says nothing about computer use.
    provider: !verdict.ok && JSON.stringify(failure ?? "").includes("ProviderError"),
    detail: verdict.detail,
    seconds,
    calls: tools.length,
    errors: tools.filter((part) => part.state?.status === "error").length,
    other: tools.filter((part) => !part.name?.startsWith("desktop_")).length,
    tokens,
    cost: price(tokens),
    steps: messages.filter((message) => message.type === "assistant").length,
    humanSteps: task.humanSteps,
    answer: answer.slice(0, 2000),
    session: id,
    trace: tools.map((part) => ({
      tool: part.name ?? "?",
      status: part.state?.status ?? "?",
      input: JSON.stringify(part.state?.input ?? "").slice(0, 200),
      error: part.state?.error === undefined ? undefined : JSON.stringify(part.state.error).slice(0, 300),
    })),
  }
}

type Message = {
  type?: string
  error?: unknown
  content?: { type: string; text?: string; name?: string; state?: { status?: string; input?: unknown; error?: unknown } }[]
}

/** Dollars for one run: cached input at its own price when given, the rest at the input price. */
function price(tokens: { input: number; cached: number; output: number }) {
  const input = Number(args["price-in"])
  const output = Number(args["price-out"])
  if (!Number.isFinite(input) || !Number.isFinite(output)) return undefined
  const cached = Number.isFinite(Number(args["price-cached"])) ? Number(args["price-cached"]) : input
  return ((tokens.input - tokens.cached) * input + tokens.cached * cached + tokens.output * output) / 1_000_000
}

/** Polls until the run ends, rejecting every permission request: desktop tools never ask here. */
async function waitIdle(id: string, started: number) {
  const deadline = started + timeout
  while (performance.now() < deadline) {
    await Bun.sleep(1000)
    const pending = (await api(`/api/session/${id}/permission`)) as { data?: { id: string }[] } | { id: string }[]
    for (const request of Array.isArray(pending) ? pending : (pending.data ?? [])) {
      await api(`/api/session/${id}/permission/${request.id}/reply`, { method: "POST", body: JSON.stringify({ decision: "reject" }) })
    }
    const active = (await api("/api/session/active")) as { data: Record<string, unknown> }
    if (!(id in active.data) && performance.now() - started > 3000) return true
  }
  await api(`/api/session/${id}/interrupt`, { method: "POST" })
  return false
}

/** Pass rates count only runs the model service completed; provider failures are listed apart. */
function summarize(results: Result[]) {
  const counted = results.filter((result) => !result.provider)
  const byTask = Map.groupBy(results, (result) => result.task)
  const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / Math.max(values.length, 1)
  const dollars = (value: number | undefined) => (value === undefined ? "n/a" : `$${value.toFixed(4)}`)
  const total = (values: (number | undefined)[]) =>
    values.some((value) => value === undefined) ? undefined : values.reduce<number>((sum, value) => sum + value!, 0)
  const rows = [...byTask].map(([task, runs]) => {
    const scored = runs.filter((run) => !run.provider)
    const passed = scored.filter((run) => run.ok)
    const outage = runs.length - scored.length
    const human = runs[0]?.humanSteps
    const ratio = human && passed.length ? (average(passed.map((run) => run.calls)) / human).toFixed(2) : "n/a"
    const spent = total(scored.map((run) => run.cost))
    const every = scored.length > 0 && passed.length === scored.length ? "yes" : "no"
    return `| ${task} | ${passed.length}/${scored.length}${outage ? ` (+${outage} provider errors)` : ""} | ${every} | ${median(passed.map((run) => run.seconds)).toFixed(1)}s | ${average(passed.map((run) => run.calls)).toFixed(1)} | ${ratio} | ${dollars(spent === undefined ? undefined : spent / Math.max(scored.length, 1))} |`
  })
  const passed = counted.filter((result) => result.ok)
  const outages = results.length - counted.length
  const times = passed.map((result) => result.seconds)
  const spent = total(counted.map((result) => result.cost))
  const tokens = counted.reduce((all, result) => all + result.tokens.input + result.tokens.output, 0)
  const runs = Math.max(counted.length, 1)
  return [
    `**${model.providerID}:${model.id}**: ${passed.length}/${counted.length} passed (${Math.round((100 * passed.length) / runs)}%); passed tasks took ${median(times).toFixed(1)}s median, ${percentile(times, 0.95).toFixed(1)}s p95; ${Math.round(tokens / runs).toLocaleString()} tokens and ${dollars(spent === undefined ? undefined : spent / runs)} per run${outages ? `; ${outages} run(s) lost to model provider errors` : ""}`,
    "",
    "| Task | Passed | Every run | Median time (passed) | Avg calls (passed) | Calls per human step | Avg cost |",
    "|---|---|---|---|---|---|---|",
    ...rows,
  ].join("\n")
}

function median(values: number[]) {
  return percentile(values, 0.5)
}

function percentile(values: number[], share: number) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)]!
}

function pickModel(wanted: string | undefined) {
  if (!wanted) {
    const fallback = modelList.find((model) => model.enabled !== false)
    if (!fallback) throw new Error("the engine offers no models; run with --list-models")
    return fallback
  }
  const [providerID, ...rest] = wanted.split(":")
  const id = rest.join(":")
  const found = modelList.find((model) => model.providerID === providerID && model.id === id)
  if (!found) throw new Error(`model ${wanted} is not offered; run with --list-models`)
  return found
}

async function firstLine(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (!text.includes("\n")) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error("the engine exited before it started")
    text += decoder.decode(chunk.value)
  }
  reader.releaseLock()
  return JSON.parse(text.split("\n")[0]) as { url: string; token: string }
}

async function stop() {
  engine.kill()
  await engine.exited
  // The engine's data folder holds only eval sessions; keep the results, drop the rest.
  await rm(path.join(work, "data"), { recursive: true, force: true }).catch(() => undefined)
}

function parseArgs(list: string[]) {
  const parsed: Record<string, string | undefined> = {}
  list.forEach((item, index) => {
    if (!item.startsWith("--")) return
    const next = list[index + 1]
    parsed[item.slice(2)] = next && !next.startsWith("--") ? next : "true"
  })
  return parsed as {
    model?: string
    tasks?: string
    runs?: string
    timeout?: string
    engine?: string
    "list-models"?: string
    "price-in"?: string
    "price-cached"?: string
    "price-out"?: string
  }
}

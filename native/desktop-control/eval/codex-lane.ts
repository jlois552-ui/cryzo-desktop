// The same tasks and checks as run.ts, driven by OpenAI's Codex CLI instead of Cryzo, so one agent
// and one model can be compared across computer-use backends:
//
//   --backend codex    Codex's own computer use (what ChatGPT's Work/Codex computer use runs)
//   --backend vercel   Vercel Labs' agent-desktop over MCP, Codex's computer use off
//   --backend cryzo    Cryzo's desktop-control MCP server, Codex's computer use off
//
//   bun native/desktop-control/eval/codex-lane.ts --backend vercel --binary path\to\agent-desktop.exe --runs 3
//   options: --tasks a,b  --runs N  --timeout 300  --model gpt-6.2-sol  --price-in --price-cached --price-out
//            --codex path\to\codex.exe (default: the one the Codex desktop app ships, which knows the newest models)
//
// Codex runs read-only, with the user's other MCP servers turned off, so like run.ts it has to
// finish each task through computer use. Shell commands it runs anyway are counted and reported.

import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { tasks, type Context } from "./tasks"
import { startFixtures } from "./fixtures"

const args = parseArgs(process.argv.slice(2))
const backend = args.backend ?? "codex"
if (!["codex", "vercel", "cryzo"].includes(backend)) throw new Error("--backend is codex, vercel or cryzo")
if (backend !== "codex" && !args.binary) throw new Error(`--binary is the ${backend} MCP server's executable`)
const model = args.model ?? "gpt-6.2-sol"
const codex = args.codex ?? (await desktopCodex()) ?? "codex"
const runs = Number(args.runs ?? 1)
const timeout = Number(args.timeout ?? 300) * 1000
const selected = args.tasks ? tasks.filter((task) => args.tasks!.split(",").includes(task.id)) : tasks

const work = await mkdtemp(path.join(tmpdir(), `cryzo-codex-${backend}-`))
const project = path.join(work, "project")
await mkdir(project, { recursive: true })
const deskConfig = path.join(work, "desktop-control.json")
await writeFile(deskConfig, JSON.stringify({ enabled: true, approval: "never" }))

// The user's own MCP servers (one of them runs JavaScript) would let Codex skip the screen.
const userConfig = await Bun.file(path.join(process.env.CODEX_HOME ?? path.join(homedir(), ".codex"), "config.toml"))
  .text()
  .catch(() => "")
const theirs = [...new Set([...userConfig.matchAll(/^\[mcp_servers\.([^.\]]+)/gm)].map((match) => match[1]!))]
const toml = (value: string) => JSON.stringify(value)
// Codex's own computer use runs in its node_repl server, so that one stays on in the codex lane.
const off = theirs.filter((name) => !(backend === "codex" && name === "node_repl"))
const overrides = [
  "-c",
  'approval_policy="never"',
  ...off.flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]),
  ...(backend === "codex"
    ? ["--enable", "computer_use"]
    : [
        "--disable",
        "computer_use",
        "--disable",
        "browser_use",
        "-c",
        `mcp_servers.desk.command=${toml(args.binary!)}`,
        "-c",
        `mcp_servers.desk.args=${backend === "vercel" ? '["mcp"]' : "[]"}`,
        "-c",
        "mcp_servers.desk.tool_timeout_sec=120",
        "-c",
        'mcp_servers.desk.default_tools_approval_mode="approve"',
        "-c",
        `mcp_servers.desk.env={ CRYZO_DESKTOP_CONFIG = ${toml(deskConfig)}, AGENT_DESKTOP_HOME = ${toml(path.join(work, "agent-desktop"))} }`,
      ]),
]

const fixtures = startFixtures()
const results: Result[] = []
console.log(`codex ${model} with ${backend} computer use, ${selected.length} task(s) × ${runs} run(s), workspace ${work}\n`)
for (const task of selected) {
  for (let run = 1; run <= runs; run++) {
    const dir = path.join(project, `${task.id}-${run}`)
    await mkdir(dir, { recursive: true })
    const context: Context = {
      dir,
      web: fixtures.url,
      received: fixtures.received,
      downloads: path.join(homedir(), "Downloads"),
      tag: `${path.basename(work).slice(-6)}${run}`,
    }
    fixtures.received.length = 0
    const result = await attempt(task, context, run)
    results.push(result)
    console.log(
      `${result.ok ? "PASS" : "FAIL"} ${task.id} #${run}  ${result.seconds.toFixed(1)}s  ${result.calls} calls (${result.shell} shell)  ${result.tokens.input + result.tokens.output} tokens  ${result.detail}`,
    )
  }
}
await writeFile(path.join(work, "results.json"), JSON.stringify({ agent: "codex", model, backend, results }, null, 2))
console.log(`\nresults: ${path.join(work, "results.json")}`)
fixtures.server.stop(true)
process.exit(0)

type Result = {
  task: string
  run: number
  ok: boolean
  /** Codex itself failed before the task ran, so the run doesn't count either way. */
  provider: boolean
  detail: string
  seconds: number
  calls: number
  shell: number
  tokens: { input: number; cached: number; output: number }
  cost: number | undefined
  steps: number
  humanSteps: number | undefined
  answer: string
  kinds: Record<string, number>
}

type Event = {
  type?: string
  message?: string
  error?: { message?: string }
  item?: { type?: string; text?: string; message?: string }
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number }
}

async function attempt(task: (typeof tasks)[number], context: Context, run: number): Promise<Result> {
  await task.setup?.(context)
  const started = performance.now()
  const child = Bun.spawn(
    [codex, "exec", "--json", "--skip-git-repo-check", "-s", "read-only", "-C", context.dir, "-m", model, ...overrides, task.prompt(context)],
    { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
  )
  const timer = setTimeout(() => child.kill(), timeout)
  const lines = (await new Response(child.stdout).text()).split("\n").filter(Boolean)
  await child.exited
  clearTimeout(timer)
  const seconds = (performance.now() - started) / 1000
  const events = lines.flatMap((line) => {
    try {
      return [JSON.parse(line) as Event]
    } catch {
      return []
    }
  })
  const items = events.filter((event) => event.type === "item.completed" && event.item).map((event) => event.item!)
  const kinds = items.reduce<Record<string, number>>((all, item) => ({ ...all, [item.type ?? "?"]: (all[item.type ?? "?"] ?? 0) + 1 }), {})
  const answer = items
    .filter((item) => item.type === "agent_message")
    .map((item) => item.text ?? "")
    .join("\n")
    .trim()
  const usage = events.filter((event) => event.type === "turn.completed").map((event) => event.usage ?? {})
  const tokens = {
    input: usage.reduce((sum, entry) => sum + (entry.input_tokens ?? 0), 0),
    cached: usage.reduce((sum, entry) => sum + (entry.cached_input_tokens ?? 0), 0),
    output: usage.reduce((sum, entry) => sum + (entry.output_tokens ?? 0), 0),
  }
  const finished = usage.length > 0
  // Codex failing to run at all (usage limits, sign-in, a crash) says nothing about computer use.
  // turn.failed carries the reason; error items before it are often only config warnings.
  const failure = events.find((event) => event.type === "turn.failed")?.error?.message ?? events.find((event) => event.type === "error")?.message
  const checked = finished
    ? await task.check(context, answer).catch((error: Error) => ({ ok: false, detail: `check failed: ${error.message}` }))
    : { ok: false, detail: failure ? `codex failed: ${failure.slice(0, 300)}` : `no result within ${timeout / 1000}s` }
  await task.cleanup?.(context)
  const calls = items.filter((item) => !["agent_message", "reasoning", "todo_list", "error"].includes(item.type ?? "")).length
  return {
    task: task.id,
    run,
    ok: checked.ok,
    provider: !finished && Boolean(failure),
    detail: checked.detail,
    seconds,
    calls,
    shell: kinds.command_execution ?? 0,
    tokens,
    cost: price(tokens),
    // Codex reports one usage per turn, not per model call; tool calls plus the final answer approximate its steps.
    steps: calls + 1,
    humanSteps: task.humanSteps,
    answer: answer.slice(0, 2000),
    kinds,
  }
}

/** The newest codex.exe the Codex desktop app has installed, if any. */
async function desktopCodex() {
  const glob = new Bun.Glob("*/codex.exe")
  const root = path.join(process.env.LOCALAPPDATA ?? "", "OpenAI", "Codex", "bin")
  const found = await Array.fromAsync(glob.scan({ cwd: root, absolute: true })).catch(() => [] as string[])
  const dated = await Promise.all(found.map(async (file) => ({ file, time: (await Bun.file(file).stat()).mtimeMs })))
  return dated.sort((a, b) => b.time - a.time)[0]?.file
}

function price(tokens: { input: number; cached: number; output: number }) {
  const input = Number(args["price-in"])
  const output = Number(args["price-out"])
  if (!Number.isFinite(input) || !Number.isFinite(output)) return undefined
  const cached = Number.isFinite(Number(args["price-cached"])) ? Number(args["price-cached"]) : input
  return ((tokens.input - tokens.cached) * input + tokens.cached * cached + tokens.output * output) / 1_000_000
}

function parseArgs(list: string[]) {
  const parsed: Record<string, string | undefined> = {}
  list.forEach((item, index) => {
    if (!item.startsWith("--")) return
    const next = list[index + 1]
    parsed[item.slice(2)] = next && !next.startsWith("--") ? next : "true"
  })
  return parsed as {
    backend?: string
    binary?: string
    codex?: string
    model?: string
    tasks?: string
    runs?: string
    timeout?: string
    "price-in"?: string
    "price-cached"?: string
    "price-out"?: string
  }
}

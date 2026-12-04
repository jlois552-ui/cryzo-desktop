// Runs the whole computer-use comparison in one go, one lane after another (one PC can only drive
// one desktop at a time), then combines the lanes with report.ts. Every lane uses the same tasks,
// checks and model; see native/COMPUTER-USE-BENCH.md for the method and the last published numbers.
//
//   bun native/desktop-control/eval/bench.ts --vercel C:\tools\agent-desktop.exe
//   options: --model gpt-6.1-sol  --runs 2  --timeout 420  --tasks a,b  --cryzo-mcp path\to\cryzo-desktop-mcp.exe
//            --price-in 2 --price-cached 0.1 --price-out 10  ($ per million tokens; the defaults are GPT-6.1 Sol's)
//
// Lanes: the Cryzo app; Codex CLI with Cryzo's desktop-control MCP; Codex CLI with Vercel's
// agent-desktop MCP (when --vercel is given). Codex's own computer use doesn't connect when Codex
// runs headless, so it isn't a lane; ChatGPT's app is measured by hand with external.ts.

import path from "node:path"
import { tasks } from "./tasks"

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .flatMap((item, index, list) => (item.startsWith("--") ? [[item.slice(2), list[index + 1] ?? "true"]] : [])),
) as Record<string, string | undefined>
const model = args.model ?? "gpt-6.1-sol"
const runs = args.runs ?? "2"
const timeout = args.timeout ?? "420"
const price = ["--price-in", args["price-in"] ?? "2", "--price-cached", args["price-cached"] ?? "0.1", "--price-out", args["price-out"] ?? "10"]
const list = args.tasks ?? tasks.filter((task) => task.id !== "canvas-ocr").map((task) => task.id).join(",")
const cryzoMcp = args["cryzo-mcp"] ?? path.join(process.env.LOCALAPPDATA ?? "", "Cryzo", "desktop-control", "cryzo-desktop-mcp.exe")
const common = ["--tasks", list, "--runs", runs, "--timeout", timeout, ...price]

const lanes = [
  { name: "Cryzo app", command: ["run.ts", "--model", `openai:${model}`, ...common] },
  { name: "Codex + Cryzo tools", command: ["codex-lane.ts", "--backend", "cryzo", "--binary", cryzoMcp, "--model", model, ...common] },
  ...(args.vercel ? [{ name: "Codex + Vercel agent-desktop", command: ["codex-lane.ts", "--backend", "vercel", "--binary", args.vercel, "--model", model, ...common] }] : []),
]

const files = []
for (const lane of lanes) {
  console.log(`\n== ${lane.name}`)
  const child = Bun.spawn(["bun", path.join(import.meta.dir, lane.command[0]!), ...lane.command.slice(1)], { stdout: "pipe", stderr: "inherit" })
  const output = await new Response(child.stdout).text()
  await child.exited
  console.log(output)
  const file = output.match(/^results: (.+)$/m)?.[1]?.trim()
  if (file) files.push(`${lane.name}=${file}`)
}

const report = Bun.spawn(["bun", path.join(import.meta.dir, "report.ts"), ...files], { stdout: "pipe", stderr: "inherit" })
const out = path.join(process.cwd(), "computer-use-report.json")
await Bun.write(out, await new Response(report.stdout).text())
console.log(`\nreport: ${out}`)

// Combines the results.json files of several lanes (run.ts and codex-lane.ts) into one comparison:
// success first, then time, steps, tokens and cost, per lane and per task.
//
//   bun native/desktop-control/eval/report.ts "Cryzo=path\to\results.json" "Codex=path\to\results.json" > report.json

type Run = {
  task: string
  ok: boolean
  provider?: boolean
  seconds: number
  calls: number
  tokens: { input: number; cached?: number; output: number }
  cost?: number
  humanSteps?: number
}

const lanes = await Promise.all(
  process.argv.slice(2).map(async (entry) => {
    const [name, file] = entry.split(/=(.*)/s) as [string, string]
    const data = (await Bun.file(file).json()) as { results: Run[] }
    return { name, runs: data.results.filter((run) => !run.provider) }
  }),
)

const median = (values: number[]) => percentile(values, 0.5)
function percentile(values: number[], share: number) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)]!
}
const average = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null)
const round = (value: number | null, digits = 1) => (value === null ? null : Number(value.toFixed(digits)))

const report = lanes.map((lane) => {
  const passed = lane.runs.filter((run) => run.ok)
  const byTask = Map.groupBy(lane.runs, (run) => run.task)
  const costs = lane.runs.map((run) => run.cost)
  return {
    lane: lane.name,
    runs: lane.runs.length,
    passed: passed.length,
    successRate: round((100 * passed.length) / Math.max(lane.runs.length, 1)),
    // pass^k: tasks where every run passed, the reliability a user feels.
    tasksAlwaysPassed: [...byTask.values()].filter((runs) => runs.every((run) => run.ok)).length,
    tasks: byTask.size,
    medianSeconds: round(median(passed.map((run) => run.seconds))),
    p95Seconds: round(percentile(passed.map((run) => run.seconds), 0.95)),
    averageCalls: round(average(passed.map((run) => run.calls))),
    callsPerHumanStep: round(average(passed.filter((run) => run.humanSteps).map((run) => run.calls / run.humanSteps!)), 2),
    averageTokens: Math.round(average(lane.runs.map((run) => run.tokens.input + run.tokens.output)) ?? 0),
    averageCost: costs.every((cost) => typeof cost === "number") ? round(average(costs as number[]), 4) : null,
    perTask: [...byTask].map(([task, runs]) => ({
      task,
      passed: runs.filter((run) => run.ok).length,
      runs: runs.length,
      medianSeconds: round(median(runs.filter((run) => run.ok).map((run) => run.seconds))),
      averageTokens: Math.round(average(runs.map((run) => run.tokens.input + run.tokens.output)) ?? 0),
    })),
  }
})

console.log(JSON.stringify(report, null, 2))

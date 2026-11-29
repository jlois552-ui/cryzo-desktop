import { internalAction } from "./_generated/server"
import { modelIDs, route } from "./lib/models"

// Operator check, never exposed over HTTP: `bunx convex run diagnose:models`.
// Sends a one-token request per Cryzo Free model with the owner key and reports only the status,
// the OpenRouter model that answered (a `:free` variant or its paid fallback) and the latency.
export const models = internalAction({
  args: {},
  handler: async () =>
    Promise.all(modelIDs.map(async (model) => {
      const started = Date.now()
      const models = route(model)
      const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, "Content-Type": "application/json", "X-Title": "Cryzo" },
        body: JSON.stringify({ model: models[0], models, messages: [{ role: "user", content: "hi" }], max_tokens: 1 }),
        signal: AbortSignal.timeout(60000),
      }).catch((error: unknown) => (error instanceof Error ? error.name : "error"))
      if (typeof response === "string") return { model, status: response, ms: Date.now() - started }
      const data = await response.json().catch(() => null) as { model?: string } | null
      return { model, status: response.status, servedBy: data?.model ?? null, ms: Date.now() - started }
    })),
})

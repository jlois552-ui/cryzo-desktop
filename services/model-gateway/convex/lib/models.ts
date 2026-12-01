// Cryzo Free's models on OpenRouter, in picker order; DeepSeek V4.1 Flash 1017 is the default
// coding model. Each is wired in by ID, never through OpenRouter's automatic router.
export const modelIDs = [
  "deepseek/deepseek-v4.1-flash-1017", "z-ai/glm-5.3-flash", "xiaomi/mimo-v2.6-flash", "tencent/hy4-flash",
  "reflection/beam-1.0-501b-a23b", "nvidia/nemotron-3.5-lightning", "nvidia/nemotron-3.5-super-vl", "recursive/flint-v1.0:free",
] as const

// OpenRouter's `:free` variants share one daily allowance across the whole account (1,000 requests
// a day, 20 a minute), so they are only a first attempt; the paid variant of the same model
// answers once that allowance runs out.
const freeFirst = new Set<string>(["nvidia/nemotron-3.5-lightning", "nvidia/nemotron-3.5-super-vl"])

/** The OpenRouter `models` list for a Cryzo Free model: tried in order. */
export function route(id: (typeof modelIDs)[number]) {
  return freeFirst.has(id) ? [`${id}:free`, id] : [id]
}

export function availableModels() {
  return modelIDs.map((id) => ({ id, object: "model", owned_by: "cryzo" }))
}

// DeepSeek V4.1 Flash, the default, runs on the owner's DeepSeek account, called directly so no middleman takes a
// fee; DeepSeek's API names it `deepseek-flash`. Until that key is set it goes through OpenRouter like the rest.
const direct = "deepseek/deepseek-v4.1-flash-1017"

/** The upstream request for a Cryzo Free step; `deepseek` says the owner's DeepSeek key is set. */
export function inferenceBody(input: unknown, deepseek = false) {
  if (!input || typeof input !== "object" || !("model" in input)) throw new Error("unsupported free model")
  const model = modelIDs.find((id) => id === input.model)
  if (!model) throw new Error("unsupported free model")
  if (!("messages" in input) || !Array.isArray(input.messages) || input.messages.length < 1 || input.messages.length > 512) throw new Error("invalid messages")
  if (!("cryzo_step_id" in input) || typeof input.cryzo_step_id !== "string" || !/^msg_[a-zA-Z0-9_-]{1,120}$/.test(input.cryzo_step_id)) throw new Error("invalid step")
  const allowed = new Set(["tools", "tool_choice", "reasoning_effort", "reasoning"])
  const pick = (keys: string[]) => Object.fromEntries(Object.entries(input).filter(([key]) => keys.includes(key) && allowed.has(key)))
  if (deepseek && model === direct) {
    const body: Record<string, unknown> = { model: "deepseek-flash", messages: input.messages, stream: true, stream_options: { include_usage: true }, max_tokens: 16384, ...pick(["tools", "tool_choice", "reasoning_effort"]) }
    return { step: input.cryzo_step_id, body, upstream: "deepseek" as const }
  }
  const models = route(model)
  const body: Record<string, unknown> = {
    model: models[0], models, messages: input.messages, stream: true, stream_options: { include_usage: true }, usage: { include: true }, max_tokens: 16384,
  }
  // Explicit allowlist: the client can't pick providers, other models or paid plugins.
  Object.assign(body, pick([...allowed]))
  return { step: input.cryzo_step_id, body, upstream: "openrouter" as const }
}

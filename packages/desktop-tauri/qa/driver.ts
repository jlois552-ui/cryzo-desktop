// Runs a real copy of Cryzo with its own data and sign-ins, a pretend model and two small websites,
// and drives it as a person and an agent would. The copy must be a debug build with the `qa` feature.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const root = path.join(tmpdir(), "cryzo-browser-qa")
export const shots = process.env.SHOTS ?? path.join(root, "shots")
const port = 47831
export const wait = (ms: number) => Bun.sleep(ms)

export async function until<T>(what: string, get: () => Promise<T | undefined | false | null | ""> | T | undefined | false | null | "", seconds = 12) {
  const start = Date.now()
  let last: unknown
  while (Date.now() - start < seconds * 1000) {
    const value = await Promise.resolve().then(get).catch((error) => void (last = error))
    if (value) return value as T
    await wait(150)
  }
  throw new Error(`${what} didn't happen within ${seconds}s${last ? ` (${last})` : ""}`)
}

const page = (title: string, body: string) =>
  new Response(`<!doctype html><title>${title}</title><meta name=viewport content="width=device-width"><body style="font:20px system-ui;padding:24px">${body}`, {
    headers: { "content-type": "text/html", "cache-control": "no-store" },
  })

/** Another website, as USPS or Google are to the user's app. */
export const other = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 30,
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/slow") await wait(5000)
    if (url.pathname === "/form" && request.method === "POST") return page("Thanks", `<h1>Hello ${(await request.formData()).get("name")}</h1>`)
    if (url.pathname === "/form") return page("Form", `<form method=post><label>Name <input name=name></label><button>Send</button></form>`)
    if (url.pathname === "/sign-in") return page("Sign in", `<h1>Choose an account</h1><a href="${url.searchParams.get("back")}">Ada</a>`)
    // As USPS, GitHub and most banks do: the page may only run its own scripts.
    if (url.pathname === "/strict")
      return new Response(`<!doctype html><title>Strict</title><h1>Strict site</h1><a href="/second">Track a package</a>`, {
        headers: { "content-type": "text/html", "content-security-policy": "default-src 'self'; script-src 'self'" },
      })
    if (url.pathname === "/second") return page("Second page", `<h1>Second page</h1>`)
    if (url.pathname === "/file") return new Response("PK", { headers: { "content-disposition": 'attachment; filename="cryzo-qa-report.zip"', "content-type": "application/zip" } })
    return page("Post office", `<h1>Post office</h1><a href="/second">Next page</a> <a href="/second" target="_blank">Open in a new tab</a> <a href="/file">Download</a><p>${"Line of text. ".repeat(20)}</p><div style="height:2000px"></div><button>Bottom button</button>`)
  },
})
export const elsewhere = `http://127.0.0.1:${other.port}`

type Step = { tool: string; input: Record<string, unknown> } | string
const script: Step[] = []
const results: string[] = []
const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/chat/completions")) return Response.json({ data: [] })
    const { messages } = (await request.json()) as { messages: { role: string; content: unknown }[] }
    const last = messages.at(-1)
    if (last?.role === "tool") results.push(typeof last.content === "string" ? last.content : JSON.stringify(last.content))
    const step = script.shift() ?? "Done."
    const chunk = (delta: unknown, finish: string | null) =>
      `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const text =
      typeof step === "string"
        ? chunk({ role: "assistant", content: step }, null) + chunk({}, "stop")
        : chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${crypto.randomUUID()}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.input) } }] }, null) +
          chunk({}, "tool_calls")
    return new Response(`${text}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  },
})

export async function start(app: string) {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  const data = path.join(root, "data")
  const shop = path.join(root, "shop")
  for (const folder of [data, shop, shots]) mkdirSync(folder, { recursive: true })
  const repo = path.resolve(import.meta.dir, "../../..")
  const catalog = JSON.parse(readFileSync(path.join(repo, "packages/core/src/models-dev/snapshot.txt"), "utf8"))
  const models = catalog.nvidia.models as Record<string, any>
  // One that works with tools and sees pictures, so the agent gets every browser tool.
  const id = Object.keys(models).find(
    (id) =>
      models[id].api?.["chat-completions"] &&
      models[id].status !== "deprecated" &&
      models[id].capabilities?.tools?.supported &&
      models[id].modalities?.input?.some((kind: string) => kind.startsWith("image")),
  )
  if (!id) throw new Error("no model in the catalog fits this test")
  for (const entry of Object.values(models)) if (entry.api?.["chat-completions"]) entry.api["chat-completions"].base_url = `http://127.0.0.1:${model.port}/v1`
  writeFileSync(path.join(data, "models.json"), JSON.stringify(catalog))
  site(`<h1>Shop, first version</h1><button onclick="setTimeout(()=>location.assign('${elsewhere}/sign-in?back='+encodeURIComponent(location.origin)),300)">Continue with Google</button>`)
  writeFileSync(
    path.join(shop, "server.ts"),
    `const s = Bun.serve({ port: ${port + 1}, hostname: "localhost", async fetch() { return new Response(Bun.file(import.meta.dir + "/page.html"), { headers: { "content-type": "text/html" } }) } }); console.log("Local: http://localhost:" + s.port)`,
  )
  const env = {
    ...process.env,
    CRYZO_DATA_DIR: data,
    CRYZO_CREDENTIAL_STORE: "me.cryzo.qa",
    CRYZO_QA_PORT: String(port),
    // Nothing real is asked for: not Cryzo's server, not the model catalog.
    CRYZO_GATEWAY_URL: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost",
    // Tabs and sign-ins from an earlier run stay out of this one.
    WEBVIEW2_USER_DATA_FOLDER: path.join(root, `webview-${Date.now()}`),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--disable-features=CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows",
  }
  const proc = Bun.spawn([app], { env, stdout: Bun.file(path.join(root, "out.txt")), stderr: Bun.file(path.join(root, "log.txt")) })
  const address = await until("Cryzo starting", async () => (await fetch(`http://127.0.0.1:${port}/engine`)).json() as Promise<{ url: string; token: string }>, 60)
  const api = async (url: string, body?: unknown, method = body ? "POST" : "GET") => {
    const answer = await fetch(address.url + url, { method, headers: { authorization: `Bearer ${address.token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) })
    const text = await answer.text()
    if (!answer.ok) throw new Error(`${url}: ${answer.status} ${text}`)
    return text ? JSON.parse(text) : null
  }
  const cdp = async (target: "main" | "pane", method: string, params: unknown = {}) => {
    const reply = (await (await fetch(`http://127.0.0.1:${port}/cdp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target, method, params }), signal: AbortSignal.timeout(12_000) })).json()) as { ok?: any; error?: string }
    if (reply.error) throw new Error(reply.error)
    return reply.ok
  }
  const run = async (target: "main" | "pane", expression: string) => {
    const reply = await cdp(target, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
    return reply.result.value
  }
  // Cryzo saves the key itself: a Mac asks its user before one program reads what another saved.
  await api("/api/integration/nvidia/connect/key", { key: "test-key" })
  const session = (await api("/api/session", { location: { directory: shop }, title: "Browser test", model: { id, providerID: "nvidia" } })).data.id as string
  /** Says yes to whatever Cryzo asks the user, as with Full access on. */
  const approving = setInterval(async () => {
    const asked = await api(`/api/session/${session}/permission`).catch(() => undefined)
    for (const item of asked?.data ?? []) await api(`/api/session/${session}/permission/${item.id}/reply`, { decision: "once" }).catch(() => undefined)
  }, 250)
  return {
    api, cdp, run, session, proc, root,
    tabs: async () => (await (await fetch(`http://127.0.0.1:${port}/tabs`, { signal: AbortSignal.timeout(5000) })).json()) as { active?: string; tabs: string[]; locked?: boolean },
    /** What the interface shows: the tab strip and the address field. */
    strip: () =>
      run("main", `(()=>{const p=document.querySelector('[data-slot="browser-pane"]');if(!p)return null;return {tabs:[...p.querySelectorAll('[role=tab]')].map(t=>({title:t.innerText.trim(),active:t.getAttribute('aria-selected')==='true'})),address:p.querySelector('input[name=address]').value}})()`) as Promise<{ tabs: { title: string; active: boolean }[]; address: string } | null>,
    /** Clicks a control of the interface by its label, as a person would. */
    press: (label: string, within = '[data-slot="browser-pane"]') =>
      run("main", `(()=>{const all=[...document.querySelectorAll(${JSON.stringify(`${within} button, ${within} [role=tab], ${within} a`)})];const e=all.find(e=>e.getAttribute('aria-label')===${JSON.stringify(label)})??all.find(e=>(e.getAttribute('aria-label')||e.innerText||'').trim().includes(${JSON.stringify(label)}));if(!e)throw new Error('no control named ${label}');e.click();return true})()`),
    /** Types an address and presses Enter. */
    go: (address: string) =>
      run("main", `(()=>{const i=document.querySelector('[data-slot="browser-pane"] input[name=address]');i.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,${JSON.stringify(address)});i.dispatchEvent(new InputEvent('input',{bubbles:true,data:'x',inputType:'insertText'}));i.form.requestSubmit();return true})()`),
    text: () => run("pane", "document.body.innerText") as Promise<string>,
    href: () => run("pane", "location.href") as Promise<string>,
    /** Has the agent take these steps, and returns what each tool told it. */
    agent: async (...steps: Step[]) => {
      results.length = 0
      script.splice(0, script.length, ...steps, "Done.")
      const replies = async () => ((await api(`/api/session/${session}/message?limit=200`)).data as { type: string }[]).filter((m) => m.type === "idle").length
      const before = await replies()
      await api(`/api/session/${session}/prompt`, { text: "Go" })
      await until("the agent finishing", async () => (await replies()) > before, 45)
      return [...results]
    },
    picture: async (name: string) => {
      const file = path.join(shots, `${name}.png`)
      if (process.platform === "darwin") return void (await Bun.spawn(["screencapture", "-x", file], { timeout: 8000 }).exited)
      for (const target of ["main", "pane"] as const) {
        const shot = await cdp(target, "Page.captureScreenshot", { format: "png" }).catch(() => undefined)
        if (shot?.data) writeFileSync(path.join(shots, `${name}-${target}.png`), Buffer.from(shot.data, "base64"))
      }
    },
    stop: async () => {
      clearInterval(approving)
      await api(`/api/session/${session}/interrupt`, {}).catch(() => undefined)
      proc.kill()
      await Promise.race([proc.exited, wait(5000)])
      other.stop(true)
      model.stop(true)
    },
  }
}
export type Cryzo = Awaited<ReturnType<typeof start>>

/** Writes the page of the user's own app, as the agent editing its code does. */
export function site(html: string) {
  writeFileSync(path.join(root, "shop", "page.html"), `<!doctype html><title>Shop</title><body style="font:20px system-ui;padding:24px">${html}`)
}

// Published apps: each one is its own Cloudflare Worker with static assets and its own D1
// database, served at `<slug>.<app domain>`. Like Replit's free tier, a user may keep a small
// number of apps live; republishing an app they own never counts against that.

export const FREE_APPS = 1

const RESERVED = new Set(["www", "api", "app", "apps", "admin", "auth", "mail", "preview", "cryzo", "status", "docs", "help", "support", "remote"])

/** Why a requested address can't be used, or undefined when it can. */
export function slugProblem(slug: string) {
  if (slug.length < 3 || slug.length > 40) return "Use 3 to 40 characters."
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(slug)) return "Use lowercase letters, numbers and hyphens, starting and ending with a letter or number."
  if (slug.includes("--")) return "Don't use two hyphens in a row."
  if (RESERVED.has(slug)) return "That address is reserved."
  return undefined
}

export const scriptName = (slug: string) => `app-${slug}`

/**
 * The Worker module for apps that ship only static files: it serves the build output, with
 * unknown paths falling back to index.html for client-side routing.
 */
export const STATIC_MODULE = `export default { fetch(request, env) { return env.ASSETS.fetch(request) } }\n`

export type Manifest = Record<string, { hash: string; size: number }>

const MAX_FILES = 20_000
const MAX_FILE_BYTES = 25 * 1024 * 1024

/** Checks a build manifest from the desktop before it is sent to Cloudflare. */
export function manifestProblem(manifest: unknown): string | undefined {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return "The build manifest is missing."
  const entries = Object.entries(manifest)
  if (entries.length === 0) return "The build folder is empty."
  if (entries.length > MAX_FILES) return `Apps can have at most ${MAX_FILES} files.`
  const bad = entries.find(
    ([path, file]) =>
      !path.startsWith("/") ||
      path.includes("..") ||
      !file ||
      typeof file !== "object" ||
      typeof file.hash !== "string" ||
      !/^[0-9a-f]{32}$/.test(file.hash) ||
      typeof file.size !== "number" ||
      file.size < 0 ||
      file.size > MAX_FILE_BYTES,
  )
  if (bad) return `The build file ${bad[0]} can't be published (files must be under 25 MB).`
  return undefined
}

export type Module = { name: string; content: string }

// Cloudflare allows 10 MB of compressed Worker code on the paid plan; 10 MB uncompressed stays
// within that and within what one request to the gateway can carry.
const MAX_MODULES = 200
const MAX_CODE_BYTES = 10 * 1024 * 1024

/** The app's server code from the desktop, main module first; none for a static site. */
export function readModules(value: unknown): Module[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > MAX_MODULES) throw new Error(`An app can have at most ${MAX_MODULES} server files.`)
  const modules = value.map((module: unknown) => {
    const candidate = (module ?? {}) as Record<string, unknown>
    const name = candidate.name
    const content = candidate.content
    if (typeof name !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_./-]*\.m?js$/.test(name) || name.includes(".."))
      throw new Error("The app's server code has a file with an unusable name.")
    if (typeof content !== "string") throw new Error(`The server file ${name} is empty.`)
    return { name, content }
  })
  if (new Set(modules.map((module) => module.name)).size !== modules.length) throw new Error("The app's server code names a file twice.")
  if (modules.reduce((total, module) => total + module.content.length, 0) > MAX_CODE_BYTES) throw new Error("The app's server code is too large.")
  return modules
}

export type AssetRouting = {
  not_found_handling: "single-page-application" | "404-page" | "none"
  html_handling?: "auto-trailing-slash" | "force-trailing-slash" | "drop-trailing-slash" | "none"
  run_worker_first?: boolean | string[]
}

/** How static files and the Worker share requests, from the app's Wrangler settings. */
export function readAssetRouting(value: unknown): AssetRouting {
  const input = (value && typeof value === "object" ? value : {}) as Record<string, unknown>
  const found = ["single-page-application", "404-page", "none"].find((option) => option === input.not_found_handling)
  const html = ["auto-trailing-slash", "force-trailing-slash", "drop-trailing-slash", "none"].find((option) => option === input.html_handling)
  const first = input.run_worker_first
  const routes =
    typeof first === "boolean" ||
    (Array.isArray(first) &&
      first.length <= 50 &&
      first.every((rule) => typeof rule === "string" && rule.length <= 200 && /^!?\//.test(rule)))
      ? (first as boolean | string[])
      : undefined
  return {
    not_found_handling: (found ?? "single-page-application") as AssetRouting["not_found_handling"],
    ...(html && { html_handling: html as AssetRouting["html_handling"] }),
    ...(routes !== undefined && { run_worker_first: routes }),
  }
}

// Set by Cryzo on every publish; the user can't replace or remove them.
const MANAGED = new Set([
  "BETTER_AUTH_SECRET",
  "APP_URL",
  "DB",
  "ASSETS",
  "CRYZO_VIEW_KEY",
  "CRYZO_AUTH_URL",
  "CRYZO_CLIENT_ID",
  "CRYZO_CLIENT_SECRET",
  "EMAIL",
  "EMAIL_FROM",
])
// Cloudflare's limit for one Worker secret.
const MAX_SECRET_BYTES = 5 * 1024

export const managedSecret = (name: string) => MANAGED.has(name)

/** Why a secret can't be saved under this name and value, or undefined when it can. */
export function secretProblem(name: string, value?: string) {
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) return "Use capital letters, numbers and underscores, like OPENAI_API_KEY."
  if (MANAGED.has(name)) return `Cryzo sets ${name} itself.`
  if (value === undefined) return undefined
  if (!value) return "Enter the secret's value."
  if (new TextEncoder().encode(value).length > MAX_SECRET_BYTES) return "Secrets can be at most 5 KB."
  return undefined
}

export type Migration = { name: string; hash: string }

/** The migration files the desktop is about to publish: SQL file names with a SHA-256 hash. */
export function readMigrations(value: unknown): Migration[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 1000) throw new Error("The app has too many migrations.")
  return value.map((migration: unknown) => {
    const candidate = (migration ?? {}) as Record<string, unknown>
    if (typeof candidate.name !== "string" || !/^[\w.-]{1,200}\.sql$/.test(candidate.name)) throw new Error("A migration has an unusable name.")
    if (typeof candidate.hash !== "string" || !/^[0-9a-f]{64}$/.test(candidate.hash)) throw new Error("A migration has an unusable hash.")
    return { name: candidate.name, hash: candidate.hash }
  })
}

export type Storage = { database: string; files?: string }

/** Which bindings the app's code expects for its database and files, from its Wrangler settings. */
export function readStorage(value: unknown): Storage {
  const input = (value && typeof value === "object" ? value : {}) as Record<string, unknown>
  const binding = (name: unknown) => (typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) ? name : undefined)
  const files = binding(input.files)
  return { database: binding(input.database) ?? "DB", ...(files && { files }) }
}

export const bucketName = (slug: string) => `app-${slug}`

export type Visibility = "private" | "public"

/** Who can open the app. Like ChatGPT Sites, a new app is private unless the user says otherwise. */
export function readVisibility(value: unknown): Visibility {
  return value === "public" ? "public" : "private"
}

// How long a private app's link from Cryzo works, and how long the browser that opened it stays in.
const LINK_DAYS = 7
const VISIT_DAYS = 30
export const GATE_MODULE = "__cryzo_gate.js"

/** HMAC-SHA256 of `text`, base64url, as the gate in front of a private app computes it. */
export async function sign(key: string, text: string) {
  const encoder = new TextEncoder()
  const imported = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(text)))
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

/** The owner's link to a private app: it lets one browser in for VISIT_DAYS when opened within LINK_DAYS. */
export async function viewLink(url: string, slug: string, key: string, now = Date.now()) {
  const expires = Math.floor(now / 1000) + LINK_DAYS * 86_400
  return `${url}/__cryzo/open?t=${expires}.${await sign(key, `open.${slug}.${expires}`)}`
}

/**
 * The Worker module in front of a private app. It admits a browser that opened the owner's link
 * from Cryzo, then routes each request as the app's own asset settings would have: static files
 * first, its server for its `run_worker_first` paths and for anything that isn't a file.
 */
export function gateModule(input: { slug: string; main?: string; routing: AssetRouting }) {
  const server = input.main !== undefined
  return `${server ? `import app from ${JSON.stringify("./" + input.main)}
` : ""}const SLUG = ${JSON.stringify(input.slug)}
const FIRST = ${JSON.stringify(input.routing.run_worker_first ?? false)}
const VISIT = ${VISIT_DAYS * 86_400}
const COOKIE = "__Host-cryzo_view"
const STATE = "__Host-cryzo_state"
const encoder = new TextEncoder()

async function sign(key, text) {
  const imported = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(text)))
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

async function valid(env, purpose, token) {
  const [expires, signature] = (token ?? "").split(".")
  if (!env.CRYZO_VIEW_KEY || !signature || !(Number(expires) > Date.now() / 1000)) return false
  const expected = encoder.encode(await sign(env.CRYZO_VIEW_KEY, purpose + "." + SLUG + "." + expires))
  const given = encoder.encode(signature)
  // Compared in constant time, so response timing reveals nothing about the right signature.
  return expected.byteLength === given.byteLength && expected.reduce((difference, byte, index) => difference | (byte ^ given[index]), 0) === 0
}

function page(status, title, text, action) {
  const html = "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>" + title +
    "</title><body style='font:16px system-ui;max-width:32rem;margin:20vh auto;padding:0 1.5rem;color:#222'><h1 style='font-size:1.25rem'>" +
    title + "</h1><p>" + text + "</p>" + (action
      ? "<p><a href='/__cryzo/signin' style='display:inline-block;padding:.6rem 1rem;border-radius:.6rem;background:#111;color:#fff;text-decoration:none'>Sign in with Cryzo</a></p>"
      : "")
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } })
}

function cookies(request, name) {
  const found = (request.headers.get("Cookie") ?? "").split(/;\\s*/).find((part) => part.startsWith(name + "="))
  return found?.slice(name.length + 1)
}

async function admit(env) {
  const expires = Math.floor(Date.now() / 1000) + VISIT
  const visit = expires + "." + (await sign(env.CRYZO_VIEW_KEY, "visit." + SLUG + "." + expires))
  return new Response(null, {
    status: 303,
    headers: { Location: "/", "Cache-Control": "no-store", "Set-Cookie": COOKIE + "=" + visit + "; Max-Age=" + VISIT + "; Path=/; Secure; HttpOnly; SameSite=Lax" },
  })
}

// Invited people sign in with Cryzo here; Cryzo says whether their address was invited.
async function signin(request, env) {
  const url = new URL(request.url)
  const back = url.origin + "/__cryzo/callback"
  if (url.pathname === "/__cryzo/signin") {
    const state = crypto.randomUUID()
    const target = new URL(env.CRYZO_AUTH_URL + "/apps/authorize")
    target.search = new URLSearchParams({ response_type: "code", client_id: SLUG, redirect_uri: back, state }).toString()
    return new Response(null, {
      status: 302,
      headers: { Location: target.toString(), "Cache-Control": "no-store", "Set-Cookie": STATE + "=" + state + "; Max-Age=600; Path=/; Secure; HttpOnly; SameSite=Lax" },
    })
  }
  const state = cookies(request, STATE)
  if (!state || url.searchParams.get("state") !== state || !url.searchParams.get("code"))
    return page(400, "Sign-in didn't finish", "Open the app's address and sign in again.")
  const token = await fetch(env.CRYZO_AUTH_URL + "/apps/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: url.searchParams.get("code"), redirect_uri: back, client_id: SLUG, client_secret: env.CRYZO_CLIENT_SECRET ?? "" }),
  }).then((response) => response.json()).catch(() => ({}))
  if (!token.access_token) return page(400, "Sign-in didn't finish", "Open the app's address and sign in again.")
  const access = await fetch(env.CRYZO_AUTH_URL + "/apps/access", { method: "POST", headers: { Authorization: "Bearer " + token.access_token } })
    .then((response) => response.json()).catch(() => ({}))
  if (!access.allowed)
    return page(403, "You don't have access", "This app is private. Ask its owner to invite " + String(access.email ?? "your address").replace(/[<>&"']/g, "") + ".")
  return admit(env)
}

function first(path) {
  if (FIRST === true) return true
  if (!Array.isArray(FIRST)) return false
  const matches = (rule) => new RegExp("^" + rule.replace(/[.+?^\${}()|[\\]\\\\]/g, "\\\\$&").replaceAll("*", ".*") + "$").test(path)
  return FIRST.some((rule) => !rule.startsWith("!") && matches(rule)) && !FIRST.some((rule) => rule.startsWith("!") && matches(rule.slice(1)))
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    if (url.pathname === "/__cryzo/open") {
      if (!(await valid(env, "open", url.searchParams.get("t"))))
        return page(403, "This link has expired", "Open the app again from Cryzo to get a new link.")
      return admit(env)
    }
    if (url.pathname === "/__cryzo/signin" || url.pathname === "/__cryzo/callback") return signin(request, env)
    if (!(await valid(env, "visit", cookies(request, COOKIE))))
      return page(401, "This app is private", "Only its owner and people they invite can open it.", true)
${server ? `    if (first(url.pathname) || (request.method !== "GET" && request.method !== "HEAD")) return app.fetch(request, env, ctx)
    const asset = await env.ASSETS.fetch(request)
    return asset.status === 404 ? app.fetch(request, env, ctx) : asset` : "    return env.ASSETS.fetch(request)"}
  },${server ? `
  // Scheduled jobs come from Cloudflare, not a visitor, so they skip the gate.
  scheduled(controller, env, ctx) {
    return app.scheduled?.(controller, env, ctx)
  },` : ""}
}
`
}

// How many scheduled jobs one app can have: enough for reminders and digests.
export const MAX_SCHEDULES = 3

/** The app's cron schedules (Wrangler's `triggers.crons`), checked at the HTTP boundary. */
export function readSchedules(value: unknown) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > MAX_SCHEDULES) throw new Error(`An app can have up to ${MAX_SCHEDULES} schedules.`)
  return value.map((cron) => {
    const schedule = typeof cron === "string" ? cron.trim().replace(/\s+/g, " ") : ""
    if (schedule.length > 100 || !/^\S+( \S+){4}$/.test(schedule)) throw new Error(`${JSON.stringify(cron)} isn't a schedule like "0 9 * * *".`)
    return schedule
  })
}

// How many of their own domains one app can have.
export const MAX_DOMAINS = 3

/** Why `hostname` can't be added as an app's own domain, or undefined when it can. */
export function hostnameProblem(hostname: string, appDomain: string) {
  if (hostname.length > 253 || !/^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/.test(hostname))
    return "Enter a domain like app.example.com, without https:// or a path."
  if (!/[a-z]/.test(hostname.split(".").at(-1)!)) return "Enter a domain name, not an IP address."
  if (hostname === appDomain || hostname.endsWith("." + appDomain)) return `Addresses on ${appDomain} come with publishing.`
  return undefined
}

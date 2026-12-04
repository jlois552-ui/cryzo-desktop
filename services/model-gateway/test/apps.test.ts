import { afterAll, describe, expect, test } from "bun:test"
import { convexTest } from "convex-test"
import schema from "../convex/schema"
import { internal } from "../convex/_generated/api"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  GATE_MODULE,
  gateModule,
  manifestProblem,
  readAssetRouting,
  readMigrations,
  readModules,
  readStorage,
  readSchedules,
  readVisibility,
  secretProblem,
  slugProblem,
  viewLink,
  type AssetRouting,
} from "../convex/lib/apps"
import { domainProblem, priced } from "../convex/lib/domains"

const modules = {
  "../convex/apps/store.ts": () => import("../convex/apps/store"),
  "../convex/_generated/server.js": () => import("../convex/_generated/server"),
}

const hash = "0123456789abcdef0123456789abcdef"

describe("app addresses", () => {
  test("only hostname-safe, unreserved addresses are accepted", () => {
    expect(slugProblem("my-todo-app")).toBeUndefined()
    expect(slugProblem("ab")).toBeDefined()
    expect(slugProblem("My-App")).toBeDefined()
    expect(slugProblem("-app")).toBeDefined()
    expect(slugProblem("a--b")).toBeDefined()
    expect(slugProblem("www")).toBeDefined()
  })

  test("manifests must list safe paths with Cloudflare-style hashes", () => {
    expect(manifestProblem({ "/index.html": { hash, size: 10 } })).toBeUndefined()
    expect(manifestProblem({})).toBeDefined()
    expect(manifestProblem({ "index.html": { hash, size: 10 } })).toBeDefined()
    expect(manifestProblem({ "/../x": { hash, size: 10 } })).toBeDefined()
    expect(manifestProblem({ "/a.js": { hash: "xyz", size: 10 } })).toBeDefined()
    expect(manifestProblem({ "/a.mp4": { hash, size: 26 * 1024 * 1024 } })).toBeDefined()
  })
})

describe("published apps", () => {
  test("an address belongs to its first owner, who can republish it", async () => {
    const t = convexTest(schema, modules)
    await t.mutation(internal.apps.store.claim, { user: "ana", slug: "notes", script: "app-notes" })
    await t.mutation(internal.apps.store.update, { user: "ana", slug: "notes", database: "db1" })
    const again = await t.mutation(internal.apps.store.claim, { user: "ana", slug: "notes", script: "app-notes" })
    expect(again.database).toBe("db1")
    await expect(t.mutation(internal.apps.store.claim, { user: "ben", slug: "notes", script: "app-notes" })).rejects.toThrow("taken")
    expect(await t.query(internal.apps.store.get, { user: "ben", slug: "notes" })).toBeNull()
  })

  test("FREE_APPS raises how many apps one account can have live", async () => {
    const t = convexTest(schema, modules)
    process.env.FREE_APPS = "2"
    try {
      await t.mutation(internal.apps.store.claim, { user: "ana", slug: "notes", script: "app-notes" })
      await t.mutation(internal.apps.store.claim, { user: "ana", slug: "shop", script: "app-shop" })
      const refused = await t.mutation(internal.apps.store.claim, { user: "ana", slug: "blog", script: "app-blog" }).catch((error) => error)
      expect(JSON.parse(refused.data).code).toBe("app_limit")
    } finally {
      delete process.env.FREE_APPS
    }
  })

  test("the free plan keeps one app live until it is unpublished", async () => {
    const t = convexTest(schema, modules)
    await t.mutation(internal.apps.store.claim, { user: "ana", slug: "notes", script: "app-notes" })
    const refused = await t.mutation(internal.apps.store.claim, { user: "ana", slug: "shop", script: "app-shop" }).catch((error) => error)
    // The code lets the desktop show the app list to unpublish from instead of a bare error.
    // convex-test hands back the serialized data that runMutation and runAction parse.
    expect(JSON.parse(refused.data)).toEqual({
      code: "app_limit",
      message: "The free plan includes 1 published app. Unpublish notes to publish a different one.",
    })
    await t.mutation(internal.apps.store.remove, { user: "ana", slug: "notes" })
    await t.mutation(internal.apps.store.claim, { user: "ana", slug: "shop", script: "app-shop" })
    expect(await t.query(internal.apps.store.list, { user: "ana" })).toEqual([{ slug: "shop", url: null, publishedAt: null, visibility: "public" }])
  })
})

describe("app server code", () => {
  test("modules keep their order and must have safe, unique names", () => {
    const code = [
      { name: "index.js", content: "import('./assets/a.js')" },
      { name: "assets/a.js", content: "export {}" },
    ]
    expect(readModules(code)).toEqual(code)
    expect(readModules(undefined)).toEqual([])
    expect(() => readModules([{ name: "../index.js", content: "" }])).toThrow()
    expect(() => readModules([{ name: "/index.js", content: "" }])).toThrow()
    expect(() => readModules([{ name: "index.ts", content: "" }])).toThrow()
    expect(() => readModules([code[0], code[0]])).toThrow()
  })

  test("routing keeps known settings and defaults to a single-page app", () => {
    expect(readAssetRouting({ not_found_handling: "single-page-application", run_worker_first: ["/api/*", "!/api/docs"] })).toEqual({
      not_found_handling: "single-page-application",
      run_worker_first: ["/api/*", "!/api/docs"],
    })
    expect(readAssetRouting({ not_found_handling: "bogus", run_worker_first: ["api"], directory: "../client" })).toEqual({
      not_found_handling: "single-page-application",
    })
    expect(readAssetRouting(undefined)).toEqual({ not_found_handling: "single-page-application" })
  })
})

describe("app secrets", () => {
  test("names are environment-style and Cryzo's own can't be replaced", () => {
    expect(secretProblem("OPENAI_API_KEY", "value")).toBeUndefined()
    expect(secretProblem("GOOGLE_CLIENT_ID")).toBeUndefined()
    expect(secretProblem("openai_key", "value")).toBeDefined()
    expect(secretProblem("1KEY", "value")).toBeDefined()
    expect(secretProblem("BETTER_AUTH_SECRET", "value")).toBeDefined()
    expect(secretProblem("APP_URL")).toBeDefined()
    expect(secretProblem("TOKEN", "")).toBeDefined()
    expect(secretProblem("TOKEN", "x".repeat(5 * 1024 + 1))).toBeDefined()
  })
})

describe("app storage", () => {
  test("bindings come from the app's settings, with a database by default", () => {
    expect(readStorage(undefined)).toEqual({ database: "DB" })
    expect(readStorage({ database: "DATA", files: "FILES" })).toEqual({ database: "DATA", files: "FILES" })
    expect(readStorage({ database: "bad name", files: "1X" })).toEqual({ database: "DB" })
  })

  test("migrations are SQL file names with SHA-256 hashes", () => {
    const hash = "a".repeat(64)
    expect(readMigrations([{ name: "0001_auth.sql", hash }])).toEqual([{ name: "0001_auth.sql", hash }])
    expect(readMigrations(undefined)).toEqual([])
    expect(() => readMigrations([{ name: "../0001.sql", hash }])).toThrow()
    expect(() => readMigrations([{ name: "0001.sql", hash: "short" }])).toThrow()
  })
})

describe("private apps", () => {
  const key = "k".repeat(64)
  const site = "https://notes.cryzo.dev"
  // Stands in for Cryzo's sign-in: code "friend" is an invited person, any other code isn't.
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/apps/token") {
        const form = new URLSearchParams(await request.text())
        if (form.get("client_secret") !== "client-secret" || form.get("redirect_uri") !== site + "/__cryzo/callback")
          return Response.json({ error: "invalid_client" }, { status: 401 })
        return Response.json({ access_token: "token-" + form.get("code") })
      }
      if (url.pathname === "/apps/access") {
        const friend = request.headers.get("authorization") === "Bearer token-friend"
        return Response.json({ allowed: friend, email: friend ? "friend@example.com" : "stranger@example.com" })
      }
      return new Response("", { status: 404 })
    },
  })
  const auth = `http://localhost:${server.port}`
  afterAll(() => server.stop(true))

  // Loads the real gate in front of a stand-in app whose server and static files say who answered.
  async function gate(routing: AssetRouting, server = true) {
    const folder = await mkdtemp(path.join(tmpdir(), "cryzo-gate-"))
    await writeFile(path.join(folder, "index.js"), "export default { fetch: (request) => new Response('server ' + new URL(request.url).pathname) }")
    await writeFile(path.join(folder, GATE_MODULE), gateModule({ slug: "notes", main: server ? "index.js" : undefined, routing }))
    const module = (await import(path.join(folder, GATE_MODULE))).default as { fetch(request: Request, env: object, ctx: object): Promise<Response> }
    const env = {
      CRYZO_VIEW_KEY: key,
      CRYZO_AUTH_URL: auth,
      CRYZO_CLIENT_SECRET: "client-secret",
      ASSETS: { fetch: async (request: Request) => (new URL(request.url).pathname === "/missing" ? new Response("", { status: 404 }) : new Response("file")) },
    }
    return (url: string, init?: RequestInit) => module.fetch(new Request(url, init), env, {})
  }

  async function signedIn(open: (url: string, init?: RequestInit) => Promise<Response>) {
    const response = await open(await viewLink(site, "notes", key))
    expect(response.status).toBe(303)
    expect(response.headers.get("Location")).toBe("/")
    const cookie = response.headers.get("Set-Cookie")!
    expect(cookie).toContain("HttpOnly")
    expect(cookie).toContain("Secure")
    return { headers: { Cookie: cookie.split(";")[0] } }
  }

  test("new apps are private unless the user makes them public", () => {
    expect(readVisibility(undefined)).toBe("private")
    expect(readVisibility("public")).toBe("public")
    expect(readVisibility("anything")).toBe("private")
    expect(secretProblem("CRYZO_VIEW_KEY", "x")).toBeDefined()
  })

  test("scheduled jobs reach a private app's own code, and schedules are checked", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "cryzo-gate-"))
    await writeFile(path.join(folder, "index.js"), "export default { fetch: () => new Response(''), scheduled: (controller) => 'ran ' + controller.cron }")
    await writeFile(path.join(folder, GATE_MODULE), gateModule({ slug: "notes", main: "index.js", routing: { not_found_handling: "none" } }))
    const module = (await import(path.join(folder, GATE_MODULE))).default as { scheduled(controller: object, env: object, ctx: object): unknown }
    expect(module.scheduled({ cron: "0 9 * * *" }, {}, {})).toBe("ran 0 9 * * *")
    expect(readSchedules(undefined)).toEqual([])
    expect(readSchedules([" 0  9 * * * "])).toEqual(["0 9 * * *"])
    expect(() => readSchedules(["every day"])).toThrow()
    expect(() => readSchedules(["* * * * *", "* * * * *", "* * * * *", "* * * * *"])).toThrow()
  })

  test("only a browser that opened the owner's link gets in", async () => {
    const open = await gate({ not_found_handling: "single-page-application", run_worker_first: ["/api/*"] })
    expect((await open(site + "/")).status).toBe(401)
    expect((await open(site + "/api/notes")).status).toBe(401)
    const forged = (await viewLink(site, "notes", "other key")).replace("other", "")
    expect((await open(forged)).status).toBe(403)
    const expired = await viewLink(site, "notes", key, Date.now() - 8 * 86_400_000)
    expect((await open(expired)).status).toBe(403)
    const visit = await signedIn(open)
    expect(await (await open(site + "/", visit)).text()).toBe("file")
    expect((await open(site + "/", { headers: { Cookie: "__Host-cryzo_view=" + visit.headers.Cookie.split("=")[1].slice(0, -2) + "xx" } })).status).toBe(401)
  })

  test("a signed-in visit is routed as the app's own settings say", async () => {
    const open = await gate({ not_found_handling: "single-page-application", run_worker_first: ["/api/*", "!/api/docs"] })
    const visit = await signedIn(open)
    expect(await (await open(site + "/api/notes", visit)).text()).toBe("server /api/notes")
    expect(await (await open(site + "/api/docs", visit)).text()).toBe("file")
    expect(await (await open(site + "/missing", visit)).text()).toBe("server /missing")
    expect(await (await open(site + "/form", { ...visit, method: "POST" })).text()).toBe("server /form")
    const assetsOnly = await gate({ not_found_handling: "single-page-application" }, false)
    expect(await (await assetsOnly(site + "/missing", await signedIn(assetsOnly))).status).toBe(404)
  })

  test("invited people get in by signing in with Cryzo, and no one else does", async () => {
    const open = await gate({ not_found_handling: "single-page-application" })
    expect(await (await open(site + "/")).text()).toContain("/__cryzo/signin")
    const started = await open(site + "/__cryzo/signin")
    expect(started.status).toBe(302)
    const target = new URL(started.headers.get("Location")!)
    expect(target.origin + target.pathname).toBe(auth + "/apps/authorize")
    expect(target.searchParams.get("client_id")).toBe("notes")
    expect(target.searchParams.get("redirect_uri")).toBe(site + "/__cryzo/callback")
    const state = target.searchParams.get("state")!
    const cookie = { headers: { Cookie: started.headers.get("Set-Cookie")!.split(";")[0] } }
    // A callback that didn't start here (another state) is refused.
    expect((await open(`${site}/__cryzo/callback?code=friend&state=other`, cookie)).status).toBe(400)
    expect((await open(`${site}/__cryzo/callback?code=stranger&state=${state}`, cookie)).status).toBe(403)
    const admitted = await open(`${site}/__cryzo/callback?code=friend&state=${state}`, cookie)
    expect(admitted.status).toBe(303)
    const visit = { headers: { Cookie: admitted.headers.get("Set-Cookie")!.split(";")[0] } }
    expect(await (await open(site + "/", visit)).text()).toBe("file")
  })
})

describe("sharing and versions", () => {
  test("the owner and invited addresses may open a private app; unpublishing forgets both", async () => {
    const t = convexTest(schema, modules)
    await t.mutation(internal.apps.store.claim, { user: "ana", slug: "notes", script: "app-notes" })
    await t.mutation(internal.apps.store.invite, { slug: "notes", email: "ben@example.com" })
    await t.mutation(internal.apps.store.invite, { slug: "notes", email: "ben@example.com" })
    expect(await t.query(internal.apps.store.invites, { slug: "notes" })).toEqual(["ben@example.com"])
    expect(await t.query(internal.apps.store.allowed, { slug: "notes", user: "ana", email: "ana@example.com" })).toBe(true)
    expect(await t.query(internal.apps.store.allowed, { slug: "notes", user: "ben", email: "Ben@Example.com" })).toBe(true)
    expect(await t.query(internal.apps.store.allowed, { slug: "notes", user: "cal", email: "cal@example.com" })).toBe(false)
    await t.mutation(internal.apps.store.addVersion, { user: "ana", slug: "notes", versionId: "v1", visibility: "private" })
    await t.mutation(internal.apps.store.remove, { user: "ana", slug: "notes" })
    expect(await t.query(internal.apps.store.invites, { slug: "notes" })).toEqual([])
    expect(await t.query(internal.apps.store.versions, { slug: "notes" })).toEqual([])
  })

  test("each publish is numbered and only the latest 20 are kept", async () => {
    const t = convexTest(schema, modules)
    for (let index = 1; index <= 22; index++)
      await t.mutation(internal.apps.store.addVersion, { user: "ana", slug: "notes", versionId: `v${index}`, visibility: "public" })
    const kept = await t.query(internal.apps.store.versions, { slug: "notes" })
    expect(kept.length).toBe(20)
    expect(kept[0]!.number).toBe(22)
    expect(kept.at(-1)!.versionId).toBe("v3")
  })
})

describe("buying domains", () => {
  test("only plain second-level names can be bought", () => {
    expect(domainProblem("mycoolapp.com")).toBeUndefined()
    expect(domainProblem("www.mycoolapp.com")).toBeDefined()
    expect(domainProblem("https://mycoolapp.com")).toBeDefined()
    expect(domainProblem("-bad.com")).toBeDefined()
  })

  test("prices include Cryzo's margin to the cent, and unavailable names say why", () => {
    const [open, taken] = priced(
      [
        { domain: "a.com", registrable: true, currency: "USD", registration: "10.46", renewal: "10.46" },
        { domain: "b.com", registrable: false, reason: "domain_unavailable", currency: "USD" },
      ],
      1.5,
    )
    expect(open).toEqual({ domain: "a.com", available: true, price: "11.96", renewal: "11.96", currency: "USD", reason: null })
    expect(taken).toMatchObject({ available: false, price: null, reason: "taken" })
  })
})

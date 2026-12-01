import { describe, expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { httpRouter } from "convex/server"
import schema from "../convex/schema"
import { internal } from "../convex/_generated/api"
import { hostnameProblem } from "../convex/lib/apps"
import { pkceMatches, readAuthorize, redirectAllowed, sha256, subject } from "../convex/lib/signin"

process.env.BETTER_AUTH_SECRET = "s".repeat(32)
process.env.SITE_URL = "https://gateway.example"

const modules = {
  "../convex/apps/signin.ts": () => import("../convex/apps/signin"),
  "../convex/http.ts": async () => {
    const { token, userinfo } = await import("../convex/apps/signin")
    const http = httpRouter()
    http.route({ path: "/apps/token", method: "POST", handler: token })
    http.route({ path: "/apps/userinfo", method: "GET", handler: userinfo })
    return { default: http }
  },
  "../convex/_generated/server.js": () => import("../convex/_generated/server"),
}

const redirect = "https://notes.cryzo.dev/api/auth/callback/cryzo"
const verifier = "v".repeat(43)
const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))))
  .replaceAll("+", "-")
  .replaceAll("/", "_")
  .replace(/=+$/, "")
const profile = { email: "ana@example.com", name: "Ana" }

async function app(slug = "notes") {
  const t = convexTest(schema, modules)
  await t.run(async (ctx) => {
    await ctx.db.insert("cloudApps", { user: "owner", slug, script: `app-${slug}`, secret: true, url: `https://${slug}.cryzo.dev`, signinHash: await sha256("client-secret") })
  })
  return t
}

async function code(t: Awaited<ReturnType<typeof app>>, value: string, fields: { challenge?: string; expiresAt?: number } = {}) {
  await t.mutation(internal.apps.signin.issue, {
    kind: "code",
    hash: await sha256(value),
    slug: "notes",
    user: "user-1",
    redirect,
    profile,
    expiresAt: Date.now() + 60_000,
    ...fields,
  })
}

const exchange = (t: Awaited<ReturnType<typeof app>>, fields: Record<string, string>) =>
  t.fetch("/apps/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: "notes", client_secret: "client-secret", redirect_uri: redirect, ...fields }).toString(),
  })

describe("Sign in with Cryzo", () => {
  test("authorization requests must name an app, ask for a code and return over HTTPS", () => {
    const params = (extra: Record<string, string>) => new URLSearchParams({ client_id: "notes", response_type: "code", redirect_uri: redirect, state: "s", ...extra })
    expect(readAuthorize(params({}))).toEqual({ slug: "notes", redirect, state: "s" })
    expect(readAuthorize(params({ code_challenge: challenge, code_challenge_method: "S256" }))).toEqual({ slug: "notes", redirect, state: "s", challenge })
    expect(typeof readAuthorize(params({ response_type: "token" }))).toBe("string")
    expect(typeof readAuthorize(params({ redirect_uri: "http://notes.cryzo.dev/cb" }))).toBe("string")
    expect(typeof readAuthorize(params({ code_challenge: challenge }))).toBe("string")
    expect(typeof readAuthorize(params({ client_id: "../x" }))).toBe("string")
  })

  test("a code only goes back to the app's own addresses", () => {
    const origins = ["https://notes.cryzo.dev", "https://notes.example.com"]
    expect(redirectAllowed(redirect, origins)).toBe(true)
    expect(redirectAllowed("https://notes.example.com/api/auth/callback/cryzo", origins)).toBe(true)
    expect(redirectAllowed("https://evil.example/cb", origins)).toBe(false)
    expect(redirectAllowed("https://notes.cryzo.dev.evil.example/cb", origins)).toBe(false)
  })

  test("a visitor's ID differs on every app and stays the same on one", async () => {
    const secret = "s".repeat(32)
    expect(await subject(secret, "notes", "u1")).toBe(await subject(secret, "notes", "u1"))
    expect(await subject(secret, "notes", "u1")).not.toBe(await subject(secret, "todo", "u1"))
    expect(await pkceMatches(verifier, challenge)).toBe(true)
    expect(await pkceMatches("w".repeat(43), challenge)).toBe(false)
  })

  test("the app trades a code once for a token, then reads the visitor's name and email", async () => {
    const t = await app()
    await code(t, "code-1", { challenge })
    const response = await exchange(t, { code: "code-1", code_verifier: verifier })
    expect(response.status).toBe(200)
    const tokens = (await response.json()) as { access_token: string; token_type: string }
    expect(tokens.token_type).toBe("Bearer")
    const user = await t.fetch("/apps/userinfo", { headers: { Authorization: `Bearer ${tokens.access_token}` } })
    const sub = await subject("s".repeat(32), "notes", "user-1")
    expect(await user.json()).toEqual({ sub, id: sub, email: "ana@example.com", email_verified: true, name: "Ana" })
    expect((await exchange(t, { code: "code-1", code_verifier: verifier })).status).toBe(400)
  })

  test("a wrong secret, verifier, redirect or an expired code gets nothing", async () => {
    const t = await app()
    await code(t, "a")
    expect((await exchange(t, { code: "a", client_secret: "wrong" })).status).toBe(401)
    await code(t, "b", { challenge })
    expect((await exchange(t, { code: "b", code_verifier: "w".repeat(43) })).status).toBe(400)
    await code(t, "c")
    expect((await exchange(t, { code: "c", redirect_uri: "https://notes.cryzo.dev/other" })).status).toBe(400)
    await code(t, "d", { expiresAt: Date.now() - 1 })
    expect((await exchange(t, { code: "d" })).status).toBe(400)
    expect((await t.fetch("/apps/userinfo", { headers: { Authorization: "Bearer nothing" } })).status).toBe(401)
  })
})

describe("custom domains", () => {
  test("only real domain names off the app domain can be added", () => {
    expect(hostnameProblem("app.example.com", "cryzo.dev")).toBeUndefined()
    expect(hostnameProblem("example.com", "cryzo.dev")).toBeUndefined()
    expect(hostnameProblem("https://example.com", "cryzo.dev")).toBeDefined()
    expect(hostnameProblem("example.com/path", "cryzo.dev")).toBeDefined()
    expect(hostnameProblem("localhost", "cryzo.dev")).toBeDefined()
    expect(hostnameProblem("10.0.0.1", "cryzo.dev")).toBeDefined()
    expect(hostnameProblem("notes.cryzo.dev", "cryzo.dev")).toBeDefined()
    expect(hostnameProblem("-bad.example.com", "cryzo.dev")).toBeDefined()
  })
})

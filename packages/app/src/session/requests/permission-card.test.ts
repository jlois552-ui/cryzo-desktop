import { describe, expect, test } from "bun:test"
import type { PermissionRequest } from "@opencode/client/promise"
import type { useLanguage } from "@/runtime/i18n/language"
import { dict } from "@/runtime/i18n/en"
import { dict as ui } from "@opencode/ui/i18n/en"
import { permissionAlways, permissionCard, permissionOnce } from "./permission-card"

const words: Record<string, string> = { ...ui, ...dict }

const t = ((key: string, values: Record<string, string> = {}) =>
  words[key].replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name])) as ReturnType<typeof useLanguage>["t"]

const request = (
  action: string,
  resource: string,
  operation: Record<string, string>,
  save: string[] = [],
  metadata: Record<string, boolean | string> = {},
): PermissionRequest => ({
  id: "per_1",
  sessionID: "ses_1",
  action,
  resources: [resource],
  save,
  metadata: { operation: { tool: action, ...operation }, ...metadata },
})

describe("permission card", () => {
  test("asks about a file by name and shows where it is", () => {
    const edit = request("write", "src/client/App.tsx", { path: "src/client/App.tsx" }, ["write"])

    expect(permissionCard(edit, t).title).toBe("Allow Cryzo to edit App.tsx?")
    expect(permissionCard(edit, t).code).toBe("src/client/App.tsx")
    expect(permissionAlways(edit, t)).toBe("Allow edits in this chat")

    const create = request("write", "index.html", { path: "index.html" }, ["write"], { creates: true })

    expect(permissionCard(create, t).title).toBe("Allow Cryzo to create index.html?")
    expect(permissionCard(create, t).code).toBeUndefined()
  })

  test("says why a command runs and what allowing it covers", () => {
    const run = request("shell", "npm run build", { reason: "Checks that the app builds." }, ["npm run build"])

    expect(permissionCard(run, t)).toMatchObject({
      title: "Allow Cryzo to run this command?",
      detail: "Checks that the app builds.",
      code: "npm run build",
    })
    expect(permissionAlways(run, t)).toBe("Allow npm run build in this chat")

    const long = "powershell -Command Get-ChildItem -Recurse"

    expect(permissionAlways(request("shell", long, {}, [long]), t)).toBe("Allow this command in this chat")
  })

  test("never shows raw data for a new app", () => {
    const starter = request("app_starter", '{"name":"Habit Tracker","tool":"app_starter"}', { name: "Habit Tracker" })

    expect(JSON.stringify(permissionCard(starter, t))).not.toContain("app_starter")
    expect(permissionCard(starter, t).title).toBe("Allow Cryzo to create a new app called Habit Tracker?")
  })

  test("outside accounts and secret files only offer one yes", () => {
    const push = request("shell", "git push", {}, ["git push"], { outside: "your Git host" })

    expect(permissionAlways(push, t)).toBeUndefined()
    expect(permissionAlways(request("read", ".env", { path: ".env" }, [], { secret: true }), t)).toBeUndefined()
    expect(permissionOnce(push, t)).toBe("Allow once")
    expect(permissionOnce(request("browser", "x", { site: "example.com" }), t)).toBe("Allow")
  })
})

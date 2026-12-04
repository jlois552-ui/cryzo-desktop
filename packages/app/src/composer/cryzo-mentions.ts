import { createStore } from "solid-js/store"
import { authTokenFromCredentials } from "@/runtime/server/api"
import type { Platform } from "@/runtime/platform/platform"
import type { ComposerSuggestion } from "./types"

type LocalApp = { name: string; directory: string }
type Server = { id: string; name: string; enabled: boolean; status: string }

/**
 * What `@` offers beyond files and agents, as ChatGPT's composer offers @Sites and connectors:
 * "Build an app", the user's apps in their Cryzo Apps folder, and the MCP servers that are on.
 * Both lists come from the local engine and refresh each time the menu opens.
 */
export function createCryzoMentions(input: {
  url: () => string
  password: () => string | undefined
  directory: () => string
  platform: Platform
  text: { build: string; app: string; server: string }
}) {
  const [state, setState] = createStore({ apps: [] as LocalApp[], servers: [] as Server[] })

  const get = async (path: string) => {
    const password = input.password()
    const response = await (input.platform.fetch ?? fetch)(`${input.url()}${path}`, {
      headers: password ? { Authorization: `Basic ${authTokenFromCredentials({ password })}` } : {},
    })
    if (!response.ok) throw new Error(String(response.status))
    return (await response.json()) as Record<string, unknown>
  }

  const refresh = () => {
    void get("/api/cryzo/apps/local").then(
      (data) => setState("apps", Array.isArray(data.apps) ? (data.apps as LocalApp[]) : []),
      () => undefined,
    )
    void get(`/api/cryzo/mcp?directory=${encodeURIComponent(input.directory())}`).then(
      (data) => setState("servers", Array.isArray(data.installed) ? (data.installed as Server[]) : []),
      () => undefined,
    )
  }

  const items = (): ComposerSuggestion[] => [
    { id: "app:new", kind: "app", label: "@App", description: input.text.build },
    ...state.apps
      .filter((app) => app.directory !== input.directory())
      .map((app) => ({
        id: `app:${app.directory}`,
        kind: "app" as const,
        label: `@${app.name}`,
        description: input.text.app,
        path: app.directory,
        mention: {
          type: "file" as const,
          path: app.directory,
          content: `@${app.name}`,
          start: 0,
          end: 0,
          mime: "application/x-directory",
          filename: app.name,
        },
      })),
    ...state.servers
      .filter((server) => server.enabled && server.status === "connected")
      .map((server) => ({
        id: `mcp:${server.id}`,
        kind: "mcp" as const,
        label: `@${server.name}`,
        description: input.text.server,
        insert: `@${server.name}`,
      })),
  ]

  return { items, refresh }
}

/** The draft's own words with the typed `@…` that opened the menu taken out. */
export function requestText(text: string) {
  const typed = [...text.matchAll(/(^|\s)@[^\s@]*/g)].at(-1)
  if (typed?.index === undefined) return text.trim()
  const start = typed.index + typed[1]!.length
  return (text.slice(0, start) + text.slice(typed.index + typed[0].length))
    .replace(/ {2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .trim()
}

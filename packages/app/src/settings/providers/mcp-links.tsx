import { createSignal, onCleanup, onMount } from "solid-js"
import { Option, Schema } from "effect"
import { useSettingsSurface } from "@/settings/surface"

declare global {
  interface Window {
    /** cryzo:// links the desktop shell received and no one has taken yet. */
    cryzoLinks?: string[]
  }
}

const Config = Schema.Struct({
  url: Schema.optional(Schema.String),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  command: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Array(Schema.String)),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})
const decodeConfig = Schema.decodeUnknownOption(Schema.StringFromBase64.pipe(Schema.decodeTo(Schema.fromJsonString(Config))))

export type InstallLink = { name: string } & typeof Config.Type

/**
 * Reads an install link: `cryzo://mcp/install?name=…&config=…`, where config is the server's
 * mcp.json entry in base64, as Cursor's `cursor://anysphere.cursor-deeplink/mcp/install` links
 * carry it. Cursor's links are accepted too, so its "Add to Cursor" buttons work when pasted.
 */
export function parseInstallLink(text: string): InstallLink | undefined {
  const url = URL.parse(text.trim())
  if (!url) return
  const path = `${url.host}${url.pathname}`.replace(/\/+$/, "")
  const known =
    (url.protocol === "cryzo:" && path === "mcp/install") ||
    (url.protocol === "cursor:" && path === "anysphere.cursor-deeplink/mcp/install")
  const name = url.searchParams.get("name")?.trim()
  const config = url.searchParams.get("config")
  if (!known || !name || !config) return
  // An unescaped "+" in the base64 arrives as a space.
  const decoded = decodeConfig(config.replaceAll(" ", "+"))
  if (Option.isNone(decoded) || !decoded.value.url === !decoded.value.command) return
  return { name: name.slice(0, 40), ...decoded.value }
}

const [pending, setPending] = createSignal<InstallLink | "invalid">()

/** The install link waiting for the MCP settings to confirm it, if any. */
export const pendingInstallLink = pending
export const clearInstallLink = () => setPending(undefined)

/** Takes cryzo:// links from the desktop shell and opens the MCP settings to confirm each one. */
export function McpLinks() {
  const settings = useSettingsSurface()
  const take = () => {
    const links = window.cryzoLinks?.splice(0) ?? []
    const mcp = links.filter((link) => link.startsWith("cryzo://mcp/"))
    if (!mcp.length) return
    setPending(parseInstallLink(mcp[mcp.length - 1]) ?? "invalid")
    settings.replace({ type: "root", tab: "extensions", subtab: "mcps" })
  }
  onMount(() => {
    take()
    window.addEventListener("cryzo:links", take)
  })
  onCleanup(() => window.removeEventListener("cryzo:links", take))
  return null
}

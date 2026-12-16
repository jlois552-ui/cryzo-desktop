import { expect, mock, test } from "bun:test"
import { createComponent, render } from "solid-js/web"
import { createRequire } from "node:module"
import { dict } from "@/runtime/i18n/en"

// Compile the card with the same Solid JSX transform as the desktop bundle.
const require = createRequire(import.meta.url)

const solid = createRequire(require.resolve("vite-plugin-solid"))

const { transformSync } = solid("@babel/core")

// This file runs with --isolate. Replace the shared hyperscript preload so Solid owns refs and mount effects.
Bun.plugin.clearAll()

Bun.plugin({
  name: "publish-card-solid",
  setup(build) {
    build.onLoad({ filter: /\.tsx$/ }, async (args) => ({
      contents: transformSync(await Bun.file(args.path).text(), {
        filename: args.path,
        presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
      }).code,
      loader: "js",
    }))
  },
})

const { ToolRegistry } = await import("@opencode/session-ui/tool-renderer")

const address = "https://dogs.example.test"
const owner = `${address}/owner-only`
const copied: string[] = []
const opened: string[] = []
const access = { visibility: "private" }

mock.module("@/runtime/i18n/language", () => ({ useLanguage: () => ({ t: (key: keyof typeof dict) => dict[key] }) }))
mock.module("@/runtime/server/client", () => ({ useServerSDK: () => ({ url: "http://localhost", http: {} }) }))
mock.module("@/runtime/platform/platform", () => ({
  usePlatform: () => ({
    fetch: async () => Response.json({ name: "Pawfolk", url: address, view: owner, visibility: access.visibility }),
    openExternal: (url: string) => opened.push(url),
    writeClipboardText: async (url: string) => copied.push(url),
  }),
}))
mock.module("@opencode/ui/context/dialog", () => ({
  useDialog: () => ({
    show: (_content: unknown, onClose: () => void) => {
      access.visibility = "public"
      onClose()
    },
  }),
}))
mock.module("@/shell/cloud/publish-dialog", () => ({ DialogPublish: () => null }))
await import("@/shell/cloud/publish-card")

test("the publish card opens the private view but copies only the public address after sharing", async () => {
  const card = ToolRegistry.render("publish")
  if (!card) throw new Error("Publish card not registered")
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(
    () => createComponent(card, {
      input: {},
      metadata: {},
      status: "completed",
      tool: "publish",
      output: JSON.stringify({ directory: "/work/dogs", published: true, slug: "dogs", url: address }),
    }),
    host,
  )
  const button = (label: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === label)
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(host.textContent).toContain("Pawfolk")
    expect(host.textContent).toContain("Only you can open this app")
    expect(button("Copy link")).toBeUndefined()
    button("Open")?.click()
    expect(opened).toEqual([owner])
    button("Share")?.click()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(host.textContent).toContain("Visible to everyone")
    button("Copy link")?.click()
    expect(copied).toEqual([address])
    expect(host.innerHTML).not.toContain(owner)
  } finally {
    dispose()
    host.remove()
  }
})

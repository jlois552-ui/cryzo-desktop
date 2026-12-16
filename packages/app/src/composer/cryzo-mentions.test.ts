import { expect, test } from "bun:test"
import { createStore } from "solid-js/store"
import { createCryzoMentions } from "./cryzo-mentions"
import { createComposerEditorActions } from "./editor/actions"
import type { ComposerPersistedState } from "./types"

test("selecting @App replaces only the trigger, keeping the idea and attachment in this draft", () => {
  const suggestions = createCryzoMentions({
    url: () => "",
    password: () => undefined,
    directory: () => "/work",
    platform: {},
    text: { build: "Build an app", app: "Your app", server: "Server" },
  })
  const app = suggestions.items().find((item) => item.id === "app:new")
  if (!app?.mention) throw new Error("Missing app mention")
  const draft = createComposerEditorActions(
    createStore<ComposerPersistedState>({
      prompt: [
        { type: "text", content: "Dogs @ap", start: 0, end: 8 },
        { type: "image", id: "logo", filename: "logo.png", mime: "image/png", blob: { id: "logo", url: "blob:logo" } },
      ],
      cursor: 8,
      context: { items: [] },
    }),
  )
  draft.addMention(app.mention)
  draft.addText("gallery")
  expect(draft.state.prompt).toMatchObject([
    { type: "text", content: "Dogs " },
    { type: "app", content: "@App", start: 5, end: 9 },
    { type: "text", content: " gallery" },
    { type: "image", id: "logo" },
  ])
})

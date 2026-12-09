import { onCleanup, Show } from "solid-js"
import { MenuItem, Panel, Plugin, usePanel, type PanelTab } from "@opencode/plugin/gui"
import { builtinCatalog } from "@opencode/plugin/gui/builtin"
import { browserPanel, DockedBrowser } from "./panel"

const definition = Plugin.define({
  i18n: builtinCatalog({ en: { "tab.title": "Browser" } }),
})

const setup: Plugin.Setup<typeof definition> = (ctx) => {
  const key = `${ctx.id}:main`
  const tab: PanelTab = {
    id: "main",
    get title() {
      return ctx.t("tab.title")
    },
    group: "browser",
  }

  // In a conversation the browser command and agent previews open this tab instead of the window-edge pane.
  onCleanup(
    browserPanel.dock((toggle) => {
      const session = ctx.sessions.current()
      if (!session || !browserPanel.available()) return false
      if (toggle) ctx.layout.toggle(key, session)
      else ctx.layout.open(key, session, { tab: "select" })
      return true
    }),
  )

  ctx.add(MenuItem, (): MenuItem | undefined => {
    const session = ctx.sessions.current()
    if (!session || !browserPanel.available()) return undefined
    return {
      menu: "session.panel",
      id: "open",
      title: ctx.t("tab.title"),
      icon: "globe",
      keybind: "browser.toggle",
      order: 15,
      opened: ctx.layout.state(key, session) !== "closed",
      run: () => ctx.layout.open(key, session, { tab: "select" }),
    }
  })

  ctx.add(Panel, {
    id: "main",
    region: "side",
    list: (input) => (input.open.includes("main") && browserPanel.available() ? [tab] : []),
    render: (props) => <View onClose={() => ctx.layout.close(key, props.session)} />,
  })
}

// The native page floats above the app, so it exists only while its tab is on screen: another tab, or the side
// panel closing, hides it.
function View(props: { onClose: () => void }) {
  const panel = usePanel()
  return (
    <Show when={panel.visible()}>
      <DockedBrowser onClose={props.onClose} />
    </Show>
  )
}

/** Cryzo's browser as a tab of the conversation's side panel, opened from its + menu, like Files and Terminal. */
export const browserTab = { ...definition, windowEntry: () => Promise.resolve({ default: setup }) }

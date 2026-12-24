import { createEffect, createRoot, For, on, onCleanup, onMount, Show } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { Portal } from "solid-js/web"
import { resolveAddress } from "@opencode/gui-plugins/browser/address"
import {
  bare,
  completes,
  highlight,
  recordable,
  remember,
  suggest,
  type Visit,
} from "@opencode/gui-plugins/browser/history"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { ResizeHandle } from "@opencode/ui/resize-handle"
import { useLanguage } from "@/runtime/i18n/language"
import { type BrowserPane, usePlatform } from "@/runtime/platform/platform"
import { showToast } from "@/shell/notifications/toast"
import { BrowserInspector } from "./inspector"
import { browserSelection, type BrowserSelection } from "./notes"
import { createBrowserSurface } from "./surface"

const lastUrlKey = "cryzo.browser.url"
const tabsKey = "cryzo.browser.tabs"
const historyKey = "cryzo.browser.history"
const inspectorWidth = 280
const browserSurface = createBrowserSurface((error) => console.error("Browser pane operation failed", error))

type Tab = { id: string; url: string; title: string; loading?: boolean; failed?: boolean }

/** Whether the browser pane is open and in select mode; shared by the shell, its commands and the pane. */
export const browserPanel = createRoot(() => {
  const [state, setState] = createStore({
    open: false,
    selecting: false,
    /** An address another part of the app asked the pane to show, such as a preview; `at` repeats a request. */
    request: undefined as { url: string; at: number } | undefined,
    /** The conversation in view. The pane belongs to it, as Claude's preview does. */
    session: "",
    /** The pane is showing as a Browser tab in the conversation's side panel. */
    docked: false,
    /** This host draws the native pane; the phone and the web do not. */
    available: false,
  })
  // Conversations that had the pane open when the user left them, and the preview each one's agent last started.
  const openIn = new Set<string>()
  const previews = new Map<string, string | undefined>()
  // Inside a conversation the side panel's Browser tab hosts the pane; it answers false elsewhere, as on Home.
  let dock: ((toggle: boolean) => boolean) | undefined
  let claimed = 0
  const show = (url: string) => {
    setState("request", { url, at: Date.now() })
    if (!dock?.(false)) setState("open", true)
  }
  return {
    open: () => state.open,
    toggle: () => {
      if (!dock?.(true)) setState("open", (open) => !open)
    },
    close: () => setState({ open: false, selecting: false }),
    request: () => state.request,
    /** The latest request once: a pane mounting again must not reopen an address it already showed. */
    claim: () => {
      const request = state.request
      if (!request || request.at <= claimed) return
      claimed = request.at
      return request
    },
    openAt: show,
    /** Lets the side panel's Browser tab host the pane; returns the release. */
    dock: (open: (toggle: boolean) => boolean) => {
      dock = open
      return () => {
        if (dock === open) dock = undefined
      }
    },
    docked: () => state.docked,
    available: () => state.available,
    setAvailable: (available: boolean) => setState("available", available),
    // One native pane: the tab taking it closes the window-edge pane.
    setDocked: (docked: boolean) => setState(docked ? { docked, open: false } : { docked }),
    /**
     * Follows the conversation in view and its latest preview. Switching conversations restores the pane as that
     * conversation left it; a preview its agent starts opens the pane there, never in another conversation.
     */
    follow: (session: string, preview: string | undefined) => {
      if (session !== state.session) {
        if (state.session && state.open) openIn.add(state.session)
        if (state.session && !state.open) openIn.delete(state.session)
        previews.set(session, preview)
        setState({ session, open: openIn.has(session), selecting: false })
        if (openIn.has(session) && preview) show(preview)
        return
      }
      if (!preview || preview === previews.get(session)) return
      previews.set(session, preview)
      // The host already asked for this page as its server came up; loading it twice would lose what was typed there.
      if (state.request?.url === preview && Date.now() - state.request.at < 30_000) return
      show(preview)
    },
    selecting: () => state.selecting,
    toggleSelect: () => setState({ open: !state.docked, selecting: !state.selecting }),
    setSelecting: (selecting: boolean) => setState("selecting", selecting),
    /** Tabs whose native page exists; it outlives the pane closing, which only hides it. */
    created: new Set<string>(),
  }
})

export function BrowserPanel() {
  const platform = usePlatform()
  browserPanel.setAvailable(!!platform.browserPane)
  return (
    <Show when={browserPanel.open() && !browserPanel.docked() && platform.browserPane}>
      {(pane) => <Panel pane={pane()} />}
    </Show>
  )
}

/** The pane as the side panel's Browser tab; `onClose` closes that tab. */
export function DockedBrowser(props: { onClose: () => void }) {
  const platform = usePlatform()
  // Before the tab's pane mounts, so the closing window-edge pane hides the page before this one shows it.
  browserPanel.setDocked(true)
  onCleanup(() => browserPanel.setDocked(false))
  return <Show when={platform.browserPane}>{(pane) => <Panel pane={pane()} docked={props.onClose} />}</Show>
}

function Panel(props: { pane: BrowserPane; docked?: () => void }) {
  // Keep the handle after <Show> invalidates its accessor on unmount.
  const host = props.pane
  const language = useLanguage()
  const platform = usePlatform()
  const saved = readTabs()
  const [state, setState] = createStore({
    tabs: saved.tabs,
    active: saved.active,
    input: saved.tabs.find((tab) => tab.id === saved.active)?.url ?? "",
    /** The address field has focus; `typed` once the user changed its text. */
    editing: false,
    typed: false,
    choice: -1,
    /** A picture of the page shown in its place while the suggestions or a dialog overlap it. */
    still: undefined as string | undefined,
    obscured: false,
    /** A dialog is open: the native page sits above the app, so it would cover the dialog. */
    covered: false,
    expanded: false,
    batch: false,
    width: 520,
    selection: undefined as BrowserSelection | undefined,
    history: readHistory(),
  })
  let returnFocus = false
  const surface = browserSurface.claim(async () => {
    await host.hide(returnFocus)
    if (state.selection) await host.cancelEdit()
    await host.annotate(false, false, labels())
  })
  let anchor: HTMLDivElement | undefined
  let pane: HTMLElement | undefined
  let viewport: HTMLDivElement | undefined
  let address: HTMLInputElement | undefined
  let workspace: HTMLElement | undefined
  let lastPosition = ""
  let lastBounds = ""
  let boundsPending = false
  let shown: string | undefined
  let hidden = false
  let restoreOnFocus = false
  let navigation: { tab: string; url: string } | undefined
  const tabElements = new Map<string, HTMLDivElement>()
  let newTabButton: HTMLButtonElement | undefined

  // Measure positions as well as sizes. The dock can move without a resize (for example when switching shell tabs).
  const bounds = () => {
    if (!pane?.isConnected || !anchor?.isConnected || !viewport) return
    const target = state.expanded && workspace ? workspace : anchor
    const rect = target.getBoundingClientRect()
    const position = `${rect.left},${rect.top},${rect.width},${rect.height}`
    if (lastPosition !== position) {
      lastPosition = position
      pane.style.visibility = rect.width > 0 && rect.height > 0 ? "visible" : "hidden"
      pane.style.left = `${rect.left}px`
      pane.style.top = `${rect.top}px`
      pane.style.width = `${rect.width}px`
      pane.style.height = `${rect.height}px`
    }
    const page = viewport.getBoundingClientRect()
    const zoom = platform.webviewZoom?.() ?? 1
    const x = Math.ceil(Math.max(page.left, rect.left, 0) * zoom)
    const y = Math.ceil(Math.max(page.top, rect.top, 0) * zoom)
    const right = Math.floor(Math.min(page.right, rect.right, window.innerWidth) * zoom)
    const bottom = Math.floor(Math.min(page.bottom, rect.bottom, window.innerHeight) * zoom)
    if (right <= x || bottom <= y) return
    return { x, y, width: right - x, height: bottom - y }
  }
  const labels = () => ({
    comment: language.t("browser.picker.comment"),
    send: language.t("browser.picker.send"),
    add: language.t("browser.picker.add"),
    edit: language.t("browser.picker.edit"),
  })
  const active = () => state.tabs.find((tab) => tab.id === state.active)
  const onPage = (work: () => Promise<void>, id = state.active) =>
    surface.run(() => (id === state.active && shown === id ? work() : undefined))
  const visible = () => !state.covered && !state.obscured && active()?.url !== "about:blank" && !active()?.failed
  const suggestions = (): Visit[] => {
    if (!state.editing) return []
    if (!state.typed || !state.input.trim()) return state.history.slice(0, 8)
    return suggest(state.history, state.input, 8)
  }

  // Shows a tab's native page; its first showing creates it at the tab's address.
  const reveal = (tab: Tab) =>
    surface.run(async () => {
      if (tab.id !== state.active || state.covered) return
      const rect = bounds()
      if (!rect) return
      const request = navigation?.tab === tab.id ? navigation : undefined
      const url = request?.url
      const address = url ?? active()?.url ?? tab.url
      const create = !browserPanel.created.has(tab.id)
      if (shown !== tab.id || create || url || (hidden && address !== "about:blank" && !state.obscured)) {
        await host.show(tab.id, rect, create ? address : url)
        if (navigation === request) navigation = undefined
        browserPanel.created.add(tab.id)
        shown = tab.id
        hidden = false
        lastBounds = JSON.stringify(rect)
      }
      // A blank tab has a live page so it can navigate, but shows the app's Recents above it.
      if (address === "about:blank" || active()?.failed || state.covered || state.obscured) await hide()
      if (surface.current() && tab.id === state.active && browserPanel.selecting()) {
        await host.annotate(true, state.batch, labels())
      }
      return true
    })

  const hide = async () => {
    if (hidden) return
    await host.hide()
    hidden = true
  }

  const select = (id: string) => {
    const tab = state.tabs.find((item) => item.id === id)
    if (!tab || id === state.active) return
    closeInspector()
    setState({ active: id, input: tab.url === "about:blank" ? "" : tab.url, still: undefined, obscured: false })
    saveTabs()
    void reveal(tab)
  }

  const openTab = (url: string) => {
    const tab = { id: crypto.randomUUID(), url, title: "" }
    closeInspector()
    setState(
      produce((draft) => {
        draft.tabs.push(tab)
        draft.active = tab.id
        draft.input = url === "about:blank" ? "" : url
        draft.still = undefined
        draft.obscured = false
      }),
    )
    saveTabs()
    // A new blank tab starts in the address field, after its page has taken the window's focus.
    void reveal(tab).then((ready) => {
      if (ready && surface.current() && state.active === tab.id && url === "about:blank") address?.focus()
    })
  }

  const closeTab = (id: string) => {
    const index = state.tabs.findIndex((tab) => tab.id === id)
    if (index < 0) return
    if (navigation?.tab === id) navigation = undefined
    surface.discard(async () => {
      await host.closeTab(id)
      browserPanel.created.delete(id)
      if (shown === id) shown = undefined
    })
    const rest = state.tabs.filter((tab) => tab.id !== id)
    if (!rest.length) {
      setState("tabs", [])
      saveTabs()
      return closePanel()
    }
    setState("tabs", rest)
    if (id === state.active) {
      const next = rest[Math.min(index, rest.length - 1)]!
      setState({
        active: next.id,
        input: next.url === "about:blank" ? "" : next.url,
        still: undefined,
        obscured: false,
      })
      closeInspector()
      void reveal(next)
    }
    saveTabs()
  }

  const closePanel = () => {
    returnFocus = true
    browserPanel.close()
    props.docked?.()
  }

  // A request from elsewhere in the app reuses a tab already on that origin, else opens one.
  // A restored tab has no native page until it is shown, so it is created at the address; a shown
  // tab navigates only once it is the pane's active page.
  const openRequested = (url: string) => {
    const origin = originOf(url)
    const same = origin ? state.tabs.find((tab) => originOf(tab.url) === origin) : undefined
    if (!same) return openTab(url)
    if (same.id !== state.active) {
      closeInspector()
      setState({ active: same.id, input: url, still: undefined, obscured: false })
    }
    if (!browserPanel.created.has(same.id)) {
      setState("tabs", (tab) => tab.id === same.id, "url", url)
      saveTabs()
      return reveal({ ...same, url })
    }
    navigation = { tab: same.id, url }
    saveTabs()
    return reveal(same)
  }

  const go = (text: string) => {
    const url = resolveAddress(text)
    setState({ input: url === "about:blank" ? "" : url })
    address?.blur()
    void onPage(() => host.navigate(url))
  }

  // A page that never came has nothing to reload, so its address is asked for again.
  const reload = () => {
    const tab = active()
    void onPage(() => (tab?.failed ? host.navigate(tab.url) : host.reload()))
  }

  // The suggestions are drawn by the app, under the native page: while they show, a still of the page
  // takes its place.
  const startEditing = () => {
    setState({ editing: true, typed: false, choice: -1 })
    address?.select()
    const id = state.active
    if (!visible()) return
    void onPage(async () => {
      const shot = await host.still()
      if (!surface.current() || state.active !== id || !state.editing || document.activeElement !== address) return
      setState({ still: shot, obscured: true })
      await hide()
    }, id)
  }

  const stopEditing = () => {
    setState({ editing: false, typed: false, choice: -1 })
    if (document.activeElement !== address)
      setState("input", active()?.url === "about:blank" ? "" : (active()?.url ?? ""))
    if (state.covered || !state.obscured) return
    setState({ still: undefined, obscured: false })
    const tab = active()
    if (tab) void reveal(tab)
  }

  const closeInspector = () => {
    if (!state.selection) return
    setState({ selection: undefined, width: Math.max(320, state.width - inspectorWidth) })
  }

  onMount(() => {
    workspace = anchor?.closest<HTMLElement>('[data-slot="shell-workspace"]') ?? undefined
    const request = browserPanel.claim()
    if (!state.tabs.length) openTab(request?.url ?? (props.docked ? "about:blank" : readUrl()))
    else if (request) void openRequested(request.url)
    else void reveal(active()!)
    // Observe this panel only while visible. Coalesce geometry changes while the host is handling an earlier one.
    let frame = requestAnimationFrame(syncBounds)
    function syncBounds() {
      if (!surface.current()) return
      frame = requestAnimationFrame(syncBounds)
      const rect = bounds()
      const tab = active()
      if (boundsPending || !rect || !tab || state.covered) return
      if (shown !== tab.id || navigation?.tab === tab.id) {
        boundsPending = true
        void reveal(tab).finally(() => {
          boundsPending = false
        })
        return
      }
      const key = JSON.stringify(rect)
      if (!visible() || (key === lastBounds && !restoreOnFocus)) return
      boundsPending = true
      void onPage(async () => {
        if (!visible()) return
        if (restoreOnFocus) {
          restoreOnFocus = false
          await host.show(tab.id, rect)
        } else await host.bounds(rect)
        lastBounds = key
      }).finally(() => {
        boundsPending = false
      })
    }
    const onFocus = () => {
      // WebView2's child surface may have been repositioned by the window manager while unfocused.
      restoreOnFocus = true
    }
    window.addEventListener("focus", onFocus)
    const offs = [
      host.onLoading((tab) => {
        if (!surface.current()) return
        const failed = state.tabs.find((item) => item.id === tab)?.failed
        setState("tabs", (item) => item.id === tab, { loading: true, failed: false })
        if (failed && tab === state.active && visible()) void reveal(active()!)
      }),
      host.onFailed((tab, url) => {
        if (!surface.current() || !state.tabs.some((item) => item.id === tab)) return
        setState("tabs", (item) => item.id === tab, { url, title: "", loading: false, failed: true })
        saveTabs()
        if (tab !== state.active) return
        if (document.activeElement !== address) setState("input", url)
        closeInspector()
        void onPage(hide, tab)
      }),
      host.onLoaded((tab, url) => {
        const before = state.tabs.find((item) => item.id === tab)?.url
        if (!surface.current() || before === undefined) return
        const moved = before !== url
        setState("tabs", (item) => item.id === tab, { url, loading: false })
        saveTabs()
        if (tab !== state.active) return
        // A blank tab's hidden page shows once it leaves the Recents.
        if (before === "about:blank" && url !== "about:blank" && visible()) void reveal({ id: tab, url, title: "" })
        // A page finishing its load must not overwrite an address the user is still typing.
        if (document.activeElement !== address) setState("input", url === "about:blank" ? "" : url)
        saveUrl(url)
        if (recordable(url)) {
          const title = state.tabs.find((item) => item.id === tab)?.title ?? ""
          setState("history", remember(state.history, { url, title }))
          saveHistory(state.history)
        }
        // A reloaded page starts without the picker switched on; a new address also drops the edited element.
        if (browserPanel.selecting()) void onPage(() => host.annotate(true, state.batch, labels()), tab)
        if (moved) closeInspector()
      }),
      host.onTitle((tab, title) => {
        if (!surface.current() || !state.tabs.some((item) => item.id === tab)) return
        setState("tabs", (item) => item.id === tab, "title", title.slice(0, 200))
        saveTabs()
        // A title that arrives while a page loads belongs to the next address, which the load reports.
        const current = state.tabs.find((item) => item.id === tab)
        const url = current?.url
        if (!url || current.loading || !state.history.some((visit) => visit.url === url)) return
        setState("history", remember(state.history, { url, title }))
        saveHistory(state.history)
      }),
      host.onNewTab((url) => {
        if (surface.current()) openTab(url)
      }),
      host.onDownloaded((saved) => {
        if (!surface.current()) return
        showToast({
          title: language.t(saved ? "browser.downloaded" : "browser.downloadFailed"),
          variant: saved ? "success" : "error",
        })
      }),
      host.onSelection((raw) => {
        if (!surface.current()) return
        const selection = browserSelection(raw)
        if (!selection) return
        setState({ selection, width: state.selection ? state.width : state.width + inspectorWidth })
      }),
    ]
    onCleanup(() => {
      cancelAnimationFrame(frame)
      window.removeEventListener("focus", onFocus)
      offs.forEach((off) => off())
      surface.release()
    })
  })

  // Dialogs are drawn by the app, under the native page: while one is open, a still of the page takes its place.
  const dialog = useDialog()
  createEffect(
    on(
      () => !!dialog.active,
      (open) => {
        if (open) {
          setState("covered", true)
          return void onPage(async () => {
            const shot = hidden ? undefined : await host.still()
            if (!surface.current() || !state.covered) return
            if (shot) setState("still", shot)
            await hide()
          })
        }
        setState("covered", false)
        if (state.editing) return
        setState("still", undefined)
        const tab = active()
        if (tab) void reveal(tab)
      },
      { defer: true },
    ),
  )

  // With more tabs than fit, the one in view stays in the strip.
  createEffect(
    on(
      () => [state.active, state.tabs.length],
      () =>
        requestAnimationFrame(() =>
          tabElements.get(state.active)?.scrollIntoView({ block: "nearest", inline: "nearest" }),
        ),
    ),
  )

  // A later request while the pane is open opens it in a tab.
  createEffect(
    on(
      // The store merges a new request into the last one, so only its time tells them apart.
      () => browserPanel.request()?.at,
      () => {
        const request = browserPanel.claim()
        if (request) void openRequested(request.url)
      },
      { defer: true },
    ),
  )

  // The page's picker follows select mode, from the toolbar or the command.
  createEffect(
    on(
      () => [browserPanel.selecting(), state.batch] as const,
      ([selecting, batch]) => void onPage(() => host.annotate(selecting, batch, labels())),
      { defer: true },
    ),
  )

  const content = (
    <aside
      ref={pane}
      data-slot="browser-pane"
      aria-label={language.t("browser.title")}
      class="fixed z-30 flex min-h-0 flex-col gap-1.5 p-2"
      classList={{
        "bg-v2-background-bg-deep": state.expanded,
      }}
      style={{ width: "0px", height: "0px", visibility: "hidden" }}
    >
      <Show when={!props.docked && !state.expanded}>
        <ResizeHandle
          class="-start-1"
          direction="horizontal"
          edge="start"
          size={state.width}
          min={320}
          max={1600}
          onResize={(width) => setState("width", width)}
        />
      </Show>
      <div role="tablist" data-scrollable class="flex h-8 shrink-0 items-center gap-1 overflow-x-auto scroll-pe-8 no-scrollbar">
        <For each={state.tabs}>
          {(tab) => (
            <div
              ref={(element) => {
                tabElements.set(tab.id, element)
                onCleanup(() => tabElements.delete(tab.id))
              }}
              role="tab"
              aria-selected={tab.id === state.active}
              tabIndex={tab.id === state.active ? 0 : -1}
              class="group flex h-7 min-w-[72px] max-w-[180px] flex-1 cursor-default items-center gap-1 rounded-[6px] ps-2 pe-0.5 text-12-regular focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-2"
              classList={{
                "bg-v2-background-bg-base text-v2-text-text-base": tab.id === state.active,
                "text-v2-text-text-muted hover:bg-v2-background-bg-base hover:text-v2-text-text-base":
                  tab.id !== state.active,
              }}
              onClick={() => select(tab.id)}
              onAuxClick={(event) => event.button === 1 && closeTab(tab.id)}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return
                const index = state.tabs.findIndex((item) => item.id === tab.id)
                const length = state.tabs.length
                const order = {
                  ArrowLeft: (index + length - 1) % length,
                  ArrowRight: (index + 1) % length,
                  Home: 0,
                  End: length - 1,
                }
                if (event.key === "Delete") {
                  event.preventDefault()
                  closeTab(tab.id)
                  tabElements.get(state.active)?.focus()
                  return
                }
                const next = state.tabs[order[event.key as keyof typeof order]]
                if (!next) return
                event.preventDefault()
                select(next.id)
                tabElements.get(next.id)?.focus()
              }}
            >
              <span class="min-w-0 flex-1 truncate leading-[var(--line-height-compact)]">
                {tab.title || hostOf(tab.url) || language.t("browser.newTab")}
              </span>
              <IconButton
                icon={<Icon name="close" />}
                variant="ghost-muted"
                size="small"
                aria-label={language.t("browser.closeTab")}
                onClick={(event) => {
                  event.stopPropagation()
                  const focused = document.activeElement === event.currentTarget
                  closeTab(tab.id)
                  if (focused) (tabElements.get(state.active) ?? newTabButton)?.focus()
                }}
              />
            </div>
          )}
        </For>
        <div
          class="sticky end-0 shrink-0"
          classList={{
            "bg-v2-background-bg-base": props.docked && !state.expanded,
            "bg-v2-background-bg-deep": !props.docked || state.expanded,
          }}
        >
          <IconButton
            ref={(element) => {
              newTabButton = element
            }}
            icon={<Icon name="plus" />}
            variant="ghost-muted"
            size="small"
            aria-label={language.t("browser.newTab")}
            onClick={() => openTab("about:blank")}
          />
        </div>
      </div>
      <div class="flex h-8 shrink-0 items-center gap-1 rounded-[8px] bg-v2-background-bg-base px-1">
        <IconButton
          icon={<Icon name="outline-arrow-left" />}
          variant="ghost-muted"
          size="small"
          aria-label={language.t("browser.back")}
          onClick={() => void onPage(() => host.back())}
        />
        <IconButton
          icon={<Icon name="outline-arrow-right" />}
          variant="ghost-muted"
          size="small"
          aria-label={language.t("browser.forward")}
          onClick={() => void onPage(() => host.forward())}
        />
        <IconButton
          icon={<Icon name="outline-rotate-clockwise" />}
          variant="ghost-muted"
          size="small"
          aria-label={language.t("browser.reload")}
          onClick={() => reload()}
        />
        <form
          class="relative flex min-w-0 flex-1"
          onSubmit={(event) => {
            event.preventDefault()
            const picked = suggestions()[state.choice]
            if (picked) return go(picked.url)
            // Read the field itself: assistive tools can set its value without an input event.
            const text = String(new FormData(event.currentTarget).get("address") ?? "").trim()
            if (text) go(text)
          }}
        >
          <input
            class="h-6 min-w-0 flex-1 rounded-[6px] border border-v2-border-border-base bg-v2-background-bg-base px-2 font-mono text-12-regular text-v2-text-text-base"
            ref={address}
            name="address"
            role="combobox"
            autocomplete="off"
            aria-autocomplete="list"
            aria-expanded={suggestions().length > 0}
            aria-controls="browser-suggestions"
            value={state.input}
            placeholder={language.t("browser.address.placeholder")}
            aria-label={language.t("browser.address")}
            spellcheck={false}
            onFocus={() => (!state.editing || !state.still) && startEditing()}
            // Showing or hiding a native page moves the window's focus, which blurs the field without the user
            // leaving it; only a blur within the window ends the edit.
            onBlur={() => document.hasFocus() && stopEditing()}
            onInput={(event) => {
              const value = event.currentTarget.value
              const first = suggest(state.history, value, 1)[0]
              const deleting = event instanceof InputEvent && event.inputType.startsWith("delete")
              setState({
                input: value,
                typed: true,
                choice: first && !deleting && completes(first, value) ? 0 : -1,
              })
            }}
            onKeyDown={(event) => {
              if (event.isComposing) return
              const count = suggestions().length
              if ((event.key === "ArrowDown" || event.key === "ArrowUp") && count) {
                event.preventDefault()
                // -1 is the typed text itself, between the last suggestion and the first.
                const step = event.key === "ArrowDown" ? 1 : -1
                setState("choice", (choice) => ((choice + 1 + step + count + 1) % (count + 1)) - 1)
                return
              }
              if (event.key === "Escape") {
                event.preventDefault()
                event.currentTarget.blur()
              }
            }}
          />
          <Show when={suggestions().length}>
            <div
              id="browser-suggestions"
              role="listbox"
              aria-label={language.t("browser.suggestions")}
              class="absolute inset-x-0 top-full z-20 mt-1 flex flex-col overflow-hidden rounded-[8px] bg-v2-background-bg-base p-1 shadow-[var(--v2-elevation-raised)]"
            >
              <For each={suggestions()}>
                {(visit, index) => (
                  <div
                    role="option"
                    aria-selected={index() === state.choice}
                    class="flex h-7 min-w-0 cursor-default items-center gap-1.5 rounded-[6px] px-2 text-12-regular"
                    classList={{ "bg-v2-background-bg-deep": index() === state.choice }}
                    dir="ltr"
                    // The field keeps focus, so a click does not end editing before it opens the page.
                    onPointerDown={(event) => event.preventDefault()}
                    onPointerEnter={() => setState("choice", index())}
                    onClick={() => go(visit.url)}
                  >
                    <Show when={visit.title}>
                      <span class="min-w-0 shrink truncate text-v2-text-text-base">
                        <Marked text={visit.title} query={state.typed ? state.input : ""} />
                      </span>
                      <span class="text-v2-text-text-muted">-</span>
                    </Show>
                    <span class="min-w-0 flex-1 truncate font-mono text-v2-text-text-muted">
                      <Marked text={bare(visit.url)} query={state.typed ? state.input : ""} />
                    </span>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </form>
        <IconButton
          icon={<Icon name="outline-browser-annotate" />}
          variant={browserPanel.selecting() ? "neutral" : "ghost-muted"}
          size="small"
          aria-pressed={browserPanel.selecting()}
          aria-label={language.t("browser.annotate")}
          onClick={() => browserPanel.toggleSelect()}
        />
        <Show when={browserPanel.selecting()}>
          <IconButton
            icon={<Icon name={state.batch ? "checklist" : "bullet-list"} />}
            variant={state.batch ? "neutral" : "ghost-muted"}
            size="small"
            aria-pressed={state.batch}
            aria-label={language.t("browser.batch")}
            onClick={() => setState("batch", (batch) => !batch)}
          />
          <Show when={state.batch}>
            <IconButton
              icon={<Icon name="enter" />}
              variant="ghost-muted"
              size="small"
              aria-label={language.t("browser.sendBatch")}
              onClick={() => void onPage(() => host.sendBatch())}
            />
          </Show>
        </Show>
        <IconButton
          icon={<Icon name={state.expanded ? "outline-restore" : "outline-expand"} />}
          variant="ghost-muted"
          size="small"
          aria-label={language.t(state.expanded ? "browser.restore" : "browser.expand")}
          aria-pressed={state.expanded}
          onClick={() => setState("expanded", (expanded) => !expanded)}
        />
        <IconButton
          icon={<Icon name="close" />}
          variant="ghost-muted"
          size="small"
          aria-label={language.t("browser.close")}
          onClick={closePanel}
        />
      </div>
      <div class="flex min-h-0 flex-1 gap-1.5">
        {/* The native page is drawn over this area by the desktop host. */}
        <div
          ref={viewport}
          class="relative min-h-0 min-w-0 flex-1 overflow-hidden rounded-[8px] bg-v2-background-bg-base"
        >
          <Show when={state.still}>
            {(still) => <img alt="" class="absolute inset-0 size-full" src={`data:image/png;base64,${still()}`} />}
          </Show>
          <Show when={!state.still && active()?.failed}>
            <div role="alert" class="flex size-full flex-col items-start justify-center gap-2 px-10">
              <div class="text-14-medium text-v2-text-text-base">{language.t("browser.failed.title")}</div>
              <div class="text-13-regular text-v2-text-text-muted">
                {language.t("browser.failed.description", { site: hostOf(active()!.url) })}
              </div>
              <Button variant="neutral" size="small" class="mt-2" onClick={() => reload()}>
                {language.t("browser.failed.retry")}
              </Button>
            </div>
          </Show>
          <Show when={!state.still && !active()?.failed && active()?.url === "about:blank"}>
            <div data-scrollable class="flex size-full min-h-0 flex-col gap-1 overflow-y-auto px-8 py-10">
              <Show when={state.history.length}>
                <div class="px-2 pb-1 text-12-regular text-v2-text-text-muted">{language.t("browser.recents")}</div>
              </Show>
              <For each={state.history.slice(0, 10)}>
                {(visit) => (
                  <button
                    type="button"
                    class="flex h-8 min-w-0 cursor-default items-center gap-3 rounded-[6px] px-2 text-start text-13-regular hover:bg-v2-background-bg-deep"
                    dir="ltr"
                    onClick={() => go(visit.url)}
                  >
                    <Icon name="globe" size="small" class="shrink-0 text-v2-text-text-muted" />
                    <span class="min-w-0 shrink truncate text-v2-text-text-base">
                      {visit.title || hostOf(visit.url)}
                    </span>
                    <span class="min-w-0 flex-1 truncate text-v2-text-text-muted">{bare(visit.url)}</span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
        <Show when={state.selection} keyed>
          {(selection) => (
            <BrowserInspector
              selection={selection}
              width={inspectorWidth}
              onStyle={(property, value) => void onPage(() => host.style(property, value))}
              onReset={() => void onPage(() => host.resetEdit())}
              onCancel={() => {
                void onPage(() => host.cancelEdit())
                closeInspector()
              }}
              onSend={(comment) => {
                void onPage(() => host.sendEdit(comment))
                closeInspector()
              }}
            />
          )}
        </Show>
      </div>
    </aside>
  )

  return (
    <>
      <div
        ref={anchor}
        class="h-full min-h-0"
        classList={{ "w-full": !!props.docked, "shrink-0": !props.docked }}
        style={props.docked ? undefined : { width: `${state.width}px` }}
      />
      <Portal>{content}</Portal>
    </>
  )

  function saveTabs() {
    writeStorage(tabsKey, JSON.stringify({ tabs: state.tabs, active: state.active }))
  }
}

function Marked(props: { text: string; query: string }) {
  return (
    <For each={highlight(props.text, props.query)}>
      {(part) => (
        <Show when={part.match} fallback={part.text}>
          <mark class="bg-transparent font-medium text-v2-text-text-base">{part.text}</mark>
        </Show>
      )}
    </For>
  )
}

function originOf(url: string) {
  return URL.canParse(url) ? new URL(url).origin : undefined
}

function hostOf(url: string) {
  return URL.canParse(url) && /^https?:$/.test(new URL(url).protocol) ? new URL(url).host : ""
}

// Tabs, history and the last address are this device's conveniences; the pane works without them.
function readTabs(): { tabs: Tab[]; active: string } {
  const value = parse(readStorage(tabsKey))
  const tabs = isRecord(value) && Array.isArray(value.tabs) ? value.tabs.flatMap(readTab).slice(0, 20) : []
  const active = isRecord(value) && typeof value.active === "string" ? value.active : ""
  return { tabs, active: tabs.some((tab) => tab.id === active) ? active : (tabs[0]?.id ?? "") }
}

function readTab(value: unknown): Tab[] {
  if (!isRecord(value) || typeof value.id !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(value.id)) return []
  if (typeof value.url !== "string") return []
  return [{ id: value.id, url: value.url, title: typeof value.title === "string" ? value.title : "" }]
}

function readHistory(): Visit[] {
  const value = parse(readStorage(historyKey))
  return Array.isArray(value)
    ? value.flatMap((item) =>
        isRecord(item) && typeof item.url === "string" && typeof item.title === "string"
          ? [{ url: item.url, title: item.title }]
          : [],
      )
    : []
}

function saveHistory(visits: readonly Visit[]) {
  writeStorage(historyKey, JSON.stringify(visits.map((visit) => ({ url: visit.url, title: visit.title }))))
}

function readUrl() {
  return readStorage(lastUrlKey) || "http://localhost:5173"
}

function saveUrl(url: string) {
  if (url.startsWith("http")) writeStorage(lastUrlKey, url)
}

function parse(text: string | null) {
  if (!text) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function readStorage(key: string) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Storage may be unavailable; the pane then starts fresh next time.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

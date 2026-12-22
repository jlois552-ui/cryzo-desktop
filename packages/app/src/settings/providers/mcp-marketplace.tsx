import { For, Show, createEffect, createMemo, createResource, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { Schema } from "effect"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogTitle } from "@opencode/ui/dialog"
import { Loader } from "@opencode/ui/loader"
import { Switch } from "@opencode/ui/switch"
import { TextField } from "@opencode/ui/text-field"
import { useLanguage } from "@/runtime/i18n/language"
import { ExternalLink } from "@/runtime/platform/external-link"
import { usePlatform } from "@/runtime/platform/platform"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { useServerSDK } from "@/runtime/server/client"
import { SettingsList } from "@/settings/list"
import { clearInstallLink, parseInstallLink, pendingInstallLink, type InstallLink } from "./mcp-links"

const Secret = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  header: Schema.optional(Schema.String),
  prefix: Schema.optional(Schema.String),
  help: Schema.optional(Schema.String),
})

const Entry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  publisher: Schema.String,
  category: Schema.String,
  featured: Schema.Boolean,
  color: Schema.String,
  description: Schema.String,
  url: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
  args: Schema.Array(Schema.String),
  secrets: Schema.Array(Secret),
  oauth: Schema.Boolean,
  docs: Schema.optional(Schema.String),
  logo: Schema.optional(Schema.String),
})
type Entry = typeof Entry.Type

const Installed = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  catalog: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  logo: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  command: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  file: Schema.NullOr(Schema.String),
  project: Schema.Boolean,
  status: Schema.Literals(["connected", "connecting", "needs_auth", "failed", "off"]),
  error: Schema.NullOr(Schema.String),
  tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
})
type Installed = typeof Installed.Type

const decodeList = Schema.decodeUnknownSync(
  Schema.Struct({
    catalog: Schema.Array(Entry),
    installed: Schema.Array(Installed),
    problems: Schema.Array(Schema.Struct({ path: Schema.String, error: Schema.String })),
  }),
)
const decodeStarted = Schema.decodeUnknownSync(Schema.Struct({ attempt: Schema.String, url: Schema.String }))
const decodeAttempt = Schema.decodeUnknownSync(
  Schema.Struct({ status: Schema.String, message: Schema.NullOr(Schema.String) }),
)
const decodeRegistry = Schema.decodeUnknownSync(
  Schema.Struct({
    entries: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        title: Schema.String,
        description: Schema.String,
        url: Schema.NullOr(Schema.String),
      }),
    ),
  }),
)
type List = ReturnType<typeof decodeList>

// Each service's own logo, shipped with the app so no logo is fetched from elsewhere.
const logos = import.meta.glob<string>("./mcp-logos/*.{png,svg}", { eager: true, query: "?url", import: "default" })
const logoFor = (key: string | null | undefined) =>
  key ? (logos[`./mcp-logos/${key}.png`] ?? logos[`./mcp-logos/${key}.svg`]) : undefined

/** Calls the engine's MCP routes and returns the JSON, or throws the engine's message. With a
 * project directory, the list also has that project's mcp.json servers. */
function useMcpApi(directory?: string) {
  const sdk = useServerSDK()
  const platform = usePlatform()
  const language = useLanguage()
  return async (path: string, init?: { method?: "POST" | "DELETE"; body?: unknown }) => {
    const headers = new Headers()
    if (sdk.http.password) headers.set("Authorization", `Basic ${authTokenFromCredentials({ password: sdk.http.password })}`)
    if (init?.body !== undefined) headers.set("Content-Type", "application/json")
    const url = new URL(`${sdk.url}/api/cryzo/mcp${path}`)
    if (directory) url.searchParams.set("directory", directory)
    const response = await (platform.fetch ?? fetch)(url, {
      method: init?.method ?? "GET",
      headers,
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const data: unknown = response.status === 204 ? {} : await response.json().catch(() => ({}))
    if (!response.ok) {
      const message = data && typeof data === "object" && "message" in data ? data.message : undefined
      throw new Error(typeof message === "string" ? message : language.t("common.requestFailed"))
    }
    return data
  }
}

/**
 * Cursor's Customize view for MCPs: the servers you installed with their status and tools, and a
 * reviewed marketplace to add more. Adding a remote server signs in with OAuth in the browser.
 */
export function McpMarketplace(props: { directory?: string }) {
  const sdk = useServerSDK()
  const platform = usePlatform()
  const language = useLanguage()
  const dialog = useDialog()
  const api = useMcpApi(props.directory)
  const [state, setState] = createStore({
    query: "",
    category: "",
    pending: "",
    signing: "",
    autoSignIn: "",
    error: "",
    expanded: "",
    registry: "",
  })
  let alive = true
  onCleanup(() => (alive = false))

  const [list, { mutate, refetch }] = createResource(
    () => sdk.connection.status() === "connected",
    () => api("").then(decodeList),
  )
  // Reading the resource directly would suspend the whole settings page while servers connect.
  const loaded = () => list.state === "ready" || list.state === "refreshing"
  const current = () => (loaded() ? list.latest : undefined)
  const installed = () => current()?.installed ?? []
  const catalog = () => current()?.catalog ?? []
  const isInstalled = (id: string) => installed().some((server) => server.id === id)

  const categories = createMemo(() => [...new Set(catalog().map((entry) => entry.category))])
  const matches = createMemo(() => {
    const query = state.query.trim().toLowerCase()
    return catalog().filter(
      (entry) =>
        (!state.category || entry.category === state.category) &&
        (!query || `${entry.name} ${entry.publisher} ${entry.description} ${entry.category}`.toLowerCase().includes(query)),
    )
  })
  const featured = () => (state.query.trim() || state.category ? [] : catalog().filter((entry) => entry.featured))

  const fail = (error: unknown) => {
    setState("error", error instanceof Error ? error.message : String(error))
    return undefined
  }

  const run = async (key: string, work: () => Promise<unknown>) => {
    setState({ pending: key, error: "" })
    const result = await work().then(decodeList).catch(fail)
    if (alive) setState("pending", "")
    if (result) mutate(result)
    return result
  }

  const signIn = async (server: { id: string; name: string }) => {
    setState({ signing: server.id, error: "" })
    const started = await api(`/${server.id}/signin`, { method: "POST" }).then(decodeStarted).catch(fail)
    if (!started) return setState("signing", "")
    platform.openExternal(started.url)
    const ends = Date.now() + 600_000
    let outcome = { status: "pending", message: null as string | null }
    while (alive && state.signing === server.id && outcome.status === "pending" && Date.now() < ends) {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      outcome = await api(`/signin/${started.attempt}`).then(decodeAttempt).catch(() => outcome)
    }
    if (!alive) return
    if (outcome.status !== "complete" && state.signing === server.id)
      setState("error", outcome.message ?? language.t("mcp.marketplace.signInFailed"))
    setState("signing", "")
    void refetch()
  }

  // Poll while any installed server is connecting in the background; auto-start OAuth if the
  // server the user just added settles on `needs_auth`.
  createEffect(() => {
    const connecting = installed().some((server) => server.status === "connecting")
    if (state.autoSignIn) {
      const target = installed().find((server) => server.id === state.autoSignIn)
      if (target && target.status !== "connecting") {
        setState("autoSignIn", "")
        if (target.status === "needs_auth" && target.url && !state.signing) void signIn(target)
      }
    }
    if (!connecting) return
    const timer = setTimeout(() => {
      if (alive) void refetch()
    }, 1500)
    onCleanup(() => clearTimeout(timer))
  })

  const maybeSignIn = (result: List | undefined, id?: string) => {
    if (!result) return
    const added = id
      ? result.installed.find((server) => server.id === id)
      : result.installed.find((server) => !installed().some((prev) => prev.id === server.id))
    if (!added || !added.url) return
    if (added.status === "needs_auth") void signIn(added)
    else if (added.status === "connecting") setState("autoSignIn", added.id)
  }

  const add = async (entry: Entry, secrets: Record<string, string> = {}) => {
    const result = await run(entry.id, () => api("/install", { method: "POST", body: { catalog: entry.id, secrets } }))
    maybeSignIn(result, entry.id)
  }

  const addCustomResult = (result: List) => {
    const before = new Set(installed().map((server) => server.id))
    const added = result.installed.find((server) => !before.has(server.id))
    mutate(result)
    if (added?.url) {
      if (added.status === "needs_auth") void signIn(added)
      else if (added.status === "connecting") setState("autoSignIn", added.id)
    }
  }

  const choose = (entry: Entry) => {
    if (!entry.secrets.length) return void add(entry)
    dialog.show(() => <DialogToken entry={entry} onSubmit={(values) => void add(entry, values)} />)
  }

  // An install link (cryzo://mcp/install) asks before adding anything, like Cursor's.
  createEffect(() => {
    const link = pendingInstallLink()
    if (!link || !current()) return
    clearInstallLink()
    if (link === "invalid") return setState("error", language.t("mcp.link.invalid"))
    dialog.show(() => <DialogLink link={link} directory={props.directory} onAdded={addCustomResult} />)
  })

  const editFile = (project: boolean) => void api("/file", { method: "POST", body: { project } }).catch(fail)

  const [registry] = createResource(
    () => state.registry,
    (query) => api(`/registry?search=${encodeURIComponent(query)}`).then(decodeRegistry).then((data) => data.entries),
  )

  return (
    <div class="flex flex-col gap-6">
      <div class="settings-section">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="settings-extension-heading text-13-medium">{language.t("mcp.marketplace.installedTitle")}</h3>
          <div class="flex flex-wrap items-center gap-2">
            <Button size="small" variant="ghost-muted" disabled={!current()} onClick={() => editFile(false)}>
              {language.t("mcp.file.edit")}
            </Button>
            <Show when={props.directory}>
              <Button size="small" variant="ghost-muted" disabled={!current()} onClick={() => editFile(true)}>
                {language.t("mcp.file.editProject")}
              </Button>
            </Show>
            <Button
              size="small"
              variant="neutral"
              disabled={!current()}
              onClick={() => dialog.show(() => <DialogCustom directory={props.directory} onAdded={addCustomResult} />)}
            >
              {language.t("mcp.marketplace.custom")}
            </Button>
          </div>
        </div>
        <For each={current()?.problems ?? []}>
          {(problem) => (
            <p class="break-words text-12-regular text-v2-state-fg-danger" role="alert">
              {problem.path}: {problem.error}
            </p>
          )}
        </For>
        <Show when={list.loading && !current()}>
          <Loader />
        </Show>
        <Show when={list.error && !current()}>
          <div class="flex flex-wrap items-center gap-2" role="alert">
            <p class="text-13-regular text-v2-text-text-muted">{language.t("mcp.marketplace.loadFailed")}</p>
            <Button size="small" variant="neutral" onClick={() => void refetch()}>
              {language.t("mcp.marketplace.retry")}
            </Button>
          </div>
        </Show>
        <Show when={state.error}>
          <p class="text-13-regular text-v2-state-fg-danger" role="alert">
            {state.error}
          </p>
        </Show>
        <Show when={current()}>
          <Show
            when={installed().length}
            fallback={<p class="text-13-regular text-v2-text-text-muted">{language.t("mcp.marketplace.empty")}</p>}
          >
            <SettingsList variant="catalog">
              <For each={installed()}>
                {(server) => (
                  <div class="flex flex-col gap-2 p-3">
                    <div class="flex items-center gap-3">
                      <Logo name={server.name} color={server.color} logo={server.logo} />
                      <div class="flex min-w-0 flex-1 flex-col">
                        <span class="truncate text-13-medium text-v2-text-text-base">{server.name}</span>
                        <span class="flex items-center gap-1.5 text-12-regular text-v2-text-text-muted">
                          <span
                            class="mcp-status-dot"
                            data-status={server.status === "off" ? "disabled" : server.status === "connecting" ? "needs_auth" : server.status}
                            aria-hidden="true"
                          />
                          <Show
                            when={state.signing === server.id}
                            fallback={
                              <Show
                                when={server.status === "connected"}
                                fallback={language.t(
                                  server.status === "off"
                                    ? "mcp.status.disabled"
                                    : server.status === "connecting"
                                      ? "mcp.status.connecting"
                                      : server.status === "needs_auth"
                                        ? "mcp.status.needs_auth"
                                        : "mcp.status.failed",
                                )}
                              >
                                {language.plural("mcp.marketplace.tools", server.tools.length)}
                              </Show>
                            }
                          >
                            {language.t("mcp.marketplace.signingIn", { name: server.name })}
                          </Show>
                          <Show when={server.file}>
                            {(file) => (
                              <span class="truncate" title={file()}>
                                · {language.t(server.project ? "mcp.file.project" : "mcp.file.user")}
                              </span>
                            )}
                          </Show>
                        </span>
                      </div>
                      <div class="flex shrink-0 items-center gap-2">
                        <Show when={state.pending === server.id || state.signing === server.id || server.status === "connecting"}>
                          <Loader />
                        </Show>
                        <Show when={server.status === "failed" && state.pending !== server.id}>
                          <Button
                            size="small"
                            variant="neutral"
                            disabled={!!state.pending}
                            onClick={() => void run(server.id, () => api(`/${server.id}/retry`, { method: "POST" }))}
                          >
                            {language.t("mcp.marketplace.retry")}
                          </Button>
                        </Show>
                        <Show when={server.status === "connected" && server.tools.length}>
                          <Button
                            size="small"
                            variant="ghost-muted"
                            onClick={() => setState("expanded", state.expanded === server.id ? "" : server.id)}
                          >
                            {language.t(
                              state.expanded === server.id ? "mcp.marketplace.hideTools" : "mcp.marketplace.showTools",
                            )}
                          </Button>
                        </Show>
                        <Show when={server.status === "needs_auth" && server.url && state.signing !== server.id}>
                          <Button
                            size="small"
                            variant="contrast"
                            aria-label={language.t("mcp.marketplace.signInLabel", { name: server.name })}
                            disabled={!!state.signing}
                            onClick={() => void signIn(server)}
                          >
                            {language.t("mcp.marketplace.signIn")}
                          </Button>
                        </Show>
                        <Show when={!server.file}>
                          <Button
                            size="small"
                            variant="ghost-muted"
                            aria-label={language.t("mcp.marketplace.removeLabel", { name: server.name })}
                            disabled={!!state.pending}
                            onClick={() => void run(server.id, () => api(`/${server.id}`, { method: "DELETE" }))}
                          >
                            {language.t("mcp.marketplace.remove")}
                          </Button>
                        </Show>
                        <Switch
                          checked={server.enabled}
                          disabled={!!state.pending}
                          onChange={(enabled) =>
                            void run(server.id, () => api(`/${server.id}`, { method: "POST", body: { enabled } }))
                          }
                        >
                          <span class="sr-only">{language.t("mcp.marketplace.switchLabel", { name: server.name })}</span>
                        </Switch>
                      </div>
                    </div>
                    <Show when={server.project && !server.enabled}>
                      <p class="text-12-regular text-v2-text-text-muted">
                        {language.t("mcp.file.trust", { command: server.command ?? server.url ?? "" })}
                      </p>
                    </Show>
                    <Show when={server.status === "failed" && server.error}>
                      <p class="break-words text-12-regular text-v2-state-fg-danger">{server.error}</p>
                    </Show>
                    <Show when={state.expanded === server.id}>
                      <ul class="flex flex-col gap-1 ps-11">
                        <For each={server.tools}>
                          {(tool) => (
                            <li class="text-12-regular text-v2-text-text-muted">
                              <code class="text-v2-text-text-base">{tool.name}</code>
                              <Show when={tool.description}> · {tool.description}</Show>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </div>
                )}
              </For>
            </SettingsList>
          </Show>
        </Show>
      </div>

      <Show when={current()}>
        <div class="settings-section">
          <h3 class="settings-extension-heading text-13-medium">{language.t("mcp.marketplace.title")}</h3>
          <p class="text-13-regular text-v2-text-text-muted">{language.t("mcp.marketplace.intro")}</p>
          <TextField
            label={language.t("mcp.marketplace.search")}
            hideLabel
            placeholder={language.t("mcp.marketplace.search")}
            value={state.query}
            onChange={(query) => setState("query", query)}
          />
          <div class="flex flex-wrap gap-1.5" role="group">
            <For each={["", ...categories()]}>
              {(category) => (
                <Button
                  size="small"
                  variant={state.category === category ? "contrast" : "ghost-muted"}
                  aria-pressed={state.category === category}
                  onClick={() => setState("category", category)}
                >
                  {category || language.t("mcp.marketplace.all")}
                </Button>
              )}
            </For>
          </div>
          {/* Like Cursor's marketplace: Featured, then a few from each category until you search or pick one. */}
          <Show
            when={featured().length}
            fallback={
              <Show
                when={matches().length}
                fallback={
                  <p class="text-13-regular text-v2-text-text-muted">{language.t("mcp.marketplace.noMatches")}</p>
                }
              >
                <Cards entries={matches()} installed={isInstalled} pending={state.pending} onAdd={choose} />
              </Show>
            }
          >
            <h4 class="text-12-medium text-v2-text-text-muted">{language.t("mcp.marketplace.featured")}</h4>
            <Cards entries={featured()} installed={isInstalled} pending={state.pending} onAdd={choose} />
            <For each={categories()}>
              {(category) => {
                const entries = () => catalog().filter((entry) => entry.category === category)
                return (
                  <>
                    <div class="flex items-center justify-between gap-2">
                      <h4 class="text-12-medium text-v2-text-text-muted">{category}</h4>
                      <Show when={entries().length > 6}>
                        <Button size="small" variant="ghost-muted" onClick={() => setState("category", category)}>
                          {language.t("mcp.marketplace.viewAll", { count: entries().length })}
                        </Button>
                      </Show>
                    </div>
                    <Cards entries={entries().slice(0, 6)} installed={isInstalled} pending={state.pending} onAdd={choose} />
                  </>
                )
              }}
            </For>
          </Show>
          <div class="flex flex-wrap items-center gap-2">
            <Button
              size="small"
              variant="neutral"
              disabled={!state.query.trim() || state.query.trim().length > 100 || registry.loading}
              onClick={() => setState("registry", state.query.trim())}
            >
              {language.t("mcp.marketplace.registry")}
            </Button>
            <Show when={registry.loading}>
              <Loader />
            </Show>
          </div>
          <Show when={state.registry && !registry.loading}>
            <Show
              when={registry.state === "ready" && registry()}
              fallback={
                <p class="text-13-regular text-v2-text-text-muted" role="alert">
                  {language.t("mcp.marketplace.registryFailed")}
                </p>
              }
            >
              {(entries) => (
                <>
                  <p class="text-12-regular text-v2-text-text-muted">{language.t("mcp.marketplace.registryWarning")}</p>
                  <Show when={!entries().length}>
                    <p class="text-13-regular text-v2-text-text-muted">{language.t("mcp.marketplace.noMatches")}</p>
                  </Show>
                  <SettingsList variant="catalog">
                    <For each={entries()}>
                      {(entry) => (
                        <div class="flex flex-wrap items-center gap-3 p-3">
                          <div class="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
                            <span class="break-all text-13-medium text-v2-text-text-base">{entry.title}</span>
                            <span class="text-12-regular text-v2-text-text-muted">{entry.description}</span>
                            <Show when={!entry.url}>
                              <span class="text-12-regular text-v2-text-text-muted">
                                {language.t("mcp.marketplace.registryLocal")}
                              </span>
                            </Show>
                          </div>
                          <Show when={entry.url}>
                            {(url) => (
                              <Button
                                size="small"
                                variant="neutral"
                                disabled={!!state.pending}
                                onClick={async () => {
                                  const before = new Set(installed().map((server) => server.id))
                                  const result = await run(entry.name, () =>
                                    api("/custom", {
                                      method: "POST",
                                      body: { name: entry.title.slice(0, 40), url: url() },
                                    }),
                                  )
                                  const added = result?.installed.find((server) => !before.has(server.id))
                                  if (added) maybeSignIn(result, added.id)
                                }}
                              >
                                {language.t("mcp.marketplace.add")}
                              </Button>
                            )}
                          </Show>
                        </div>
                      )}
                    </For>
                  </SettingsList>
                </>
              )}
            </Show>
          </Show>
        </div>
      </Show>
    </div>
  )
}

/** A server's logo, or its initial on its brand color for custom servers. */
function Logo(props: { name: string; color: string | null; logo: string | null | undefined }) {
  return (
    <Show
      when={logoFor(props.logo)}
      fallback={
        <span
          class="flex size-8 shrink-0 items-center justify-center rounded-lg text-13-medium text-white"
          style={{ background: props.color ?? "var(--v2-text-text-muted)" }}
          aria-hidden="true"
        >
          {props.name.slice(0, 1).toUpperCase()}
        </span>
      }
    >
      {(src) => (
        <span class="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-v2-border-border-base bg-white">
          <img src={src()} alt="" class="size-full object-contain" draggable={false} />
        </span>
      )}
    </Show>
  )
}

function Cards(props: { entries: readonly Entry[]; installed: (id: string) => boolean; pending: string; onAdd: (entry: Entry) => void }) {
  const language = useLanguage()
  return (
    <div class="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2">
      <For each={props.entries}>
        {(entry) => (
          <div class="flex flex-col gap-2 rounded-lg border border-v2-border-border-base p-3">
            <div class="flex items-center gap-3">
              <Logo name={entry.name} color={entry.color} logo={entry.logo ?? entry.id} />
              <div class="flex min-w-0 flex-1 flex-col">
                <span class="truncate text-13-medium text-v2-text-text-base">{entry.name}</span>
                <span class="truncate text-12-regular text-v2-text-text-muted">{entry.publisher}</span>
              </div>
              <Show
                when={!props.installed(entry.id)}
                fallback={<span class="text-12-regular text-v2-text-text-muted">{language.t("mcp.marketplace.installed")}</span>}
              >
                <Button
                  size="small"
                  variant="contrast"
                  aria-label={language.t("mcp.marketplace.addLabel", { name: entry.name })}
                  aria-busy={props.pending === entry.id}
                  disabled={!!props.pending}
                  onClick={() => props.onAdd(entry)}
                >
                  {language.t("mcp.marketplace.add")}
                </Button>
              </Show>
            </div>
            <p class="line-clamp-2 text-12-regular text-v2-text-text-muted">{entry.description}</p>
            <div class="flex items-center justify-between gap-2 text-12-regular text-v2-text-text-muted">
              <span>
                {entry.command
                  ? language.t("mcp.marketplace.local")
                  : entry.oauth
                    ? language.t("mcp.marketplace.oauth", { publisher: entry.publisher })
                    : entry.secrets.length
                      ? language.t("mcp.marketplace.token")
                      : language.t("mcp.marketplace.open")}
              </span>
              <Show when={entry.docs}>
                {(docs) => (
                  <ExternalLink class="text-12-regular" href={docs()}>
                    {language.t("mcp.marketplace.docs")}
                  </ExternalLink>
                )}
              </Show>
            </div>
          </div>
        )}
      </For>
    </div>
  )
}

/** Asks for the token a marketplace server needs before adding it. */
function DialogToken(props: { entry: Entry; onSubmit: (values: Record<string, string>) => void }) {
  const dialog = useDialog()
  const language = useLanguage()
  const [values, setValues] = createStore<Record<string, string>>({})
  const ready = () => props.entry.secrets.every((secret) => values[secret.name]?.trim())
  return (
    <Dialog fit containerClass="!w-[min(calc(100vw_-_32px),440px)] !rounded-xl">
      <form
        class="flex w-full flex-col gap-4 p-6"
        onSubmit={(event) => {
          event.preventDefault()
          if (!ready()) return
          props.onSubmit({ ...values })
          dialog.close()
        }}
      >
        <div class="text-[17px] font-[530] text-v2-text-text-base">
          <DialogTitle>{language.t("mcp.key.title", { name: props.entry.name })}</DialogTitle>
        </div>
        <p class="text-13-regular text-v2-text-text-muted">
          {language.t("mcp.key.description", { name: props.entry.name })}
        </p>
        <For each={props.entry.secrets}>
          {(secret, index) => (
            <div class="flex flex-col gap-1">
              <TextField
                label={secret.label}
                type="password"
                autocomplete="off"
                value={values[secret.name] ?? ""}
                onChange={(value) => setValues(secret.name, value)}
                autofocus={index() === 0}
              />
              <Show when={secret.help}>
                {(help) => (
                  <ExternalLink class="text-12-regular" href={help()}>
                    {language.t("mcp.key.get")}
                  </ExternalLink>
                )}
              </Show>
            </div>
          )}
        </For>
        <div class="flex justify-end gap-2">
          <Button variant="ghost" type="button" onClick={() => dialog.close()}>
            {language.t("common.cancel")}
          </Button>
          <Button variant="contrast" type="submit" disabled={!ready()}>
            {language.t("mcp.marketplace.add")}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

/** Confirms a server an install link asks to add. Its values can be changed first, since links
 * usually carry placeholders for keys. They are kept in the credential store. */
function DialogLink(props: { link: InstallLink; directory?: string; onAdded: (list: List) => void }) {
  const dialog = useDialog()
  const language = useLanguage()
  const api = useMcpApi(props.directory)
  const [values, setValues] = createStore<Record<string, string>>({ ...(props.link.env ?? props.link.headers ?? {}) })
  const [state, setState] = createStore({ busy: false, error: "" })
  const where = () => props.link.url ?? [props.link.command, ...(props.link.args ?? [])].join(" ")
  const submit = async () => {
    setState({ busy: true, error: "" })
    const body = props.link.url
      ? { name: props.link.name, url: props.link.url, headers: { ...values } }
      : { name: props.link.name, command: props.link.command, args: props.link.args ?? [], env: { ...values } }
    const result = await api("/custom", { method: "POST", body })
      .then(decodeList)
      .catch((error: unknown) => {
        setState({ busy: false, error: error instanceof Error ? error.message : String(error) })
        return undefined
      })
    if (!result) return
    props.onAdded(result)
    dialog.close()
  }
  return (
    <Dialog fit containerClass="!w-[min(calc(100vw_-_32px),480px)] !rounded-xl">
      <form
        class="flex w-full flex-col gap-4 p-6"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <div class="text-[17px] font-[530] text-v2-text-text-base">
          <DialogTitle>{language.t("mcp.link.title", { name: props.link.name })}</DialogTitle>
        </div>
        <p class="text-13-regular text-v2-text-text-muted">
          {language.t(props.link.url ? "mcp.link.remote" : "mcp.link.local")}
        </p>
        <code class="break-all rounded-md bg-v2-background-bg-subtle p-2 text-12-regular text-v2-text-text-base">
          {where()}
        </code>
        <For each={Object.keys(values)}>
          {(key) => (
            <TextField
              label={key}
              type="password"
              autocomplete="off"
              value={values[key] ?? ""}
              onChange={(value) => setValues(key, value)}
              disabled={state.busy}
            />
          )}
        </For>
        <Show when={state.error}>
          <p class="text-13-regular text-v2-state-fg-danger" role="alert">
            {state.error}
          </p>
        </Show>
        <div class="flex justify-end gap-2">
          <Button variant="ghost" type="button" onClick={() => dialog.close()}>
            {language.t("common.cancel")}
          </Button>
          <Button variant="contrast" type="submit" disabled={state.busy}>
            {language.t("mcp.custom.add")}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

/** Adds a server that isn't in the marketplace, by URL, by the command that runs it, or from an
 * install link (Cryzo's or Cursor's). */
function DialogCustom(props: { directory?: string; onAdded: (list: List) => void }) {
  const dialog = useDialog()
  const language = useLanguage()
  const api = useMcpApi(props.directory)
  const [state, setState] = createStore({
    kind: "remote" as "remote" | "local" | "link",
    link: "",
    name: "",
    url: "",
    token: "",
    command: "",
    env: "",
    busy: false,
    error: "",
  })
  const submit = async () => {
    if (state.kind === "link") {
      const link = parseInstallLink(state.link)
      if (!link) return setState("error", language.t("mcp.link.invalid"))
      dialog.show(() => <DialogLink link={link} directory={props.directory} onAdded={props.onAdded} />)
      return
    }
    setState({ busy: true, error: "" })
    const [command, ...args] = state.command.trim().split(/\s+/)
    const env = Object.fromEntries(
      state.env
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.includes("="))
        .map((line) => [line.slice(0, line.indexOf("=")).trim(), line.slice(line.indexOf("=") + 1).trim()]),
    )
    const body =
      state.kind === "remote"
        ? { name: state.name, url: state.url, token: state.token || undefined }
        : { name: state.name, command, args, env }
    const result = await api("/custom", { method: "POST", body })
      .then(decodeList)
      .catch((error: unknown) => {
        setState({ busy: false, error: error instanceof Error ? error.message : String(error) })
        return undefined
      })
    if (!result) return
    props.onAdded(result)
    dialog.close()
  }
  return (
    <Dialog fit containerClass="!w-[min(calc(100vw_-_32px),480px)] !rounded-xl">
      <form
        class="flex w-full flex-col gap-4 p-6"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <div class="text-[17px] font-[530] text-v2-text-text-base">
          <DialogTitle>{language.t("mcp.custom.title")}</DialogTitle>
        </div>
        <p class="text-13-regular text-v2-text-text-muted">{language.t("mcp.custom.description")}</p>
        <div class="flex gap-1.5" role="group">
          <For each={["remote", "local", "link"] as const}>
            {(kind) => (
              <Button
                type="button"
                size="small"
                variant={state.kind === kind ? "contrast" : "ghost-muted"}
                aria-pressed={state.kind === kind}
                onClick={() => setState({ kind, error: "" })}
              >
                {language.t(
                  kind === "remote" ? "mcp.custom.remote" : kind === "local" ? "mcp.custom.local" : "mcp.custom.link",
                )}
              </Button>
            )}
          </For>
        </div>
        <Show
          when={state.kind !== "link"}
          fallback={
            <TextField
              label={language.t("mcp.custom.link")}
              description={language.t("mcp.custom.linkHint")}
              placeholder="cryzo://mcp/install?name=…&config=…"
              value={state.link}
              onChange={(link) => setState("link", link.trim())}
              spellcheck={false}
              autofocus
            />
          }
        >
          <TextField
            label={language.t("mcp.custom.name")}
            value={state.name}
            onChange={(name) => setState("name", name)}
            disabled={state.busy}
            autofocus
          />
        </Show>
        <Show
          when={state.kind !== "link"}
        >
        <Show
          when={state.kind === "remote"}
          fallback={
            <>
              <TextField
                label={language.t("mcp.custom.command")}
                placeholder="npx -y @example/mcp-server"
                value={state.command}
                onChange={(command) => setState("command", command)}
                disabled={state.busy}
                spellcheck={false}
              />
              <TextField
                label={language.t("mcp.custom.env")}
                description={language.t("mcp.custom.envHint")}
                placeholder="API_KEY=…"
                value={state.env}
                onChange={(env) => setState("env", env)}
                disabled={state.busy}
                multiline
                spellcheck={false}
              />
            </>
          }
        >
          <TextField
            label={language.t("mcp.custom.url")}
            placeholder="https://example.com/mcp"
            value={state.url}
            onChange={(url) => setState("url", url.trim())}
            disabled={state.busy}
            spellcheck={false}
          />
          <TextField
            label={language.t("mcp.custom.token")}
            description={language.t("mcp.custom.tokenHint")}
            type="password"
            autocomplete="off"
            value={state.token}
            onChange={(token) => setState("token", token)}
            disabled={state.busy}
          />
        </Show>
        </Show>
        <Show when={state.error}>
          <p class="text-13-regular text-v2-state-fg-danger" role="alert">
            {state.error}
          </p>
        </Show>
        <div class="flex justify-end gap-2">
          <Button variant="ghost" type="button" onClick={() => dialog.close()}>
            {language.t("common.cancel")}
          </Button>
          <Button
            variant="contrast"
            type="submit"
            disabled={
              state.busy ||
              (state.kind === "link"
                ? !state.link
                : !state.name.trim() || (state.kind === "remote" ? !state.url : !state.command.trim()))
            }
          >
            {language.t(state.kind === "link" ? "mcp.custom.review" : "mcp.custom.add")}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

import { createMemo, createResource, For, Match, Show, Switch } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Loader } from "@opencode/ui/loader"
import { TextField } from "@opencode/ui/text-field"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { useServerSDK } from "@/runtime/server/client"
import { ServerProvider, useServer } from "@/runtime/server/current"
import { useGlobal } from "@/runtime/server/runtime"
import { useTabs } from "@/shell/tabs/tabs"
import { cloudRequest, type CloudPath } from "./api"
import { AppDomains } from "./app-domains"
import { AppSecrets } from "./app-secrets"
import { BuyDomain } from "./buy-domain"

type Local = { name: string; directory: string; slug: string; modified: number }
type Live = { slug: string; url: string | null; visibility?: string; view?: string | null; publishedAt?: number | null }
type App = { key: string; name: string; slug: string; directory?: string; live?: Live }
type Tab = "versions" | "analytics" | "sharing" | "domains" | "secrets" | "data"
export type Call = (path: CloudPath, body?: unknown) => Promise<Record<string, unknown>>

/**
 * Every app the user has built, like ChatGPT's Sites page: the ones in their Cryzo Apps folder and
 * the ones published on Cryzo, each with its versions, analytics, sharing, domains, secrets and data.
 */
export function AppsRoute() {
  const global = useGlobal()
  const conn = createMemo(() => {
    const servers = global.servers.list()
    return servers.find((item) => item.type === "sidecar") ?? servers[0]
  })
  return (
    <Show when={conn()} keyed>
      {(conn) => (
        <ServerProvider conn={conn}>
          <AppsScreen />
        </ServerProvider>
      )}
    </Show>
  )
}

function AppsScreen() {
  const sdk = useServerSDK()
  const server = useServer()
  const global = useGlobal()
  const tabs = useTabs()
  const dialog = useDialog()
  const platform = usePlatform()
  const language = useLanguage()
  const [state, setState] = createStore({ selected: "", tab: "versions" as Tab, busy: false, error: "", confirm: "", downloaded: "" })
  // The engine needs a folder for every request; the apps themselves don't depend on which.
  const anywhere = () => global.ensureServerCtx(server.conn).projects.used()[0]?.worktree ?? ""

  const call: Call = (path, body) =>
    cloudRequest({
      url: sdk.url,
      password: sdk.http.password,
      platform,
      directory: anywhere(),
      path,
      body,
      fallback: language.t("cloud.error"),
    })

  const [local, { refetch: refetchLocal }] = createResource(() =>
    call("apps/local").then((data) => (Array.isArray(data.apps) ? (data.apps as Local[]) : [])),
  )
  const [live, { refetch: refetchLive }] = createResource(() =>
    call("apps").then((data) => (Array.isArray(data.apps) ? (data.apps as Live[]) : [])),
  )
  const ready = <T,>(resource: { state: string; latest: T | undefined }) =>
    resource.state === "ready" || resource.state === "refreshing" ? resource.latest : undefined

  // An app published from this computer shows once, under the name of its folder.
  const apps = createMemo<App[]>(() => {
    const published = ready(live) ?? []
    const folders = (ready(local) ?? []).map((app) => ({
      key: app.directory,
      name: app.name,
      slug: app.slug,
      directory: app.directory,
      live: published.find((item) => item.slug === app.slug && item.url),
    }))
    const elsewhere = published
      .filter((item) => item.url && !folders.some((app) => app.slug === item.slug))
      .map((item) => ({ key: `live:${item.slug}`, name: item.slug, slug: item.slug, live: item }))
    return [...folders, ...elsewhere]
  })
  const selected = () => apps().find((app) => app.key === state.selected)

  const refresh = () => {
    void refetchLocal()
    void refetchLive()
  }

  const build = () => {
    const directory = global.ensureServerCtx(server.conn).sync.data.path.home || anywhere()
    if (!directory) return setState("error", language.t("cloud.error"))
    void tabs.newDraft({ server: server.key, directory }, language.t("command.app.prefill"))
  }

  const edit = async (directory: string) => {
    await global.ensureServerCtx(server.conn).projects.add(directory)
    await tabs.newDraft({ server: server.key, directory }, "")
  }

  const publish = (directory: string) =>
    void import("./publish-dialog").then(({ DialogPublish }) =>
      dialog.show(() => <DialogPublish directory={directory} />, refresh),
    )

  const run = async (work: () => Promise<unknown>) => {
    setState({ busy: true, error: "" })
    await work().catch((error: unknown) => setState("error", error instanceof Error ? error.message : String(error)))
    setState("busy", false)
  }

  const unpublish = (slug: string) =>
    run(async () => {
      await call("apps/unpublish", { slug })
      setState("confirm", "")
      refresh()
    })

  const download = (slug: string) =>
    run(async () => {
      const data = await call("apps/data", { slug })
      setState("downloaded", typeof data.path === "string" ? data.path : "")
    })

  return (
    <div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-8 py-8 [font-family:var(--v2-font-family-sans)]" data-scrollable>
      <div class="mx-auto flex w-full max-w-[880px] flex-col gap-6">
        <Show
          when={selected()}
          keyed
          fallback={
            <>
              <div class="flex items-center gap-3">
                <div class="flex min-w-0 flex-1 flex-col gap-1">
                  <h1 class="text-[22px] font-[560] text-v2-text-text-base">{language.t("apps.title")}</h1>
                  <p class="text-[13px] leading-5 text-v2-text-text-muted">{language.t("apps.description")}</p>
                </div>
                <Button variant="contrast" size="large" onClick={build}>
                  {language.t("apps.new")}
                </Button>
              </div>
              <Show when={live.error}>
                <p class="text-[13px] text-v2-text-text-muted">{language.t("apps.signin")}</p>
              </Show>
              <Show when={local.loading && apps().length === 0}>
                <Loader />
              </Show>
              <Show when={!local.loading && apps().length === 0}>
                <p class="text-[13px] text-v2-text-text-muted">{language.t("apps.empty")}</p>
              </Show>
              <div class="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
                <For each={apps()}>
                  {(app) => (
                    <button
                      type="button"
                      class="flex flex-col gap-2 rounded-xl border border-v2-border-border-base bg-v2-background-bg-layer-01 p-4 text-start hover:bg-v2-overlay-simple-overlay-hover"
                      onClick={() => setState({ selected: app.key, tab: "versions", error: "", confirm: "", downloaded: "" })}
                    >
                      <div class="flex items-center gap-2">
                        <span class="min-w-0 flex-1 truncate text-[15px] font-[530] text-v2-text-text-base">{app.name}</span>
                        <Badge app={app} />
                      </div>
                      <span class="truncate font-mono text-[12px] text-v2-text-text-muted">
                        {app.live?.url ?? app.directory}
                      </span>
                      <Show when={app.live?.publishedAt}>
                        {(at) => (
                          <span class="text-[12px] text-v2-text-text-faint">
                            {language.t("apps.publishedAt", { date: new Date(at()).toLocaleString() })}
                          </span>
                        )}
                      </Show>
                    </button>
                  )}
                </For>
              </div>
            </>
          }
        >
          {(app) => (
            <>
              <div class="flex flex-col gap-3">
                <button
                  type="button"
                  class="self-start text-[13px] text-v2-text-text-muted hover:text-v2-text-text-base"
                  onClick={() => setState("selected", "")}
                >
                  ← {language.t("apps.back")}
                </button>
                <div class="flex flex-wrap items-center gap-2">
                  <h1 class="min-w-0 flex-1 truncate text-[22px] font-[560] text-v2-text-text-base">{app.name}</h1>
                  <Badge app={app} />
                  <Show when={app.live && (app.live.view ?? app.live.url)}>
                    {(url) => (
                      <Button variant="neutral" size="large" onClick={() => platform.openExternal(url())}>
                        {language.t("apps.open")}
                      </Button>
                    )}
                  </Show>
                  <Show when={app.directory}>
                    {(directory) => (
                      <>
                        <Button variant="neutral" size="large" onClick={() => void edit(directory())}>
                          {language.t("apps.edit")}
                        </Button>
                        <Button variant="contrast" size="large" onClick={() => publish(directory())}>
                          {language.t("apps.publish")}
                        </Button>
                      </>
                    )}
                  </Show>
                </div>
                <Show when={app.live?.url}>
                  {(url) => <span class="font-mono text-[12px] text-v2-text-text-muted">{url()}</span>}
                </Show>
              </div>
              <Show
                when={app.live}
                keyed
                fallback={<p class="text-[13px] text-v2-text-text-muted">{language.t("apps.notPublished")}</p>}
              >
                {(live) => (
                  <>
                    <div class="flex flex-wrap gap-1 border-b border-v2-border-border-base pb-2" role="tablist">
                      <For each={["versions", "analytics", "sharing", "domains", "secrets", "data"] as Tab[]}>
                        {(tab) => (
                          <Button
                            size="small"
                            role="tab"
                            aria-selected={state.tab === tab}
                            variant={state.tab === tab ? "neutral" : "ghost-muted"}
                            onClick={() => setState({ tab, error: "" })}
                          >
                            {language.t(`apps.tab.${tab}`)}
                          </Button>
                        )}
                      </For>
                    </div>
                    <Switch>
                      <Match when={state.tab === "versions"}>
                        <Versions slug={live.slug} call={call} onRestored={refresh} />
                      </Match>
                      <Match when={state.tab === "analytics"}>
                        <Analytics slug={live.slug} call={call} />
                      </Match>
                      <Match when={state.tab === "sharing"}>
                        <Sharing slug={live.slug} url={live.url ?? ""} visibility={live.visibility} call={call} />
                      </Match>
                      <Match when={state.tab === "domains"}>
                        <AppDomains slug={live.slug} directory={app.directory ?? anywhere()} call={call} />
                        <BuyDomain slug={live.slug} call={call} />
                      </Match>
                      <Match when={state.tab === "secrets"}>
                        <AppSecrets slug={live.slug} call={call} />
                      </Match>
                      <Match when={state.tab === "data"}>
                        <div class="flex flex-col gap-3">
                          <p class="text-[13px] leading-5 text-v2-text-text-muted">{language.t("publish.data.description")}</p>
                          <Button variant="neutral" size="large" disabled={state.busy} onClick={() => void download(live.slug)}>
                            {language.t("publish.data")}
                          </Button>
                          <Show when={state.downloaded}>
                            <p class="break-all text-[12px] text-v2-text-text-base">
                              {language.t("publish.data.saved", { path: state.downloaded })}
                            </p>
                          </Show>
                          <div class="mt-4 flex flex-col gap-2 border-t border-v2-border-border-base pt-4">
                            <Show
                              when={state.confirm === live.slug}
                              fallback={
                                <Button variant="ghost-muted" size="large" onClick={() => setState("confirm", live.slug)}>
                                  {language.t("publish.unpublish")}
                                </Button>
                              }
                            >
                              <p class="text-[13px] text-v2-state-fg-danger">{language.t("publish.unpublish.confirm")}</p>
                              <div class="flex gap-2">
                                <Button variant="ghost-muted" size="large" onClick={() => setState("confirm", "")}>
                                  {language.t("common.cancel")}
                                </Button>
                                <Button
                                  variant="neutral"
                                  size="large"
                                  disabled={state.busy}
                                  onClick={() => void unpublish(live.slug)}
                                >
                                  {language.t("publish.unpublish")}
                                </Button>
                              </div>
                            </Show>
                          </div>
                        </div>
                      </Match>
                    </Switch>
                    <Show when={state.error}>
                      <p class="text-[13px] text-v2-state-fg-danger" role="alert">
                        {state.error}
                      </p>
                    </Show>
                  </>
                )}
              </Show>
            </>
          )}
        </Show>
      </div>
    </div>
  )
}

function Badge(props: { app: App }) {
  const language = useLanguage()
  const label = () => {
    if (!props.app.live?.url) return language.t("apps.local")
    return props.app.live.visibility === "private" ? language.t("apps.private") : language.t("apps.public")
  }
  return (
    <span class="shrink-0 rounded-full bg-v2-background-bg-layer-03 px-2 py-0.5 text-[11px] font-medium text-v2-text-text-muted">
      {label()}
    </span>
  )
}

/** Errors from a section's own request, shown where they happened. */
function Failure(props: { error: unknown }) {
  const language = useLanguage()
  return (
    <p class="text-[13px] text-v2-state-fg-danger" role="alert">
      {props.error instanceof Error ? props.error.message : language.t("cloud.error")}
    </p>
  )
}

type Version = { number: number; publishedAt: number; visibility: string; live: boolean }

function Versions(props: { slug: string; call: Call; onRestored: () => void }) {
  const language = useLanguage()
  const [state, setState] = createStore({ confirm: 0, busy: false, error: "" })
  const [versions, { refetch }] = createResource(
    () => props.slug,
    (slug) => props.call("apps/versions", { slug }).then((data) => (data.result as Version[] | null) ?? []),
  )
  const list = () => (versions.state === "ready" || versions.state === "refreshing" ? versions.latest : undefined) ?? []
  const restore = async (number: number) => {
    setState({ busy: true, error: "" })
    await props.call("apps/versions/restore", { slug: props.slug, number }).then(
      () => {
        setState("confirm", 0)
        void refetch()
        props.onRestored()
      },
      (error: unknown) => setState("error", error instanceof Error ? error.message : String(error)),
    )
    setState("busy", false)
  }
  return (
    <div class="flex flex-col gap-2">
      <p class="text-[13px] leading-5 text-v2-text-text-muted">{language.t("versions.description")}</p>
      <Show when={versions.error}>{(error) => <Failure error={error()} />}</Show>
      <Show when={versions.state === "ready" && list().length === 0}>
        <p class="text-[13px] text-v2-text-text-muted">{language.t("versions.empty")}</p>
      </Show>
      <For each={list()}>
        {(version) => (
          <div class="flex items-center gap-3 rounded-lg border border-v2-border-border-base px-3 py-2 text-[13px]">
            <span class="font-[530] text-v2-text-text-base">{language.t("versions.number", { number: version.number })}</span>
            <span class="min-w-0 flex-1 truncate text-v2-text-text-muted">
              {new Date(version.publishedAt).toLocaleString()} ·{" "}
              {version.visibility === "private" ? language.t("apps.private") : language.t("apps.public")}
            </span>
            <Show
              when={!version.live}
              fallback={<span class="text-[12px] text-v2-text-text-muted">{language.t("versions.live")}</span>}
            >
              <Show
                when={state.confirm === version.number}
                fallback={
                  <Button size="small" variant="ghost-muted" onClick={() => setState("confirm", version.number)}>
                    {language.t("versions.restore")}
                  </Button>
                }
              >
                <span class="text-[12px] text-v2-text-text-base">
                  {language.t("versions.restore.confirm", { number: version.number })}
                </span>
                <Button size="small" variant="ghost-muted" onClick={() => setState("confirm", 0)}>
                  {language.t("common.cancel")}
                </Button>
                <Button size="small" variant="neutral" disabled={state.busy} onClick={() => void restore(version.number)}>
                  {language.t("versions.restore")}
                </Button>
              </Show>
            </Show>
          </div>
        )}
      </For>
      <Show when={state.error}>
        <p class="text-[13px] text-v2-state-fg-danger" role="alert">
          {state.error}
        </p>
      </Show>
    </div>
  )
}

type Day = { date: string; visits: number; views: number }

function Analytics(props: { slug: string; call: Call }) {
  const language = useLanguage()
  const [state, setState] = createStore({ days: 7 })
  const [days] = createResource(
    () => ({ slug: props.slug, days: state.days }),
    (input) => props.call("apps/analytics", input).then((data) => (data.result as Day[] | null) ?? []),
  )
  const list = () => (days.state === "ready" || days.state === "refreshing" ? days.latest : undefined) ?? []
  const total = (key: "visits" | "views") => list().reduce((sum, day) => sum + day[key], 0)
  const peak = () => Math.max(1, ...list().map((day) => day.views))
  return (
    <div class="flex flex-col gap-4">
      <div class="flex items-center gap-2">
        <p class="min-w-0 flex-1 text-[13px] leading-5 text-v2-text-text-muted">{language.t("analytics.description")}</p>
        <For each={[7, 30]}>
          {(count) => (
            <Button
              size="small"
              variant={state.days === count ? "neutral" : "ghost-muted"}
              onClick={() => setState("days", count)}
            >
              {language.t("analytics.days", { days: count })}
            </Button>
          )}
        </For>
      </div>
      <Show when={days.error}>{(error) => <Failure error={error()} />}</Show>
      <div class="flex gap-8">
        <For each={["visits", "views"] as const}>
          {(key) => (
            <div class="flex flex-col">
              <span class="text-[12px] text-v2-text-text-muted">{language.t(`analytics.${key}`)}</span>
              <span class="text-[24px] font-[560] tabular-nums text-v2-text-text-base">{total(key).toLocaleString()}</span>
            </div>
          )}
        </For>
      </div>
      <div
        class="flex h-40 items-end gap-1 border-b border-v2-border-border-base"
        role="img"
        aria-label={language.t("analytics.chart", { views: total("views"), days: state.days })}
      >
        <For each={list()}>
          {(day) => (
            <div
              class="min-w-0 flex-1 rounded-t-sm bg-v2-icon-icon-accent"
              style={{ height: `${Math.max(day.views ? 4 : 1, (day.views / peak()) * 100)}%`, opacity: day.views ? 1 : 0.25 }}
              title={language.t("analytics.day", { date: day.date, views: day.views, visits: day.visits })}
            />
          )}
        </For>
      </div>
      <Show when={list().length > 0}>
        <div class="flex justify-between text-[11px] text-v2-text-text-faint">
          <span>{list()[0]!.date}</span>
          <span>{list().at(-1)!.date}</span>
        </div>
      </Show>
    </div>
  )
}

function Sharing(props: { slug: string; url: string; visibility?: string; call: Call }) {
  const language = useLanguage()
  const [state, setState] = createStore({ email: "", busy: false, error: "" })
  const [invites, { refetch }] = createResource(
    () => props.slug,
    (slug) => props.call("apps/invites", { slug }).then((data) => (data.result as string[] | null) ?? []),
  )
  const list = () => (invites.state === "ready" || invites.state === "refreshing" ? invites.latest : undefined) ?? []
  const change = async (path: "apps/invites/add" | "apps/invites/remove", email: string) => {
    setState({ busy: true, error: "" })
    const done = await props.call(path, { slug: props.slug, email }).then(
      () => true,
      (error: unknown) => {
        setState("error", error instanceof Error ? error.message : String(error))
        return false
      },
    )
    setState("busy", false)
    if (done) {
      if (path === "apps/invites/add") setState("email", "")
      void refetch()
    }
  }
  return (
    <Show
      when={props.visibility === "private"}
      fallback={<p class="text-[13px] leading-5 text-v2-text-text-muted">{language.t("sharing.public")}</p>}
    >
      <div class="flex flex-col gap-3">
        <p class="text-[13px] leading-5 text-v2-text-text-muted">{language.t("sharing.description")}</p>
        <Show when={invites.error}>{(error) => <Failure error={error()} />}</Show>
        <Show when={invites.state === "ready" && list().length === 0}>
          <p class="text-[13px] text-v2-text-text-muted">{language.t("sharing.empty")}</p>
        </Show>
        <For each={list()}>
          {(email) => (
            <div class="flex items-center gap-2 text-[13px]">
              <span class="min-w-0 flex-1 truncate text-v2-text-text-base">{email}</span>
              <Button
                size="small"
                variant="ghost-muted"
                disabled={state.busy}
                onClick={() => void change("apps/invites/remove", email)}
              >
                {language.t("sharing.remove")}
              </Button>
            </div>
          )}
        </For>
        <form
          class="flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            void change("apps/invites/add", state.email)
          }}
        >
          <div class="min-w-0 flex-1">
            <TextField
              label={language.t("sharing.email")}
              type="email"
              value={state.email}
              onChange={(value) => setState("email", value)}
              disabled={state.busy}
            />
          </div>
          <Button type="submit" variant="neutral" size="large" disabled={state.busy || !state.email.trim()}>
            {language.t("sharing.invite")}
          </Button>
        </form>
        <Show when={list().length > 0}>
          <p class="text-[12px] leading-4 text-v2-text-text-muted">{language.t("sharing.link", { url: props.url })}</p>
        </Show>
        <Show when={state.error}>
          <p class="text-[13px] text-v2-state-fg-danger" role="alert">
            {state.error}
          </p>
        </Show>
      </div>
    </Show>
  )
}

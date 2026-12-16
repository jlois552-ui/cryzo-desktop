import { Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { ToolRegistry, type ToolProps } from "@opencode/session-ui/tool-renderer"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { useServerSDK } from "@/runtime/server/client"
import { cloudRequest } from "./api"
import { DialogPublish } from "./publish-dialog"

function PublishCard(props: ToolProps) {
  return (
    <Show when={props.status === "completed" && readyApp(props.output)}>
      {(app) => <Card directory={app().directory} slug={app().slug} published={app().published} />}
    </Show>
  )
}

function Card(props: { directory: string; slug: string; published: boolean }) {
  const sdk = useServerSDK()
  const platform = usePlatform()
  const language = useLanguage()
  const dialog = useDialog()
  const [state, setState] = createStore({
    name: props.slug,
    visibility: "",
    url: "",
    view: "",
    checking: true,
    failed: false,
    copy: "",
  })

  // The chat may outlive a change of address or audience. Only the live response can enable sharing.
  const refresh = async () => {
    setState({ checking: true, failed: false, url: "", view: "", visibility: "", copy: "" })
    const data = await cloudRequest({
      url: sdk.url,
      password: sdk.http.password,
      platform,
      directory: props.directory,
      path: "app",
      fallback: language.t("cloud.error"),
    }).catch(() => undefined)
    if (!data) return setState({ checking: false, failed: true })
    setState({
      name: typeof data.name === "string" && data.name ? data.name : props.slug,
      url: typeof data.url === "string" ? data.url : "",
      view: typeof data.view === "string" ? data.view : "",
      visibility: data.visibility === "public" || data.visibility === "private" ? data.visibility : "",
      checking: false,
    })
  }
  void refresh()

  // `view` can grant owner access. It is for Open alone, never the clipboard or the visible address.
  const publicLink = () => state.visibility === "public" && state.url
  const openLink = () => publicLink() || (state.visibility === "private" && state.view)
  const settings = () => dialog.show(() => <DialogPublish directory={props.directory} />, () => void refresh())
  const copy = async () => {
    const url = publicLink()
    if (!url) return
    await (platform.writeClipboardText?.(url) ?? navigator.clipboard.writeText(url)).then(
      () => setState("copy", "copied"),
      () => setState("copy", "failed"),
    )
  }
  const audience = () => {
    if (state.checking) return language.t("publish.card.checking")
    if (publicLink()) return language.t("publish.card.everyone")
    if (state.url && state.visibility === "private") return language.t("publish.card.owner")
    if (state.failed || state.url || props.published) return language.t("publish.card.unknown")
    return language.t("publish.card.title")
  }

  return (
    <div
      data-component="publish-card"
      class="flex min-w-0 flex-wrap items-center gap-3 rounded-xl border border-v2-border-border-muted bg-v2-background-bg-base p-3"
    >
      <div class="flex min-w-0 flex-1 basis-40 items-center gap-3">
        <span
          aria-hidden="true"
          class="flex size-9 shrink-0 items-center justify-center rounded-lg bg-v2-background-bg-subtle text-[16px] font-medium text-v2-text-text-base"
        >
          {Array.from(state.name)[0]?.toUpperCase()}
        </span>
        <div class="min-w-0">
          <p class="truncate text-[14px] font-medium leading-[var(--line-height-base)] text-v2-text-text-base" title={state.name}>
            {state.name}
          </p>
          <p class="text-[13px] leading-[var(--line-height-compact)] text-v2-text-text-muted" role="status">
            {audience()}
          </p>
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <Show when={openLink()}>
          {(url) => (
            <Button variant="contrast" size="large" onClick={() => platform.openExternal(url())}>
              {language.t("publish.open")}
            </Button>
          )}
        </Show>
        <Button variant={openLink() ? "neutral" : "contrast"} size="large" onClick={settings}>
          {state.url || props.published ? language.t("publish.card.share") : language.t("publish.action")}
        </Button>
        <Show when={publicLink()}>
          <Button variant="neutral" size="large" onClick={() => void copy()}>
            {state.copy === "copied" ? language.t("common.copied") : language.t("publish.card.copy")}
          </Button>
        </Show>
      </div>
      <Show when={state.copy === "failed"}>
        <p role="alert" class="basis-full text-[13px] leading-[var(--line-height-compact)] text-v2-text-text-muted">
          {language.t("publish.card.copyFailed")}
        </p>
      </Show>
    </div>
  )
}

function readyApp(output: string | undefined) {
  const parsed: unknown = output?.startsWith("{") ? JSON.parse(output) : undefined
  if (!parsed || typeof parsed !== "object") return
  const app = parsed as { ready?: unknown; published?: unknown; slug?: unknown; directory?: unknown }
  if ((app.ready !== true && app.published !== true) || typeof app.slug !== "string" || typeof app.directory !== "string")
    return
  return { slug: app.slug, directory: app.directory, published: app.published === true }
}

ToolRegistry.register({ name: "publish", render: PublishCard })

import { createResource, createSignal, onCleanup, Show } from "solid-js"
import { useDialog } from "@opencode/ui/context/dialog"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { useServerSDK } from "@/runtime/server/client"
import { cloudRequest } from "@/shell/cloud/api"
import { DialogPublish } from "@/shell/cloud/publish-dialog"

/**
 * Publish, above the composer, for a project that is a Cryzo app with its own database and
 * sign-in, or once the agent has shown a site in the browser pane. It checks again each time the
 * agent stops, since a build may have just finished. One click publishes without waiting for the
 * model to decide to, as ChatGPT puts Publish on its site preview.
 */
export function SessionPublishPill(props: { directory: string; sessionID?: string; idle: boolean }) {
  const sdk = useServerSDK()
  const platform = usePlatform()
  const language = useLanguage()
  const dialog = useDialog()

  // A site the agent previewed in this session can be published even when the project isn't an app.
  const [previewed, setPreviewed] = createSignal(false)
  const stopWatching = platform.browserPane?.onPreview((preview) => {
    if (preview.session === props.sessionID) setPreviewed(true)
  })
  onCleanup(() => stopWatching?.())

  // Checked when the agent stops, and as soon as it shows a site, so Publish is there while it keeps
  // polishing rather than only at the end.
  const [app, { refetch }] = createResource(
    () => (props.idle || previewed() ? props.directory : undefined),
    (directory) =>
      cloudRequest({
        url: sdk.url,
        password: sdk.http.password,
        platform,
        directory,
        path: "app",
        fallback: language.t("cloud.error"),
      })
        .then((data) => ({
          directory,
          app: data.app === true,
          url: typeof data.url === "string" ? data.url : undefined,
        }))
        .catch(() => ({ directory, app: false, url: undefined })),
  )

  // Never suspend the composer lane; show nothing until the first answer for this folder.
  const current = () => {
    const loaded = app.state === "ready" || app.state === "refreshing"
    const value = loaded ? app.latest : undefined
    return value?.directory === props.directory && (value.app || previewed()) ? value : undefined
  }

  // A project that isn't an app, such as a home folder with a site in it, asks which folder to publish.
  const publish = async (app: boolean) => {
    const picked =
      app || platform.platform !== "desktop"
        ? props.directory
        : await platform.openDirectoryPickerDialog({ title: language.t("publish.pick") })
    const directory = Array.isArray(picked) ? picked[0] : picked
    if (!directory) return
    dialog.show(() => <DialogPublish directory={directory} />, () => void refetch())
  }

  return (
    <Show when={current()}>
      {(info) => (
        <button
          type="button"
          data-component="session-publish-pill"
          class="pointer-events-auto flex h-7 min-w-0 shrink items-center gap-2 rounded-[12px] border-[0.5px] border-v2-border-border-muted bg-v2-background-bg-base px-2.5 text-[13px] font-[440] leading-text-compact tracking-[-0.04px] whitespace-nowrap text-v2-text-text-base shadow-[var(--v2-elevation-raised)] hover:bg-v2-background-bg-subtle"
          onClick={() => void publish(info().app)}
        >
          <Show when={info().url}>
            <span class="size-1.5 shrink-0 rounded-full bg-v2-state-fg-success" aria-hidden="true" />
          </Show>
          <span class="min-w-0 truncate">
            {info().url ? language.t("publish.pill.live") : language.t("publish.button")}
          </span>
        </button>
      )}
    </Show>
  )
}

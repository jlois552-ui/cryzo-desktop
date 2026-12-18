import { Select } from "@opencode/ui/select"
import { Tooltip } from "@opencode/ui/tooltip"
import { Show, createResource } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { useServerSDK } from "@/runtime/server/client"
import { cloudRequest } from "@/shell/cloud/api"

type Device = { device: string; name: string; platform: string; seenAt: number }
type RunOn = { me: string; target: string; devices: Device[] }

/** A computer that checked in within this long counts as on. */
const ONLINE_MS = 3 * 60_000

/**
 * Which of the user's computers runs this chat's next message. The chat moves to that computer, and
 * its replies sync back here. Shown once the account has more than one computer that syncs chats.
 */
export function RunOnChip(props: { sessionID: string }) {
  const sdk = useServerSDK()
  const platform = usePlatform()
  const language = useLanguage()
  const request = (target?: string | null) =>
    cloudRequest({
      url: sdk.url,
      password: sdk.http.password,
      platform,
      directory: "",
      path: "sync/chat",
      body: target === undefined ? { session: props.sessionID } : { session: props.sessionID, target },
      fallback: "",
    }).then((data) => (Array.isArray(data.devices) ? (data as unknown as RunOn) : undefined))
  const [state, { mutate }] = createResource(
    () => props.sessionID,
    () => request().catch(() => undefined),
  )
  const options = () => {
    const current = state()
    if (!current) return []
    return current.devices.map((device) => ({
      value: device.device,
      label:
        device.device === current.me
          ? language.t("runOn.here", { name: device.name })
          : Date.now() - device.seenAt < ONLINE_MS
            ? device.name
            : language.t("runOn.offline", { name: device.name }),
    }))
  }

  return (
    <Show when={options().length > 1}>
      <Tooltip value={language.t("runOn.tooltip")} placement="top" openDelay={300}>
        <div data-action="composer-run-on" class="flex items-center gap-1 text-12-regular text-text-weak">
          <span class="max-md:sr-only">{language.t("runOn.label")}</span>
          <Select
            options={options()}
            current={options().find((option) => option.value === state()?.target)}
            value={(option) => option.value}
            label={(option) => option.label}
            placement="top-start"
            gutter={6}
            onSelect={(option) => {
              const current = state()
              if (!option || !current) return
              void request(option.value === current.me ? null : option.value).then((next) => next && mutate(next))
            }}
          />
        </div>
      </Tooltip>
    </Show>
  )
}

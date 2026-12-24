import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Menu } from "@opencode/ui/menu"
import { InviteCard } from "@/billing/entry-points"
import { Show, createMemo, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useCryzoAccountActions } from "@/providers/cryzo-account"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { useServerSDK } from "@/runtime/server/client"
import { ServerProvider } from "@/runtime/server/current"
import { useGlobal } from "@/runtime/server/runtime"
import { useSettingsDialog } from "@/settings/command"

/** The sidebar's footer: Share Cryzo, as in Lovable, then the Cryzo account and Settings, as in Cline. */
export function SidebarAccount() {
  const global = useGlobal()
  const openSettings = useSettingsDialog()
  const openBilling = useSettingsDialog("billing")
  const language = useLanguage()
  // The account lives in the local Cryzo engine; other servers have none.
  const sidecar = createMemo(() => global.servers.list().find((item) => item.type === "sidecar"))

  return (
    <>
      <Show when={sidecar()} keyed>
        {(conn) => (
          <ServerProvider conn={conn}>
            <InviteCard />
          </ServerProvider>
        )}
      </Show>
      <div class="flex h-11 w-full shrink-0 items-center gap-2">
        <div class="min-w-0 flex-1">
          <Show when={sidecar()} keyed>
            {(conn) => (
              <ServerProvider conn={conn}>
                <Account onOpen={() => openBilling()} />
              </ServerProvider>
            )}
          </Show>
        </div>
        <IconButton
          variant="ghost-muted"
          icon={<Icon name="settings-gear" />}
          aria-label={language.t("sidebar.settings")}
          title={language.t("sidebar.settings")}
          onClick={() => openSettings()}
        />
      </div>
    </>
  )
}

function Account(props: { onOpen: () => void }) {
  const sdk = useServerSDK()
  const platform = usePlatform()
  const language = useLanguage()
  const [state, setState] = createStore({ loaded: false, signedIn: false, name: "", email: "" })
  let revision = 0

  const load = async () => {
    const current = ++revision
    const password = sdk.http.password

    const response = await (platform.fetch ?? fetch)(`${sdk.url}/api/cryzo/account`, {
      headers: password ? { Authorization: `Basic ${authTokenFromCredentials({ password })}` } : {},
    }).catch(() => undefined)

    const data = (await response?.json().catch(() => undefined)) as
      | { signedIn?: boolean; name?: string | null; email?: string | null }
      | undefined

    if (current !== revision) return

    if (!response?.ok || typeof data?.signedIn !== "boolean") return
    setState({ loaded: true, signedIn: data.signedIn, name: data.name ?? "", email: data.email ?? "" })
  }

  onMount(() => void load())
  onCleanup(sdk.event.on("credential.updated", () => void load()))
  const focus = () => void load()
  addEventListener("focus", focus)
  onCleanup(() => removeEventListener("focus", focus))

  const account = useCryzoAccountActions(focus, () => {
    ++revision
    setState({ signedIn: false, name: "", email: "" })
  })

  const name = () => state.name || state.email || language.t("sidebar.account.signedIn")

  const buttonClass =
    "flex h-10 w-full min-w-0 items-center gap-2 rounded-[8px] px-1.5 text-start hover:bg-v2-overlay-simple-overlay-hover"

  const buttonContent = (signedIn: boolean) => (
    <>
      <span class="grid size-7 shrink-0 place-items-center rounded-full bg-v2-background-bg-layer-03 text-[12px] font-medium leading-4 text-v2-text-text-base">
        {signedIn ? name().slice(0, 1).toUpperCase() : <Icon name="plus" size="small" />}
      </span>
      <span class="min-w-0 flex-1">
        <span class="block truncate text-[13px] leading-4 text-v2-text-text-base">
          {signedIn ? name() : language.t("sidebar.account.signIn")}
        </span>
        <span class="block truncate text-[12px] leading-4 text-v2-text-text-faint">
          {language.t(signedIn ? "sidebar.account.signedIn" : "sidebar.account.signInHint")}
        </span>
      </span>
    </>
  )

  return (
    <Show when={state.loaded}>
      <Show
        when={state.signedIn}
        fallback={
          <button type="button" data-action="sidebar-account" class={buttonClass} onClick={() => void account.signIn()}>
            {buttonContent(false)}
          </button>
        }
      >
        <Menu appearance="standard" gutter={6} modal={false} placement="top-start">
          <Menu.Trigger data-action="sidebar-account" class={buttonClass} disabled={account.busy()}>
            {buttonContent(true)}
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content>
              <Menu.Item onSelect={props.onOpen}>{language.t("settings.tab.billing")}</Menu.Item>
              <Menu.Item onSelect={() => void account.signOut()}>{language.t("sidebar.account.signOut")}</Menu.Item>
            </Menu.Content>
          </Menu.Portal>
        </Menu>
      </Show>
    </Show>
  )
}

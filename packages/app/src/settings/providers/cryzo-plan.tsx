import { Badge } from "@opencode/ui/badge"
import { Button } from "@opencode/ui/button"
import { createResource, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { useCryzoAccountActions } from "@/providers/cryzo-account"
import { track } from "@/runtime/analytics"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { useServerSDK } from "@/runtime/server/client"
import { SettingsList } from "@/settings/list"
import { showToast } from "@/shell/notifications/toast"

type Billing = {
  plan: string
  credits: number
  periodEnd?: number
  subscribed: boolean
  referralCode: string
  referredBy?: string
  payments: boolean
  plans: { id: string; name: string; monthly: number; credits: number }[]
  // Older gateways leave these out.
  freeMessages?: { monthly: number; daily: number; usedThisMonth: number; usedToday: number }
  messagesLeft?: Record<string, number>
}

/**
 * The Cryzo plan, at the top of Settings → Providers where OpenCode lists its Go subscription.
 * Paying happens on Stripe's own pages in the browser, as OpenCode sends people to its Console;
 * the credits shown here refresh when the window comes back into focus.
 */
export function CryzoPlan() {
  const sdk = useServerSDK()
  const platform = usePlatform()
  const language = useLanguage()
  const [state, setState] = createStore({ busy: false, code: "" })

  onMount(() => {
    track({ url: sdk.url, password: sdk.http.password }, platform, "plan_viewed")
  })

  const request = async (path: string, body?: unknown) => {
    const password = sdk.http.password
    const response = await (platform.fetch ?? fetch)(`${sdk.url}/api/cryzo/billing${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(password ? { Authorization: `Basic ${authTokenFromCredentials({ password })}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const data = (await response.json().catch(() => undefined)) as
      | { signedIn?: boolean; data?: Record<string, unknown>; message?: string }
      | undefined
    if (!response.ok) throw new Error(data?.message ?? language.t("billing.error"))
    return data
  }

  const [billing, { mutate, refetch }] = createResource(() =>
    request("").then((result) => (result?.signedIn ? (result.data as Billing) : null)),
  )
  const focus = () => void refetch()
  addEventListener("focus", focus)
  onCleanup(() => removeEventListener("focus", focus))
  onCleanup(sdk.event.on("credential.updated", focus))
  const account = useCryzoAccountActions(focus, () => {
    setState("code", "")
    mutate(null)
    focus()
  })
  const busy = () => state.busy || account.busy()

  const fail = (error: unknown) =>
    showToast({
      title: language.t("billing.error"),
      description: error instanceof Error ? error.message : String(error),
    })

  // Checkout and the Customer Portal are Stripe pages; the gateway returns their address.
  const openStripe = async (path: string, body: unknown) => {
    setState("busy", true)
    await request(path, body)
      .then((result) => {
        const url = result?.data?.url
        if (typeof url !== "string") throw new Error(language.t("billing.checkoutUnavailable"))
        platform.openExternal(url)
        showToast({ title: language.t("billing.opened"), description: language.t("billing.opened.body") })
      })
      .catch(fail)
    setState("busy", false)
  }

  const applyCode = async () => {
    setState("busy", true)
    await request("/referral", { code: state.code })
      .then(() => {
        setState("code", "")
        showToast({ variant: "success", icon: "circle-check", title: language.t("billing.referral.applied") })
        return refetch()
      })
      .catch(fail)
    setState("busy", false)
  }

  const current = () => billing()?.plans.find((plan) => plan.id === billing()?.plan)
  const paid = () => billing()?.plans.filter((plan) => plan.monthly > 0) ?? []

  return (
    <div class="settings-section" data-component="cryzo-plan-section">
      <h3 class="settings-section-title">{language.t("billing.title")}</h3>
      <p class="settings-provider-description">{language.t("billing.description")}</p>
      <Show
        when={billing.state !== "errored"}
        fallback={<p class="settings-provider-description">{language.t("billing.error")}</p>}
      >
        <Show
          when={billing()}
          fallback={
            <Show when={billing.state === "ready"}>
              <SettingsList variant="catalog">
                <div class="settings-provider-row">
                  <span class="settings-provider-description">{language.t("billing.signIn")}</span>
                  <Button size="normal" variant="neutral" onClick={() => void account.signIn()}>
                    {language.t("billing.signIn.action")}
                  </Button>
                </div>
              </SettingsList>
            </Show>
          }
        >
          {(value) => (
            <SettingsList variant="catalog">
              <div class="settings-provider-row" data-slot="cryzo-plan-current">
                <div class="settings-provider-copy">
                  <div class="settings-provider-main">
                    <span class="settings-provider-name">{current()?.name ?? value().plan}</span>
                    <Show when={value().plan !== "free" || !value().freeMessages}>
                      <Badge>{language.t("billing.credits", { credits: String(value().credits) })}</Badge>
                    </Show>
                  </div>
                  <Show when={value().plan === "free" ? value().freeMessages : undefined}>
                    {(free) => (
                      <>
                        <p class="settings-provider-description" data-slot="cryzo-plan-free-messages">
                          {language.t("billing.free", {
                            left: String(Math.max(0, free().monthly - free().usedThisMonth)),
                            monthly: String(free().monthly),
                            today: String(Math.max(0, Math.min(free().daily - free().usedToday, free().monthly - free().usedThisMonth))),
                            daily: String(free().daily),
                          })}
                        </p>
                        <Show when={value().credits > 0}>
                          <p class="settings-provider-description">
                            {language.t("billing.bonusCredits", { credits: String(value().credits) })}
                          </p>
                        </Show>
                      </>
                    )}
                  </Show>
                  <Show when={value().plan !== "free" && value().credits > 0 ? value().messagesLeft : undefined}>
                    {(left) => (
                      <p class="settings-provider-description" data-slot="cryzo-plan-estimate">
                        {language.t("billing.estimate", {
                          deepseek: String(left()["deepseek/deepseek-v4.1-flash-1214"] ?? 0),
                          sonnet: String(left()["anthropic/claude-sonnet-5.6"] ?? left()["anthropic/claude-sonnet-5.5"] ?? 0),
                          opus: String(left()["anthropic/claude-opus-5.6"] ?? left()["anthropic/claude-opus-5.5"] ?? 0),
                        })}
                      </p>
                    )}
                  </Show>
                  <Show when={value().periodEnd}>
                    {(end) => (
                      <p class="settings-provider-description">
                        {language.t("billing.renews", { date: new Date(end()).toLocaleDateString(language.intl()) })}
                      </p>
                    )}
                  </Show>
                </div>
                <div class="flex shrink-0 flex-wrap justify-end gap-2">
                  <Show when={value().subscribed}>
                    <Button
                      size="normal"
                      variant="neutral"
                      disabled={busy() || !value().payments}
                      onClick={() => void openStripe("/checkout", { topUp: true })}
                    >
                      {language.t("billing.topUp")}
                    </Button>
                    <Button
                      size="normal"
                      variant="ghost-muted"
                      disabled={busy()}
                      onClick={() => void openStripe("/portal", {})}
                    >
                      {language.t("billing.manage")}
                    </Button>
                  </Show>
                  <Button size="normal" variant="ghost-muted" disabled={busy()} onClick={() => void account.signOut()}>
                    {language.t("sidebar.account.signOut")}
                  </Button>
                </div>
              </div>

              <Show when={!value().payments}>
                <div class="settings-provider-row" data-slot="cryzo-plan-checkout-unavailable">
                  <p class="settings-provider-description">{language.t("billing.checkoutUnavailable")}</p>
                </div>
              </Show>
              <For each={paid()}>
                {(plan) => (
                  <div class="settings-provider-row" data-slot="cryzo-plan-option">
                    <div class="settings-provider-copy">
                      <div class="settings-provider-main">
                        <span class="settings-provider-name">{plan.name}</span>
                        <Show when={plan.id === value().plan}>
                          <Badge>{language.t("billing.current")}</Badge>
                        </Show>
                      </div>
                      <p class="settings-provider-description">
                        {language.t("billing.plan.price", { price: String(plan.monthly) })} ·{" "}
                        {language.t("billing.plan.credits", { credits: String(plan.credits) })}
                      </p>
                    </div>
                    <Show when={plan.id !== value().plan}>
                      <Button
                        size="normal"
                        variant="neutral"
                        disabled={busy() || (!value().subscribed && !value().payments)}
                        // A subscriber changes plan in the Customer Portal, which prorates it.
                        onClick={() =>
                          void (value().subscribed
                            ? openStripe("/portal", {})
                            : openStripe("/checkout", { plan: plan.id }))
                        }
                      >
                        {language.t("billing.upgrade")}
                      </Button>
                    </Show>
                  </div>
                )}
              </For>

              <div class="settings-provider-row" data-slot="cryzo-plan-referral">
                <div class="settings-provider-copy">
                  <div class="settings-provider-main">
                    <span class="settings-provider-name">{language.t("billing.referral.title")}</span>
                    <Badge>{value().referralCode}</Badge>
                  </div>
                  <p class="settings-provider-description">{language.t("billing.referral.body")}</p>
                </div>
                <Button
                  size="normal"
                  variant="ghost-muted"
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(value().referralCode)
                      .then(() => showToast({ title: language.t("billing.referral.copied") }))
                  }
                >
                  {language.t("billing.referral.copy")}
                </Button>
              </div>

              <Show when={!value().referredBy}>
                <form
                  class="settings-provider-row"
                  data-slot="cryzo-plan-code"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void applyCode()
                  }}
                >
                  <input
                    class="min-w-0 flex-1 rounded-md border-[0.5px] border-v2-border-border-base bg-transparent px-2 py-1 text-13-regular text-v2-text-text-base"
                    placeholder={language.t("billing.referral.enter")}
                    aria-label={language.t("billing.referral.enter")}
                    maxLength={32}
                    value={state.code}
                    onInput={(event) => setState("code", event.currentTarget.value)}
                  />
                  <Button type="submit" size="normal" variant="neutral" disabled={busy() || !state.code.trim()}>
                    {language.t("billing.referral.apply")}
                  </Button>
                </form>
              </Show>
            </SettingsList>
          )}
        </Show>
      </Show>
    </div>
  )
}

/** Settings > Plan & billing, where ChatGPT keeps Settings > Billing. Your name in the sidebar opens it. */
export function SettingsBilling(props: { headerAction?: JSX.Element }) {
  const language = useLanguage()
  return (
    <>
      <div class="settings-tab-header">
        <div class="settings-tab-header-row">
          <div class="flex min-w-0 flex-col gap-1">
            <h2 class="settings-tab-title">{language.t("settings.tab.billing")}</h2>
            <span class="text-11-regular text-v2-text-text-muted">{language.t("settings.billing.description")}</span>
          </div>
          <div class="settings-tab-header-actions">{props.headerAction}</div>
        </div>
      </div>
      <div class="settings-tab-body settings-tab-body--sectioned">
        <CryzoPlan />
      </div>
    </>
  )
}

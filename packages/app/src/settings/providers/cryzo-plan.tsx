import { Badge } from "@opencode/ui/badge"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { For, onMount, Show, type JSX } from "solid-js"
import { DialogInvite } from "@/billing/invite-dialog"
import { useCryzoBilling } from "@/billing/state"
import { useCryzoAccountActions } from "@/providers/cryzo-account"
import { track } from "@/runtime/analytics"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { useServerSDK } from "@/runtime/server/client"
import { SettingsList } from "@/settings/list"

/**
 * The Cryzo plan, at the top of Settings → Providers where OpenCode lists its Go subscription.
 * Paying happens on Stripe's own pages in the browser, as OpenCode sends people to its Console.
 */
export function CryzoPlan() {
  const sdk = useServerSDK()
  const platform = usePlatform()
  const language = useLanguage()
  const dialog = useDialog()
  const billing = useCryzoBilling()

  onMount(() => {
    track({ url: sdk.url, password: sdk.http.password }, platform, "plan_viewed")
  })

  const account = useCryzoAccountActions(
    () => void billing.refresh(),
    () => void billing.refresh(),
  )

  const busy = () => billing.busy() || account.busy()

  const current = () => billing.current()?.plans.find((plan) => plan.id === billing.current()?.plan)
  const paid = () => billing.current()?.plans.filter((plan) => plan.monthly > 0) ?? []

  return (
    <div class="settings-section" data-component="cryzo-plan-section">
      <h3 class="settings-section-title">{language.t("billing.title")}</h3>
      <p class="settings-provider-description">{language.t("billing.description")}</p>
      <Show
        when={!billing.failed()}
        fallback={<p class="settings-provider-description">{language.t("billing.error")}</p>}
      >
        <Show
          when={billing.current()}
          fallback={
            <Show when={billing.current() === null}>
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
                      onClick={() => void billing.pay("/checkout", { topUp: true })}
                    >
                      {language.t("billing.topUp")}
                    </Button>
                    <Button
                      size="normal"
                      variant="ghost-muted"
                      disabled={busy()}
                      onClick={() => void billing.pay("/portal", {})}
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
                            ? billing.pay("/portal", {})
                            : billing.pay("/checkout", { plan: plan.id }))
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
                  </div>
                  <p class="settings-provider-description">{language.t("invite.body")}</p>
                </div>
                <Button size="normal" variant="neutral" onClick={() => void dialog.push(() => <DialogInvite />)}>
                  {language.t("billing.referral.open")}
                </Button>
              </div>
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

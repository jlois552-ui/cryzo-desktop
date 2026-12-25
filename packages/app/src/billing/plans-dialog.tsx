import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { track } from "@/runtime/analytics"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { useServerSDK } from "@/runtime/server/client"
import { showToast } from "@/shell/notifications/toast"
import { DialogInvite } from "./invite-dialog"
import { useCryzoBilling } from "./state"

/** What stopped the user, which the dialog's title says; none when they opened it themselves. */
export type PlansReason = "credits" | "free" | "model"

const topUp = "topup"

/**
 * Cryzo's plans, over whatever the user was doing: from the Upgrade button, and when a message is
 * refused for want of credits, as Lovable opens its plans instead of building. It closes by itself
 * once the payment made in the browser arrives.
 */
export function DialogPlans(props: { reason?: PlansReason; origin?: string }) {
  const billing = useCryzoBilling()
  const dialog = useDialog()
  const language = useLanguage()
  const platform = usePlatform()
  const sdk = useServerSDK()
  const [state, setState] = createStore({ choice: "", from: undefined as undefined | { plan: string; credits: number } })

  onMount(() =>
    track(
      { url: sdk.url, password: sdk.http.password },
      platform,
      "plan_viewed",
      { origin: props.origin ?? props.reason ?? "direct" },
    ),
  )

  const options = createMemo(() => {
    const value = billing.current()

    if (!value) return []
    const now = value.plans.find((plan) => plan.id === value.plan)?.monthly ?? 0

    return [
      ...(value.plan === "free"
        ? []
        : [{ id: topUp, name: language.t("plans.topUp"), price: language.t("plans.topUp.price"), detail: language.t("plans.topUp.detail") }]),
      ...value.plans
        .filter((plan) => plan.monthly > now)
        .map((plan) => ({
          id: plan.id,
          name: plan.name,
          price: language.t("billing.plan.price", { price: String(plan.monthly) }),
          detail: language.t("billing.plan.credits", { credits: plan.credits.toLocaleString(language.intl()) }),
        })),
    ]
  })

  const choice = () => options().find((option) => option.id === state.choice) ?? options()[0]

  const title = () => {
    if (props.reason === "credits") return language.t("plans.credits.title")

    if (props.reason === "free") return language.t("plans.free.title")

    if (props.reason === "model") return language.t("plans.model.title")

    return language.t("plans.title")
  }

  const description = () => {
    if (props.reason === "credits") return language.t("plans.credits.body")

    if (props.reason !== "free") return language.t("plans.body")
    const free = billing.current()?.freeMessages

    return language.t(free && free.usedThisMonth >= free.monthly ? "plans.free.month" : "plans.free.day")
  }

  const pay = async () => {
    const value = billing.current()
    const picked = choice()

    if (!value || !picked) return

    const opened = await (picked.id === topUp
      ? billing.pay("/checkout", { topUp: true })
      : // A subscriber changes plan in the Customer Portal, which prorates it.
        value.subscribed
        ? billing.pay("/portal", {})
        : billing.pay("/checkout", { plan: picked.id }))

    if (opened) setState("from", { plan: value.plan, credits: value.credits })
  }

  createEffect(() => {
    if (!state.from) return
    const timer = setInterval(() => void billing.refresh(), 4_000)
    onCleanup(() => clearInterval(timer))
  })
  createEffect(() => {
    const value = billing.current()

    if (!state.from || !value) return

    if (value.plan === state.from.plan && value.credits <= state.from.credits) return
    showToast({ variant: "success", icon: "circle-check", title: language.t("plans.paid") })
    dialog.close()
  })

  return (
    <Dialog fit containerClass="!w-[min(calc(100vw_-_32px),440px)] !rounded-xl">
      <DialogHeader>
        <DialogTitleGroup title={title()} description={description()} />
      </DialogHeader>
      <DialogBody>
        <form
          data-component="cryzo-plans"
          class="flex w-full flex-col gap-4 px-4 pb-4 pt-2"
          onSubmit={(event) => {
            event.preventDefault()
            void pay()
          }}
        >
          <Show when={billing.failed()}>
            <p class="text-[13px] leading-5 text-v2-text-text-muted" role="alert">
              {language.t("billing.error")}
            </p>
          </Show>
          <fieldset class="flex flex-col gap-2">
            <legend class="sr-only">{language.t("billing.title")}</legend>
            <For each={options()}>
              {(option) => (
                <label
                  data-slot="cryzo-plans-option"
                  class="flex cursor-pointer items-center gap-3 rounded-[10px] border-[0.5px] border-v2-border-border-base px-3.5 py-3 hover:bg-v2-overlay-simple-overlay-hover has-[:checked]:bg-v2-overlay-simple-overlay-pressed has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-v2-border-border-focus"
                >
                  <input
                    type="radio"
                    name="cryzo-plan"
                    class="size-4 shrink-0 accent-v2-background-bg-accent"
                    value={option.id}
                    checked={choice()?.id === option.id}
                    onChange={() => setState("choice", option.id)}
                  />
                  <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span class="text-[13px] font-[530] leading-5 text-v2-text-text-base">{option.name}</span>
                    <span class="text-[12px] leading-4 text-v2-text-text-muted">{option.detail}</span>
                  </span>
                  <span class="shrink-0 text-[13px] font-[530] tabular-nums text-v2-text-text-base">{option.price}</span>
                </label>
              )}
            </For>
          </fieldset>
          <Show when={billing.current() && !billing.current()?.payments}>
            <p class="text-[13px] leading-5 text-v2-text-text-muted">{language.t("billing.checkoutUnavailable")}</p>
          </Show>
          <Button
            type="submit"
            variant="contrast"
            size="large"
            class="w-full"
            autofocus
            disabled={billing.busy() || !choice() || !billing.current()?.payments}
          >
            {state.from
              ? language.t("plans.again")
              : choice()?.id === topUp
                ? language.t("plans.topUp")
                : language.t("plans.upgrade", { plan: choice()?.name ?? "" })}
          </Button>
          <Show when={billing.current()?.referralCode}>
            <Button
              variant="ghost"
              size="large"
              class="w-full"
              onClick={() => void dialog.show(() => <DialogInvite />)}
            >
              {language.t("plans.invite")}
            </Button>
          </Show>
        </form>
      </DialogBody>
    </Dialog>
  )
}

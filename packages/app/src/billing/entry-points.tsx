import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { DialogInvite } from "./invite-dialog"
import { DialogPlans } from "./plans-dialog"
import { useCryzoBilling } from "./state"

/** Upgrade, always in view at the top right while on Cryzo Free, where Lovable keeps it. */
export function UpgradeButton() {
  const billing = useCryzoBilling()
  const dialog = useDialog()
  const language = useLanguage()

  return (
    <Show when={billing.current()?.plan === "free" && billing.current()?.payments}>
      <Button
        variant="contrast"
        class="shrink-0"
        data-action="cryzo-upgrade"
        onClick={() => void dialog.show(() => <DialogPlans />)}
      >
        {language.t("billing.upgrade")}
      </Button>
    </Show>
  )
}

const card =
  "flex w-full min-w-0 flex-col items-start gap-0.5 rounded-[10px] border-[0.5px] border-v2-border-border-base bg-v2-background-bg-base px-3 py-2.5 text-start shadow-[var(--v2-elevation-raised)] hover:bg-v2-background-bg-subtle"

/**
 * Share Cryzo, at the foot of the sidebar: what inviting earns, one click from the link. On Cryzo
 * Free an Upgrade card waits behind it with only its top edge showing, and rises above it while the
 * pointer or the keyboard is on either, as Lovable's does.
 */
export function InviteCard() {
  const billing = useCryzoBilling()
  const dialog = useDialog()
  const language = useLanguage()

  return (
    <Show when={billing.current()?.referralCode}>
      <div data-component="cryzo-cards" class="group/cards relative w-full">
        <Show when={billing.current()?.plan === "free" && billing.current()?.payments}>
          {/* The padding fills the gap between the raised cards, so the pointer can cross it. */}
          <div class="absolute inset-x-0 bottom-0 origin-top translate-y-0.5 scale-x-95 transition-transform duration-200 ease-out group-focus-within/cards:-translate-y-full group-focus-within/cards:scale-x-100 group-hover/cards:-translate-y-full group-hover/cards:scale-x-100 motion-reduce:transition-none">
            <div class="pb-2">
              <button
                type="button"
                data-action="cryzo-upgrade-card"
                class={card}
                onClick={() => void dialog.show(() => <DialogPlans />)}
              >
                <span class="w-full truncate text-[13px] font-[530] leading-4 text-v2-text-text-base">
                  {language.t("upgrade.card.title")}
                </span>
                <span class="w-full truncate text-[12px] leading-4 text-v2-text-text-muted">
                  {language.t("upgrade.card.body")}
                </span>
              </button>
            </div>
          </div>
        </Show>
        <button
          type="button"
          data-action="cryzo-invite"
          class={`relative ${card}`}
          onClick={() => void dialog.show(() => <DialogInvite />)}
        >
          <span class="w-full truncate text-[13px] font-[530] leading-4 text-v2-text-text-base">
            {language.t("invite.card.title")}
          </span>
          <span class="w-full truncate text-[12px] leading-4 text-v2-text-text-muted">
            {language.t("invite.card.body")}
          </span>
        </button>
      </div>
    </Show>
  )
}

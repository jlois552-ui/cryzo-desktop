import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { showToast } from "@/shell/notifications/toast"
import { useCryzoBilling } from "./state"

/** The user's invite link, ways to share it, and who joined, as Lovable's Share Lovable card opens. */
export function DialogInvite() {
  const billing = useCryzoBilling()
  const language = useLanguage()
  const platform = usePlatform()
  const [state, setState] = createStore({ code: "", copied: false })

  // Gateways from before invite links only have the code, which a friend types in.
  const share = () => billing.current()?.referralLink ?? billing.current()?.referralCode ?? ""

  const copy = () =>
    (platform.writeClipboardText?.(share()) ?? navigator.clipboard.writeText(share())).then(
      () => setState("copied", true),
      () => showToast({ variant: "error", title: language.t("common.requestFailed") }),
    )

  const places = (link: string) => {
    const text = language.t("invite.message")

    return [
      { name: "WhatsApp", url: `https://wa.me/?${new URLSearchParams({ text: `${text} ${link}` })}` },
      { name: "X", url: `https://x.com/intent/post?${new URLSearchParams({ text, url: link })}` },
      { name: "LinkedIn", url: `https://www.linkedin.com/sharing/share-offsite/?${new URLSearchParams({ url: link })}` },
    ]
  }

  return (
    <Dialog fit containerClass="!w-[min(calc(100vw_-_32px),440px)] !rounded-xl">
      <DialogHeader>
        <DialogTitleGroup title={language.t("invite.title")} description={language.t("invite.body")} />
      </DialogHeader>
      <DialogBody>
        <div data-component="cryzo-invite" class="flex w-full flex-col gap-5 px-4 pb-4 pt-2">
          <div class="flex items-center gap-2">
            <input
              readonly
              data-slot="cryzo-invite-link"
              class="h-9 min-w-0 flex-1 rounded-[8px] border-[0.5px] border-v2-border-border-base bg-transparent px-3 text-[13px] text-v2-text-text-base"
              aria-label={language.t("invite.link")}
              value={share()}
              onFocus={(event) => event.currentTarget.select()}
            />
            <Button variant="contrast" size="large" autofocus disabled={!share()} onClick={() => void copy()}>
              {language.t(state.copied ? "common.copied" : "invite.copy")}
            </Button>
          </div>
          <Show when={billing.current()?.referralLink}>
            {(link) => (
              <div class="flex gap-2">
                <For each={places(link())}>
                  {(place) => (
                    <Button variant="neutral" class="flex-1" onClick={() => platform.openExternal(place.url)}>
                      {place.name}
                    </Button>
                  )}
                </For>
              </div>
            )}
          </Show>
          <Show when={billing.current()?.referrals}>
            {(joined) => (
              <p data-slot="cryzo-invite-counts" class="text-[13px] leading-5 text-v2-text-text-base">
                {language.t("invite.counts", {
                  joined: String(joined()),
                  subscribed: String(billing.current()?.referralsSubscribed ?? 0),
                })}
              </p>
            )}
          </Show>
          <p class="text-[12px] leading-4 text-v2-text-text-muted">{language.t("invite.terms")}</p>
          <Show when={billing.current() && !billing.current()?.referredBy}>
            <form
              class="flex items-center gap-2 border-t border-v2-border-border-muted pt-4"
              onSubmit={(event) => {
                event.preventDefault()
                void billing.join(state.code).then((joined) => joined && setState("code", ""))
              }}
            >
              <input
                class="h-7 min-w-0 flex-1 rounded-[6px] border-[0.5px] border-v2-border-border-base bg-transparent px-2 text-[13px] text-v2-text-text-base"
                placeholder={language.t("billing.referral.enter")}
                aria-label={language.t("billing.referral.enter")}
                maxLength={32}
                value={state.code}
                onInput={(event) => setState("code", event.currentTarget.value)}
              />
              <Button type="submit" variant="neutral" disabled={billing.busy() || !state.code.trim()}>
                {language.t("billing.referral.apply")}
              </Button>
            </form>
          </Show>
        </div>
      </DialogBody>
    </Dialog>
  )
}

import { createResource, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { TextField } from "@opencode/ui/text-field"
import { useLanguage } from "@/runtime/i18n/language"
import type { Call } from "./apps-page"

type Found = { domain: string; available: boolean; price: string | null; renewal: string | null; reason: string | null }
type Bought = { domain: string; status: "registering" | "active" | "failed"; expiresAt: number | null; error: string | null }

const CONTACT = ["name", "organization", "email", "phone", "street", "city", "state", "postalCode", "countryCode"] as const
type Contact = Record<(typeof CONTACT)[number], string>

/**
 * Buying a domain for a published app, which ChatGPT Sites leaves to other registrars: search, pick
 * a name with its yearly price, enter who owns it, and confirm the exact name and price. Cryzo
 * registers it and the app answers on it and its www, with no DNS steps.
 */
export function BuyDomain(props: { slug: string; call: Call }) {
  const language = useLanguage()
  const [state, setState] = createStore({
    query: "",
    found: [] as Found[],
    canBuy: false,
    searched: false,
    chosen: undefined as Found | undefined,
    confirm: false,
    contact: Object.fromEntries(CONTACT.map((key) => [key, ""])) as Contact,
    busy: false,
    error: "",
  })
  const [bought, { refetch }] = createResource(
    () => props.slug,
    (slug) => props.call("apps/domains/bought", { slug }).then((data) => (data.result as Bought[] | null) ?? []),
  )
  const owned = () => (bought.state === "ready" || bought.state === "refreshing" ? bought.latest : undefined) ?? []

  const run = async (work: () => Promise<unknown>) => {
    setState({ busy: true, error: "" })
    const done = await work().then(
      () => true,
      (error: unknown) => {
        setState("error", error instanceof Error ? error.message : String(error))
        return false
      },
    )
    setState("busy", false)
    return done
  }

  const search = () =>
    run(async () => {
      const data = await props.call("apps/domains/search", { query: state.query })
      const result = (data.result ?? {}) as { domains?: Found[]; canBuy?: boolean }
      setState({ found: result.domains ?? [], canBuy: result.canBuy === true, searched: true, chosen: undefined, confirm: false })
    })

  const buy = (chosen: Found) =>
    run(async () => {
      await props.call("apps/domains/buy", {
        slug: props.slug,
        domain: chosen.domain,
        price: chosen.price,
        contact: state.contact,
      })
      setState({ chosen: undefined, confirm: false, found: [], searched: false, query: "" })
      void refetch()
    })

  const complete = () => CONTACT.every((key) => key === "organization" || state.contact[key].trim())

  return (
    <div class="mt-4 flex flex-col gap-3 rounded-lg border border-v2-border-border-base p-3">
      <p class="text-[13px] font-[530] text-v2-text-text-base">{language.t("buy.title")}</p>
      <p class="text-[12px] leading-4 text-v2-text-text-muted">{language.t("buy.description")}</p>
      <For each={owned()}>
        {(domain) => (
          <div class="flex items-center gap-2 text-[13px]">
            <span class="min-w-0 flex-1 truncate font-mono text-v2-text-text-base">{domain.domain}</span>
            <span class="text-[12px] text-v2-text-text-muted">
              {domain.status === "active"
                ? domain.expiresAt
                  ? language.t("buy.expires", { date: new Date(domain.expiresAt).toLocaleDateString() })
                  : language.t("buy.active")
                : domain.status === "registering"
                  ? language.t("buy.registering")
                  : language.t("buy.failed", { error: domain.error ?? "" })}
            </span>
            <Show when={domain.status === "registering"}>
              <Button size="small" variant="ghost-muted" onClick={() => void refetch()}>
                {language.t("domains.check")}
              </Button>
            </Show>
            <Show when={domain.status === "failed"}>
              <Button
                size="small"
                variant="ghost-muted"
                onClick={() =>
                  void run(() => props.call("apps/domains/bought/dismiss", { domain: domain.domain })).then(() => refetch())
                }
              >
                {language.t("buy.dismiss")}
              </Button>
            </Show>
          </div>
        )}
      </For>
      <form
        class="flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          void search()
        }}
      >
        <div class="min-w-0 flex-1">
          <TextField
            label={language.t("buy.search")}
            hideLabel
            placeholder="mycoolapp"
            value={state.query}
            onChange={(value) => setState("query", value.trim().toLowerCase())}
            disabled={state.busy}
            autocomplete="off"
            spellcheck={false}
          />
        </div>
        <Button type="submit" variant="neutral" size="large" disabled={state.busy || !state.query}>
          {language.t("buy.search")}
        </Button>
      </form>
      <Show when={state.searched && state.found.length === 0}>
        <p class="text-[12px] text-v2-text-text-muted">{language.t("buy.none")}</p>
      </Show>
      <For each={state.found}>
        {(found) => (
          <div class="flex items-center gap-2 text-[13px]">
            <span class="min-w-0 flex-1 truncate font-mono text-v2-text-text-base">{found.domain}</span>
            <Show
              when={found.available && found.price}
              fallback={<span class="text-[12px] text-v2-text-text-muted">{found.reason}</span>}
            >
              {(price) => (
                <>
                  <span class="text-[12px] tabular-nums text-v2-text-text-base">{language.t("buy.price", { price: price() })}</span>
                  <Button
                    size="small"
                    variant={state.chosen?.domain === found.domain ? "neutral" : "ghost-muted"}
                    disabled={!state.canBuy || state.busy}
                    onClick={() => setState({ chosen: found, confirm: false })}
                  >
                    {language.t("buy.choose")}
                  </Button>
                </>
              )}
            </Show>
          </div>
        )}
      </For>
      <Show when={state.searched && !state.canBuy && state.found.some((found) => found.available)}>
        <p class="text-[12px] leading-4 text-v2-text-text-muted">{language.t("buy.soon")}</p>
      </Show>
      <Show when={state.chosen} keyed>
        {(chosen) => (
          <form
            class="flex flex-col gap-2 border-t border-v2-border-border-base pt-3"
            onSubmit={(event) => {
              event.preventDefault()
              setState("confirm", true)
            }}
          >
            <p class="text-[12px] leading-4 text-v2-text-text-muted">{language.t("buy.contact")}</p>
            <For each={CONTACT}>
              {(key) => (
                <TextField
                  label={language.t(`buy.field.${key}`)}
                  value={state.contact[key]}
                  placeholder={key === "phone" ? "+1.5555551234" : key === "countryCode" ? "US" : undefined}
                  onChange={(value) => setState("contact", key, value)}
                  disabled={state.busy}
                />
              )}
            </For>
            <Show
              when={state.confirm}
              fallback={
                <Button type="submit" variant="neutral" size="large" disabled={!complete() || state.busy}>
                  {language.t("buy.review")}
                </Button>
              }
            >
              <p class="text-[13px] text-v2-text-text-base" role="alert">
                {language.t("buy.confirm", { domain: chosen.domain, price: chosen.price ?? "" })}
              </p>
              <div class="flex gap-2">
                <Button variant="ghost-muted" size="large" onClick={() => setState("confirm", false)}>
                  {language.t("common.cancel")}
                </Button>
                <Button variant="contrast" size="large" disabled={state.busy} onClick={() => void buy(chosen)}>
                  {state.busy ? language.t("buy.busy") : language.t("buy.action", { price: chosen.price ?? "" })}
                </Button>
              </div>
            </Show>
          </form>
        )}
      </Show>
      <Show when={state.error}>
        <p class="text-[12px] text-v2-state-fg-danger" role="alert">
          {state.error}
        </p>
      </Show>
    </div>
  )
}

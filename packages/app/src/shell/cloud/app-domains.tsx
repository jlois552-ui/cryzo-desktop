import { createResource, createSignal, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { TextField } from "@opencode/ui/text-field"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { useServer } from "@/runtime/server/current"
import { useTabs } from "@/shell/tabs/tabs"

type Call = (
  path: "apps/domains" | "apps/domains/add" | "apps/domains/remove",
  body: unknown,
) => Promise<Record<string, unknown>>

type Domain = {
  hostname: string
  status: "active" | "pending"
  records: { type: string; name: string; value: string }[]
  problems: string[]
}

/**
 * A published app's own domains, like ChatGPT Sites' "Add domain": the user enters a domain, adds the
 * DNS records shown, and checks again until it is active. The HTTPS certificate is issued on its own.
 * Like ChatGPT's "ask ChatGPT to do it", the agent can add the records instead: Ask Cryzo opens a new
 * chat in the app's folder with the request ready to send.
 */
export function AppDomains(props: { slug: string; directory: string; call: Call }) {
  const language = useLanguage()
  const server = useServer()
  const tabs = useTabs()
  const dialog = useDialog()
  const [state, setState] = createStore({ hostname: "", busy: false, error: "", confirm: "" })
  const [domains, { refetch }] = createResource(
    () => props.slug,
    (slug) =>
      props.call("apps/domains", { slug }).then((data) => (Array.isArray(data.domains) ? (data.domains as Domain[]) : [])),
  )

  // Reading the resource directly would suspend and blank the dialog while it loads.
  const list = () => (domains.state === "ready" || domains.state === "refreshing" ? domains.latest : undefined) ?? []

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
    if (done) void refetch()
    return done
  }

  const add = async () => {
    const added = await run(() => props.call("apps/domains/add", { slug: props.slug, hostname: state.hostname }))
    if (added) setState("hostname", "")
  }

  const ask = async (domain: Domain) => {
    const records = domain.records.map((record) => `${record.type}  ${record.name}  ${record.value}`).join("\n")
    await tabs.newDraft(
      { server: server.key, directory: props.directory },
      language.t("domains.ask.prompt", { hostname: domain.hostname, app: props.slug, records }),
    )
    dialog.close()
  }

  return (
    <div class="flex flex-col gap-3 rounded-lg border border-v2-border-border-base p-3">
      <p class="text-[12px] leading-4 text-v2-text-text-muted">{language.t("domains.description")}</p>
      <p class="text-[12px] leading-4 text-v2-text-text-muted">{language.t("domains.apex")}</p>
      <Show when={domains.error}>
        <p class="text-[12px] text-v2-state-fg-danger" role="alert">
          {domains.error instanceof Error ? domains.error.message : language.t("cloud.error")}
        </p>
      </Show>
      <For each={list()}>
        {(domain) => (
          <div class="flex flex-col gap-2">
            <div class="flex items-center gap-2 text-[13px]">
              <span class="min-w-0 flex-1 truncate font-mono text-v2-text-text-base">{domain.hostname}</span>
              <span class="text-[12px] text-v2-text-text-muted">
                {domain.status === "active" ? language.t("domains.active") : language.t("domains.pending")}
              </span>
              <Show
                when={state.confirm === domain.hostname}
                fallback={
                  <Button
                    size="small"
                    variant="ghost-muted"
                    disabled={state.busy}
                    onClick={() => setState("confirm", domain.hostname)}
                  >
                    {language.t("domains.remove")}
                  </Button>
                }
              >
                <Button size="small" variant="ghost-muted" onClick={() => setState("confirm", "")}>
                  {language.t("common.cancel")}
                </Button>
                <Button
                  size="small"
                  variant="neutral"
                  disabled={state.busy}
                  onClick={() =>
                    void run(() =>
                      props.call("apps/domains/remove", { slug: props.slug, hostname: domain.hostname }),
                    ).then(() => setState("confirm", ""))
                  }
                >
                  {language.t("domains.remove")}
                </Button>
              </Show>
            </div>
            <Show when={domain.status === "pending"}>
              <p class="text-[12px] leading-4 text-v2-text-text-muted">{language.t("domains.records")}</p>
              <For each={domain.records}>{(record) => <Record {...record} />}</For>
              <For each={domain.problems}>
                {(problem) => <p class="text-[12px] leading-4 text-v2-text-text-muted">{problem}</p>}
              </For>
              <Button size="small" variant="neutral" disabled={state.busy} onClick={() => void ask(domain)}>
                {language.t("domains.ask")}
              </Button>
              <Button
                size="small"
                variant="ghost-muted"
                disabled={state.busy || domains.loading}
                onClick={() => void refetch()}
              >
                {language.t("domains.check")}
              </Button>
            </Show>
          </div>
        )}
      </For>
      <form
        class="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          void add()
        }}
      >
        <TextField
          label={language.t("domains.name")}
          placeholder="app.example.com"
          value={state.hostname}
          onChange={(value) => setState("hostname", value.trim().toLowerCase())}
          disabled={state.busy}
          autocomplete="off"
          spellcheck={false}
        />
        <Show when={state.error}>
          <p class="text-[12px] text-v2-state-fg-danger" role="alert">
            {state.error}
          </p>
        </Show>
        <Button type="submit" variant="neutral" size="large" disabled={state.busy || !state.hostname}>
          {state.busy ? language.t("domains.busy") : language.t("domains.add")}
        </Button>
      </form>
    </div>
  )
}

/** One DNS record to add, with its name and value ready to copy. */
function Record(props: { type: string; name: string; value: string }) {
  const language = useLanguage()
  const platform = usePlatform()
  const [copied, setCopied] = createSignal("")
  const copy = (text: string) =>
    void (platform.writeClipboardText?.(text) ?? navigator.clipboard.writeText(text)).then(() => setCopied(text))
  return (
    <div class="flex flex-col gap-1 rounded-md bg-v2-background-bg-subtle px-2 py-1.5 text-[12px] leading-4">
      <For each={[props.name, props.value]}>
        {(text, index) => (
          <div class="flex items-center gap-2">
            <span class="w-12 shrink-0 text-v2-text-text-muted">{index() === 0 ? props.type : ""}</span>
            <span class="min-w-0 flex-1 break-all font-mono text-v2-text-text-base">{text}</span>
            <Button size="small" variant="ghost-muted" onClick={() => copy(text)}>
              {copied() === text ? language.t("domains.copied") : language.t("domains.copy")}
            </Button>
          </div>
        )}
      </For>
    </div>
  )
}

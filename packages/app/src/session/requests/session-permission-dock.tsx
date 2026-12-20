import { createMemo, Show } from "solid-js"
import type { PermissionRequest } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { DockPrompt } from "@opencode/session-ui/dock-prompt"
import { Icon } from "@opencode/ui/icon"
import { useLanguage } from "@/runtime/i18n/language"
import { permissionAlways, permissionCard, permissionOnce } from "./permission-card"
import { outsideAccount, secretFile } from "./session-request-tree"

export function SessionPermissionDock(props: {
  request: PermissionRequest
  responding: boolean
  onDecide: (response: "once" | "always" | "reject") => void
}) {
  const language = useLanguage()
  const card = createMemo(() => permissionCard(props.request, language.t))

  const warning = () => {
    const account = outsideAccount(props.request)

    if (account) return language.t("permission.outside", { account })

    if (secretFile(props.request)) return language.t("permission.secret")
  }

  return (
    <DockPrompt
      kind="permission"
      header={
        <div data-slot="permission-row" data-variant="header">
          <span data-slot="permission-icon" data-warning={warning() ? "" : undefined}>
            <Icon name={warning() ? "warning" : card().icon} size="small" />
          </span>
          <div data-slot="permission-kind">{card().kind}</div>
        </div>
      }
      footer={
        <>
          <div />
          <div data-slot="permission-footer-actions">
            <Button variant="ghost" size="normal" onClick={() => props.onDecide("reject")} disabled={props.responding}>
              {language.t("ui.permission.deny")}
            </Button>
            {/* Covers later steps like this one in the same chat; some always need their own yes. */}
            <Show when={permissionAlways(props.request, language.t)}>
              {(label) => (
                <Button
                  variant="neutral"
                  size="normal"
                  onClick={() => props.onDecide("always")}
                  disabled={props.responding}
                >
                  {label()}
                </Button>
              )}
            </Show>
            <Button variant="submit" size="normal" onClick={() => props.onDecide("once")} disabled={props.responding}>
              {permissionOnce(props.request, language.t)}
            </Button>
          </div>
        </>
      }
    >
      <div data-slot="permission-header-title" dir="auto">
        {card().title}
      </div>
      <Show when={card().detail}>
        {(detail) => (
          <div data-slot="permission-hint" dir="auto">
            {detail()}
          </div>
        )}
      </Show>
      <Show when={warning()}>{(text) => <div data-slot="permission-hint">{text()}</div>}</Show>
      <Show when={card().code}>
        {(code) => (
          <div data-slot="permission-patterns">
            <code class="text-text-base break-all whitespace-pre-wrap">{code()}</code>
          </div>
        )}
      </Show>
    </DockPrompt>
  )
}

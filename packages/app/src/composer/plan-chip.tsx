import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { Tooltip } from "@opencode/ui/tooltip"
import { Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useLocal } from "@/providers/models/selection"
import { showToast } from "@/shell/notifications/toast"

/** Plan mode, Claude's way: `/plan` turns it on, and the engine then gives the agent only tools that read. */
export function usePlanMode() {
  const local = useLocal()
  const language = useLanguage()
  const on = () => local.agent.current()?.name === "plan"
  const set = (plan: boolean) => {
    local.agent.set(plan ? "plan" : "build")
    showToast(
      plan
        ? { title: language.t("plan.on.title"), description: language.t("plan.on.description") }
        : { title: language.t("plan.off.title"), description: language.t("plan.off.description") },
    )
  }
  return { on, set, toggle: () => set(!on()) }
}

/**
 * Shown beside Ask/Full access while plan mode is on, like Claude's "plan mode on" indicator. When
 * the plan looks right, the chip is how you approve it: it switches back to building.
 */
export function PlanChip() {
  const plan = usePlanMode()
  const language = useLanguage()
  return (
    <Show when={plan.on()}>
      <Tooltip value={language.t("plan.chip.tooltip")} placement="top" openDelay={300}>
        <Button
          type="button"
          size="small"
          variant="ghost-muted"
          data-action="composer-plan"
          aria-pressed="true"
          class="gap-1 px-1.5"
          onClick={() => plan.set(false)}
        >
          <Icon name="outline-eye" size="small" />
          <span class="max-md:sr-only">{language.t("plan.chip")}</span>
        </Button>
      </Tooltip>
    </Show>
  )
}

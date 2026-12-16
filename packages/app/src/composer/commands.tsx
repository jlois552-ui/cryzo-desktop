import { useCommand, type CommandOption } from "@/shell/commands/command"
import { useLanguage } from "@/runtime/i18n/language"
import { DialogSelectModel } from "@/providers/models/select-dialog"
import { DialogSelectModelNext } from "@/providers/models/select-dialog-next"
import { useSettings } from "@/settings/model"
import { useLocal, type ModelSelection } from "@/providers/models/selection"
import { useDialog } from "@opencode/ui/context/dialog"
import { useSessionLayout } from "@/session/session-layout"
import { createSessionOwnership } from "@/session/session-ownership"
import { useWorkspaceLocation } from "@/workspaces/location"
import { useData } from "@/runtime/server/current"
import { usePlanMode } from "./plan-chip"
import { useComposerState } from "./persistence"
import { createComposerEditorActions } from "./editor/actions"
import { promptLength } from "./prompt-parts"

const withCategory = (category: string) => {
  return (option: Omit<CommandOption, "category">): CommandOption => ({
    ...option,
    category,
  })
}

export const useComposerCommands = (input: { model?: ModelSelection } = {}) => {
  const command = useCommand()
  const dialog = useDialog()
  const language = useLanguage()
  const local = useLocal()
  const settings = useSettings()
  const workspace = useWorkspaceLocation()
  const { sessionKey, params } = useSessionLayout()
  const data = useData()
  const sessionOwnership = createSessionOwnership(sessionKey)
  const plan = usePlanMode()
  const composer = useComposerState()
  const model = input.model ?? local.model
  const modelCommand = withCategory(language.t("command.category.model"))
  const agentCommand = withCategory(language.t("command.category.agent"))
  const providerCommand = withCategory(language.t("command.category.provider"))
  const viewCommand = withCategory(language.t("command.category.view"))

  // Mirrors the TUI's `/connect`, which the Console's setup steps tell people to run.
  const connectProvider = async () => {
    const { DialogConnectProvider } = await import("@/providers/connect/dialog")
    // Like the TUI, the model chosen after connecting applies to this composer.
    void dialog.show(() => <DialogConnectProvider directory={workspace().directory} selection={model} />)
  }

  const chooseModel = () => {
    const Picker = settings.general.newModelPicker() ? DialogSelectModelNext : DialogSelectModel
    sessionOwnership.capture().run(() => {
      void dialog.show(() => <Picker model={model} />)
    })
  }

  const viewUsage = async () => {
    const { DialogUsage } = await import("@/usage/dialog")
    const current = model.current()
    // Console refuses with 402 only when the workspace can't pay, which the dialog explains.
    const last = params.id
      ? data.session.message.list(params.id)?.findLast((message) => message.type === "assistant")
      : undefined
    void dialog.show(() => (
      <DialogUsage
        location={workspace().ref}
        model={current && { providerID: current.provider.id, modelID: current.id, name: current.name }}
        credits={last?.type === "assistant" && last.error?.status === 402}
        onSwitchModel={chooseModel}
      />
    ))
  }

  // Start a sentence in an empty draft, or keep the existing idea and mark it with @App.
  const buildApp = () => {
    const draft = createComposerEditorActions(composer.capture().store)
    if (!promptLength(draft.state.prompt)) return draft.setText(language.t("command.app.prefill"))
    draft.addMention({ type: "app", content: "@App", start: 0, end: 4 }, { start: 0, end: 0 })
  }

  command.register("composer", () => [
    agentCommand({
      id: "agent.plan",
      title: language.t("command.plan"),
      description: language.t("command.plan.description"),
      slash: "plan",
      onSelect: plan.toggle,
    }),
    agentCommand({
      id: "app.build",
      title: language.t("command.app.build"),
      description: language.t("command.app.build.description"),
      slash: "app",
      onSelect: buildApp,
    }),
    modelCommand({
      id: "model.choose",
      title: language.t("command.model.choose"),
      description: language.t("command.model.choose.description"),
      keybind: "mod+'",
      slash: "model",
      onSelect: chooseModel,
    }),
    modelCommand({
      id: "model.variant.cycle",
      title: language.t("command.model.variant.cycle"),
      description: language.t("command.model.variant.cycle.description"),
      keybind: "shift+mod+d",
      onSelect: () => model.variant.cycle(),
    }),
    viewCommand({
      id: "usage.view",
      title: language.t("command.usage.view"),
      description: language.t("command.usage.view.description"),
      slash: "usage",
      onSelect: () => void viewUsage(),
    }),
    providerCommand({
      id: "provider.connect",
      title: language.t("command.provider.connect"),
      description: language.t("command.provider.connect.description"),
      slash: "connect",
      onSelect: connectProvider,
    }),
    agentCommand({
      id: "agent.cycle",
      title: language.t("command.agent.cycle"),
      description: language.t("command.agent.cycle.description"),
      keybind: "mod+.",
      slash: "agent",
      disabled: !local.agent.visible(),
      onSelect: () => local.agent.move(1),
    }),
    agentCommand({
      id: "agent.cycle.reverse",
      title: language.t("command.agent.cycle.reverse"),
      description: language.t("command.agent.cycle.reverse.description"),
      keybind: "shift+mod+.",
      disabled: !local.agent.visible(),
      onSelect: () => local.agent.move(-1),
    }),
    // Claude Code's names for commands Cryzo already has. They show only in the / list, right after
    // the command they stand for, so the palette lists each command once.
    ...[
      { slash: "clear", after: "new", target: "session.new", title: language.t("command.session.new") },
      { slash: "rewind", after: "undo", target: "session.undo", title: language.t("command.session.undo") },
      { slash: "config", after: "usage", target: "settings.open", title: language.t("command.settings.open") },
      { slash: "permissions", after: "mcp", target: "permissions.autoaccept", title: language.t("command.permissions.autoaccept.enable") },
    ].map((alias) => ({
      id: `alias.${alias.slash}`,
      title: alias.title,
      description: alias.title,
      slash: alias.slash,
      slashAfter: alias.after,
      hidden: true,
      onSelect: (source?: "palette" | "keybind" | "slash") => void command.trigger(alias.target, source),
    })),
  ])
}

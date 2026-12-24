import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { useDialog } from "@opencode/ui/context/dialog"
import { onMount } from "solid-js"
import { InviteCard, UpgradeButton } from "./entry-points"
import { DialogPlans, type PlansReason } from "./plans-dialog"

// Billing itself comes from `/api/cryzo/billing`, which the component tests answer.
function BillingStory(props: { reason: string }) {
  const dialog = useDialog()
  onMount(() => {
    if (props.reason) void dialog.show(() => <DialogPlans reason={props.reason as PlansReason} />)
  })

  return (
    <div class="flex w-[260px] flex-col gap-4">
      <UpgradeButton />
      <InviteCard />
    </div>
  )
}

export default { title: "App/Billing", id: "app-billing", args: { reason: "" } }

export const EntryPoints = {
  render: (args: { reason: string }) => (
    <QueryClientProvider client={new QueryClient()}>
      <BillingStory reason={args.reason} />
    </QueryClientProvider>
  ),
}

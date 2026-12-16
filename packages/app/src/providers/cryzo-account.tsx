import { useDialog } from "@opencode/ui/context/dialog"
import { createSignal } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"
import { showToast } from "@/shell/notifications/toast"

export function useCryzoAccountActions(refresh: () => void, signedOut: () => void) {
  const sdk = useServerSDK()
  const language = useLanguage()
  const dialog = useDialog()
  const [busy, setBusy] = createSignal(false)

  const signIn = async () => {
    const { DialogConnectProvider, useProviderConnectController } = await import("@/providers/connect/dialog")
    const controller = useProviderConnectController()
    controller.select("cryzo")
    void dialog.show(() => <DialogConnectProvider controller={controller} standalone onConnected={refresh} />)
  }

  const signOut = async () => {
    if (busy()) return
    setBusy(true)
    await sdk.api.credential
      .remove({ credentialID: "cred_cryzo" })
      .then(signedOut)
      .catch((error: unknown) =>
        showToast({
          title: language.t("sidebar.account.signOut.error"),
          description: formatServerError(error, language.t),
        }),
      )
    setBusy(false)
  }

  return { busy, signIn, signOut }
}

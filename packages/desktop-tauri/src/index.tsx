import { invoke } from "@tauri-apps/api/core"
import { initializeNativeDesktop } from "./native"

let reported = false
const reportFault = () => {
  if (reported) return
  reported = true
  void invoke("report_renderer_fault").catch(() => undefined)
}
window.addEventListener("error", reportFault)
window.addEventListener("unhandledrejection", reportFault)
window.addEventListener("cryzo:renderer-fault", (event) => {
  event.preventDefault()
  reportFault()
})

await initializeNativeDesktop()
// Mount the real upstream desktop renderer and its existing components/styles.
await import("../../desktop/src/renderer/index")
window.postMessage("desktop-rpc-port", "*", [window.cryzoPort])

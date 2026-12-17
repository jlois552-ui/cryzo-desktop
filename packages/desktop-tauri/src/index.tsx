import { invoke } from "@tauri-apps/api/core"
import { initializeNativeDesktop } from "./native"

let reported = false
const reportFault = () => {
  if (reported) return
  reported = true
  void invoke("report_renderer_fault").catch(() => undefined)
}

function showStartupFallback() {
  const root = document.getElementById("root") ?? document.body
  if (!root || root.childElementCount > 0) return
  const card = document.createElement("div")
  card.style.cssText =
    "display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;height:100vh;padding:24px;font:14px/1.5 system-ui,-apple-system,sans-serif;color:#e5e5e5;background:#141414;text-align:center;"
  const title = document.createElement("div")
  title.textContent = "Cryzo ran into a display error."
  title.style.fontWeight = "600"
  const button = document.createElement("button")
  button.type = "button"
  button.textContent = "Reload Cryzo"
  button.style.cssText =
    "padding:8px 16px;border-radius:8px;border:1px solid #3a3a3a;background:#262626;color:#fff;cursor:pointer;font:inherit;"
  button.addEventListener("click", () => location.reload())
  card.append(title, button)
  root.append(card)
}

window.addEventListener("error", reportFault)
window.addEventListener("unhandledrejection", reportFault)
window.addEventListener("cryzo:renderer-fault", (event) => {
  event.preventDefault()
  reportFault()
})

try {
  await initializeNativeDesktop()
  // Mount the real upstream desktop renderer and its existing components/styles.
  await import("../../desktop/src/renderer/index")
  window.postMessage("desktop-rpc-port", "*", [window.cryzoPort])
} catch (error) {
  reportFault()
  showStartupFallback()
  throw error
}

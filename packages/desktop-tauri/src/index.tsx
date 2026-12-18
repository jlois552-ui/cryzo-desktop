import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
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

function showUpdateBanner(version: string) {
  if (document.getElementById("cryzo-update-banner")) return
  const bar = document.createElement("div")
  bar.id = "cryzo-update-banner"
  bar.style.cssText =
    "position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,0.14);background:#1b1b1d;color:#f4f4f5;box-shadow:0 10px 30px rgba(0,0,0,0.45);font:13px/1.4 system-ui,-apple-system,sans-serif;"
  const label = document.createElement("span")
  label.textContent = `Cryzo ${version} is ready`
  const restart = document.createElement("button")
  restart.type = "button"
  restart.textContent = "Restart to update"
  restart.style.cssText =
    "padding:5px 10px;border-radius:7px;border:none;background:#f4f4f5;color:#111113;font:600 12px/1.3 inherit;cursor:pointer;"
  restart.addEventListener("click", () => {
    restart.disabled = true
    restart.textContent = "Restarting..."
    void invoke("restart_for_update").catch(() => {
      restart.disabled = false
      restart.textContent = "Restart to update"
    })
  })
  const dismiss = document.createElement("button")
  dismiss.type = "button"
  dismiss.textContent = "×"
  dismiss.setAttribute("aria-label", "Dismiss update notice")
  dismiss.style.cssText =
    "padding:2px 6px;border:none;background:transparent;color:#a1a1aa;font:16px/1 inherit;cursor:pointer;"
  dismiss.addEventListener("click", () => bar.remove())
  bar.append(label, restart, dismiss)
  document.body.append(bar)
}

void listen<{ version?: string }>("cryzo:update-ready", (event) => {
  const version = event.payload?.version
  if (typeof version === "string" && version.length > 0) showUpdateBanner(version)
}).catch(() => undefined)

const RESIZE_LOOP_WARNINGS = new Set([
  "ResizeObserver loop completed with undelivered notifications.",
  "ResizeObserver loop limit exceeded",
])

window.addEventListener("error", (event) => {
  if (RESIZE_LOOP_WARNINGS.has(event.message)) {
    event.preventDefault()
    return
  }
  reportFault()
})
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

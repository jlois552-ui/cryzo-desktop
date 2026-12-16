import type { Platform } from "@/runtime/platform/platform"
import { cloudRequest } from "@/shell/cloud/api"

/**
 * Sends one product-analytics event through the engine, which drops it when the user turned
 * analytics off or nobody is signed in. Properties are short plain values: never message text,
 * code, file names or URLs. A failure only loses the event.
 */
export function track(
  server: { url: string; password?: string },
  platform: Platform,
  name: string,
  properties: Record<string, string | number | boolean | null> = {},
) {
  void cloudRequest({
    url: server.url,
    password: server.password,
    platform,
    directory: "",
    path: "events",
    body: { events: [{ name, properties }] },
    fallback: "",
  }).catch(() => undefined)
}

/** Whether analytics is on, and, given `enabled`, turns it on or off first. */
export async function analyticsEnabled(server: { url: string; password?: string }, platform: Platform, enabled?: boolean) {
  const data = await cloudRequest({
    url: server.url,
    password: server.password,
    platform,
    directory: "",
    path: "analytics",
    body: enabled === undefined ? {} : { enabled },
    fallback: "",
  })
  return data.enabled !== false
}

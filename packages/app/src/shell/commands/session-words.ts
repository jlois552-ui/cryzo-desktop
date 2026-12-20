import type { SessionInfo } from "@opencode/client/promise"
import type { Platform } from "@/runtime/platform/platform"
import type { ServerSDK } from "@/runtime/server/client"
import { authTokenFromCredentials } from "@/runtime/server/api"

/**
 * Sessions whose title or messages have the search words, with the words around each match. The
 * Cryzo engine looks through messages; a server that doesn't answers by title.
 */
export async function searchSessionWords(input: {
  sdk: Pick<ServerSDK, "url" | "http" | "api">
  platform: Platform
  search: string
  signal: AbortSignal
}): Promise<{ data: SessionInfo[]; matches?: Record<string, string> }> {
  const byTitle = () =>
    input.sdk.api.session.list(
      { parentID: null, search: input.search, archived: false, limit: 50 },
      { signal: input.signal },
    )

  if (!input.search) return byTitle()

  const query = new URLSearchParams({ messages: "true", search: input.search, limit: "50" })
  const password = input.sdk.http.password
  const response = await (input.platform.fetch ?? fetch)(`${input.sdk.url}/api/session?${query}`, {
    headers: password ? { Authorization: `Basic ${authTokenFromCredentials({ password })}` } : {},
    signal: input.signal,
  })

  if (!response.ok) return byTitle()

  return response.json()
}

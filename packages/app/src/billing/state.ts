import { useQuery } from "@tanstack/solid-query"
import { onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { useServerSDK } from "@/runtime/server/client"
import { showToast } from "@/shell/notifications/toast"

export type Billing = {
  plan: string
  credits: number
  periodEnd?: number
  subscribed: boolean
  referralCode: string
  referredBy?: string
  payments: boolean
  plans: { id: string; name: string; monthly: number; credits: number }[]
  // Older gateways leave these out.
  referralLink?: string
  referrals?: number
  referralsSubscribed?: number
  freeMessages?: { monthly: number; daily: number; usedThisMonth: number; usedToday: number }
  messagesLeft?: Record<string, number>
}

export type CryzoBilling = ReturnType<typeof useCryzoBilling>

/**
 * The Cryzo plan, credits and invites, shared by everything that shows them. Paying happens on
 * Stripe's own pages in the browser; the numbers refresh when the window comes back into focus.
 */
export function useCryzoBilling() {
  const sdk = useServerSDK()
  const platform = usePlatform()
  const language = useLanguage()
  const [state, setState] = createStore({ busy: false })

  const request = async (path: string, body?: unknown) => {
    const password = sdk.http.password

    const response = await (platform.fetch ?? fetch)(`${sdk.url}/api/cryzo/billing${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(password ? { Authorization: `Basic ${authTokenFromCredentials({ password })}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

    const data = (await response.json().catch(() => undefined)) as
      | { signedIn?: boolean; data?: Record<string, unknown>; message?: string }
      | undefined

    if (!response.ok) throw new Error(data?.message ?? language.t("billing.error"))

    return data
  }

  const query = useQuery(() => ({
    queryKey: [sdk.scope, sdk.url, "cryzo-billing"],
    queryFn: () => request("").then((result) => (result?.signedIn ? (result.data as Billing) : null)),
    refetchOnMount: true,
    staleTime: 15_000,
    retry: false,
  }))

  // Several places show billing at once; they share one request.
  const refresh = () => query.refetch({ cancelRefetch: false })
  const focus = () => void refresh()
  onMount(() => addEventListener("focus", focus))
  onCleanup(() => removeEventListener("focus", focus))
  onCleanup(sdk.event.on("credential.updated", focus))

  const run = async <T>(work: () => Promise<T>) => {
    setState("busy", true)

    const result = await work().catch((error: unknown) => {
      showToast({
        title: language.t("billing.error"),
        description: error instanceof Error ? error.message : String(error),
      })

      return undefined
    })

    setState("busy", false)

    return result
  }

  return {
    /** Undefined while loading or after an error, null when signed out. */
    current: () => (query.isSuccess ? query.data : undefined),
    failed: () => query.isError,
    busy: () => state.busy,
    refresh,
    /** Opens Stripe Checkout or the Customer Portal; the gateway returns their address. */
    pay: (path: "/checkout" | "/portal", body: unknown) =>
      run(async () => {
        const url = (await request(path, body))?.data?.url

        if (typeof url !== "string") throw new Error(language.t("billing.checkoutUnavailable"))
        platform.openExternal(url)
        showToast({ title: language.t("billing.opened"), description: language.t("billing.opened.body") })

        return true
      }),
    join: (code: string) =>
      run(async () => {
        await request("/referral", { code })
        showToast({ variant: "success", icon: "circle-check", title: language.t("billing.referral.applied") })
        await refresh()

        return true
      }),
  }
}

/** Like `useCryzoBilling`, returning undefined when mounted outside a QueryClientProvider (e.g. isolated stories). */
export function useOptionalCryzoBilling(): CryzoBilling | undefined {
  try {
    return useCryzoBilling()
  } catch {
    return undefined
  }
}

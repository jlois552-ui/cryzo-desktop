// Domains bought through Cryzo: the checks and prices the desktop shows before a purchase.

export type Checked = {
  domain: string
  registrable: boolean
  reason?: string
  currency: string
  registration?: string
  renewal?: string
}

// What Cloudflare's reasons mean to someone buying a domain.
const REASONS: Record<string, string> = {
  domain_unavailable: "taken",
  domain_premium: "premium domains can't be bought here yet",
  extension_not_supported_via_api: "this ending can't be bought here yet",
  extension_not_supported: "this ending can't be bought here",
  extension_disallows_registration: "this ending doesn't allow new names",
}

/** Why `domain` can't be bought, or undefined when it's a name that could be. */
export function domainProblem(domain: string) {
  if (domain.length > 253 || !/^(?!-)[a-z0-9-]{1,63}(?<!-)\.[a-z]{2,24}$/.test(domain))
    return "Enter a domain like mycoolapp.com, without www, https:// or a path."
  return undefined
}

/**
 * Each checked domain as the desktop lists it: available, with the yearly price including Cryzo's
 * margin. Prices are whole cents as text, so the price the user confirms compares exactly.
 */
export function priced(checked: Checked[], margin: number) {
  const add = (cost: string | undefined) => {
    const value = Number(cost)
    return cost !== undefined && Number.isFinite(value) ? (Math.round((value + margin) * 100) / 100).toFixed(2) : undefined
  }
  return checked.map((item) => {
    const price = add(item.registration)
    return {
      domain: item.domain,
      available: item.registrable && price !== undefined && item.currency === "USD",
      price: price ?? null,
      renewal: add(item.renewal) ?? null,
      currency: item.currency,
      reason: item.registrable ? null : (REASONS[item.reason ?? ""] ?? item.reason ?? "unavailable"),
    }
  })
}

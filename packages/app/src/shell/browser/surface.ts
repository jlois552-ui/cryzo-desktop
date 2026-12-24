/** How long a native call may take before the ones after it go on; a first page on a slow computer needs seconds. */
const limit = 15_000

/** The desktop host draws one browser surface. Serialize operations across panel mounts. */
export function createBrowserSurface(report: (error: unknown) => void) {
  let owner: (() => Promise<void>) | undefined
  let pending = Promise.resolve()

  function enqueue<T>(work: () => T | Promise<T>) {
    const result = pending.then(() => answered(work)).catch((error: unknown) => {
      report(error)
      return undefined
    })
    pending = result.then(() => undefined)
    return result
  }

  return {
    claim(cleanup: () => Promise<void>) {
      if (owner) void enqueue(owner)
      owner = cleanup
      const current = () => owner === cleanup
      return {
        current,
        run<T>(work: () => T | Promise<T>) {
          return enqueue(() => (current() ? work() : undefined))
        },
        discard(cleanup: () => Promise<void>) {
          if (current()) void enqueue(cleanup)
        },
        release() {
          if (!current()) return
          owner = undefined
          void enqueue(cleanup)
        },
      }
    },
  }
}

/** A call the host never answers must not freeze every tab, address and reload that comes after it. */
async function answered<T>(work: () => T | Promise<T>) {
  const late = Promise.withResolvers<never>()
  const timer = setTimeout(() => late.reject(new Error("The browser pane didn't answer")), limit)
  return Promise.race([work(), late.promise]).finally(() => clearTimeout(timer))
}

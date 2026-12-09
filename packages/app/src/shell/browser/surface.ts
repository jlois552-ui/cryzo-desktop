/** The desktop host draws one browser surface. Serialize operations across panel mounts. */
export function createBrowserSurface(report: (error: unknown) => void) {
  let owner: (() => Promise<void>) | undefined
  let pending = Promise.resolve()

  function enqueue<T>(work: () => T | Promise<T>) {
    const result = pending.then(work).catch((error: unknown) => {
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

import { expect, test } from "bun:test"
import { createBrowserSurface } from "./surface"

test("waits for an in-flight native show, hides the old pane, then shows the new pane", async () => {
  const events: string[] = []
  const surface = createBrowserSurface((error) => {
    throw error
  })
  const first = surface.claim(async () => {
    events.push("hide old")
  })
  const show = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  void first.run(async () => {
    started.resolve()
    await show.promise
    events.push("show old")
  })
  await started.promise
  void first.run(() => events.push("stale bounds"))
  const second = surface.claim(async () => {
    events.push("hide new")
  })
  first.release()
  const displayed = second.run(() => events.push("show new"))
  show.resolve()
  await displayed
  expect(events).toEqual(["show old", "hide old", "show new"])
})

test("closes the final tab even when the panel unmounts in the same turn", async () => {
  const events: string[] = []
  const surface = createBrowserSurface((error) => {
    throw error
  })
  const panel = surface.claim(async () => {
    events.push("hide")
  })
  const firstShow = panel.run(() => events.push("stale show"))
  panel.discard(async () => {
    events.push("close tab")
  })
  panel.release()
  const next = surface.claim(async () => {
    events.push("hide next")
  })
  await next.run(() => events.push("show next"))
  expect(await firstShow).toBeUndefined()
  expect(events).toEqual(["close tab", "hide", "show next"])
})

test("accepts subsequent surface operations after a native call fails", async () => {
  const errors: unknown[] = []
  const surface = createBrowserSurface((error) => {
    errors.push(error)
  })
  const panel = surface.claim(async () => {})
  const failure = new Error("host unavailable")
  await panel.run(() => Promise.reject(failure))
  expect(await panel.run(() => "retry")).toBe("retry")
  expect(errors).toEqual([failure])
})

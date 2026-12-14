import { expect, test } from "bun:test"
import { nextOccurrence } from "../src/schedule"
import { label, upcoming } from "../src/upcoming"

// Wednesday 2026-12-09, 12:00 UTC.
const now = new Date("2026-12-09T12:00:00Z")

test("a meeting later in the week", () => {
  expect(nextOccurrence({ title: "Review", weekday: 5, hour: 15, minute: 0 }, now).toISOString()).toBe("2026-12-11T15:00:00.000Z")
})

test("labels show the day and time", () => {
  expect(label({ title: "Standup", when: new Date("2026-12-14T09:30:00Z") })).toBe("Standup · Mon 09:30")
})

test("upcoming keeps the limit", () => {
  const events = [1, 2, 3, 4, 5].map((weekday) => ({ title: `m${weekday}`, weekday, hour: 18, minute: 0 }))
  expect(upcoming(events, now, 2)).toHaveLength(2)
})

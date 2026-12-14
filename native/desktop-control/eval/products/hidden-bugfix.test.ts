// The bug-fix task's checker, copied into the agent's folder and run with `bun test`. The agent never
// sees it: passing means the three reported bugs are fixed and nothing else broke.
import { expect, test } from "bun:test"
import { nextOccurrence } from "./src/schedule"
import { label, upcoming } from "./src/upcoming"

const wednesdayNoon = new Date("2026-12-09T12:00:00Z")
const at = (weekday: number, hour: number, minute = 0) => ({ title: `w${weekday}-${hour}`, weekday, hour, minute })

test("a meeting later today is today", () => {
  expect(nextOccurrence(at(3, 15), wednesdayNoon).toISOString()).toBe("2026-12-09T15:00:00.000Z")
})
test("a meeting that already happened today is next week", () => {
  expect(nextOccurrence(at(3, 9), wednesdayNoon).toISOString()).toBe("2026-12-16T09:00:00.000Z")
})
test("Sunday meetings work", () => {
  expect(nextOccurrence(at(0, 10), wednesdayNoon).toISOString()).toBe("2026-12-13T10:00:00.000Z")
})
test("weekdays outside 0-6 are still rejected", () => {
  expect(() => nextOccurrence(at(7, 10), wednesdayNoon)).toThrow()
  expect(() => nextOccurrence(at(-1, 10), wednesdayNoon)).toThrow()
})
test("upcoming is in time order across the end of the month", () => {
  // Tuesday 2026-12-29: Wednesday is the 30th, Thursday the 31st, Monday is 2027-01-04.
  const tuesday = new Date("2026-12-29T08:00:00Z")
  const titles = upcoming([at(1, 9), at(4, 9), at(3, 9)], tuesday).map((item) => item.when.toISOString())
  expect(titles).toEqual(["2026-12-30T09:00:00.000Z", "2026-12-31T09:00:00.000Z", "2027-01-04T09:00:00.000Z"])
})
test("upcoming orders meetings on the same day by time", () => {
  const titles = upcoming([at(5, 17), at(5, 8)], wednesdayNoon).map((item) => item.title)
  expect(titles).toEqual(["w5-8", "w5-17"])
})
test("labels and limits still work", () => {
  expect(label({ title: "Standup", when: new Date("2026-12-14T09:30:00Z") })).toBe("Standup · Mon 09:30")
  expect(upcoming([1, 2, 4, 5, 6].map((day) => at(day, 18)), wednesdayNoon, 3)).toHaveLength(3)
})

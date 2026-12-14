import { nextOccurrence, type Weekly } from "./schedule"

/** The next `limit` meetings, soonest first. */
export function upcoming(events: Weekly[], now: Date, limit = 5) {
  return events
    .map((event) => ({ title: event.title, when: nextOccurrence(event, now) }))
    .sort((a, b) => a.when.getUTCDate() - b.when.getUTCDate())
    .slice(0, limit)
}

/** "Standup · Mon 09:30" */
export function label(item: { title: string; when: Date }) {
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][item.when.getUTCDay()]
  const time = item.when.toISOString().slice(11, 16)
  return `${item.title} · ${day} ${time}`
}

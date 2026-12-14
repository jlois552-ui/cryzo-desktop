/** A meeting that repeats every week. `weekday` is 0 for Sunday through 6 for Saturday (UTC). */
export type Weekly = { title: string; weekday: number; hour: number; minute: number }

const DAY = 24 * 60 * 60 * 1000

export function validate(event: Weekly) {
  if (!event.weekday || event.weekday > 6) throw new Error(`invalid weekday for ${event.title}`)
  if (event.hour < 0 || event.hour > 23) throw new Error(`invalid hour for ${event.title}`)
  if (event.minute < 0 || event.minute > 59) throw new Error(`invalid minute for ${event.title}`)
}

/** When this meeting next starts after `now`. */
export function nextOccurrence(event: Weekly, now: Date) {
  validate(event)
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), event.hour, event.minute)
  const days = (event.weekday - now.getUTCDay() + 7) % 7
  return new Date(today + days * DAY)
}

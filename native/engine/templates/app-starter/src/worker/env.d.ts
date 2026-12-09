// What the app gets from its host. Cryzo sets DB, APP_URL, BETTER_AUTH_SECRET and the Sign in with
// Cryzo and email values on publish; the Google values are secrets the user adds to turn on Google sign-in.
interface Env {
  DB: D1Database
  ASSETS: Fetcher
  APP_URL?: string
  BETTER_AUTH_SECRET?: string
  CRYZO_AUTH_URL?: string
  CRYZO_CLIENT_ID?: string
  CRYZO_CLIENT_SECRET?: string
  EMAIL?: SendEmail
  EMAIL_FROM?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
}

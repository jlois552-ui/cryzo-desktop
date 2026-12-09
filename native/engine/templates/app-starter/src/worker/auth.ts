import { betterAuth } from "better-auth"
import { genericOAuth } from "better-auth/plugins"
import { database } from "./db"

// A fixed secret only for `npm run dev`; the published app always has its own real one.
const DEVELOPMENT_SECRET = "development-only-4f9c2b7e1a6d8e3f5c0b9a7d2e4f6c8b"

export function auth(env: Env, request: Request) {
  const google = env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
  const provider = cryzo(env)
  return betterAuth({
    database: { db: database(env), type: "sqlite" },
    secret: env.BETTER_AUTH_SECRET ?? (import.meta.env.DEV ? DEVELOPMENT_SECRET : undefined),
    // Cloudflare only sends this app's own addresses here (its cryzo.dev address and any custom
    // domain), so links in emails and sign-in redirects use the address the visitor is on.
    baseURL: new URL(request.url).origin,
    emailAndPassword: {
      enabled: true,
      // Without email (in `npm run dev`) nobody could confirm their address, so it is only required live.
      requireEmailVerification: Boolean(env.EMAIL),
      sendResetPassword: ({ user, url }) =>
        mail(env, user.email, "Reset your password", "Someone asked to reset the password for your account. If it was you, open this link within an hour:", url),
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: true,
      autoSignInAfterVerification: true,
      sendVerificationEmail: ({ user, url }) =>
        mail(env, user.email, "Confirm your email address", "Open this link to confirm your email address and sign in:", url),
    },
    socialProviders: google ? { google: { clientId: env.GOOGLE_CLIENT_ID!, clientSecret: env.GOOGLE_CLIENT_SECRET! } } : {},
    plugins: provider ? [genericOAuth({ config: [provider] })] : [],
    telemetry: { enabled: false },
  })
}

/**
 * Which provider the sign-in screen's Google button uses, if any. Published apps get Google with no
 * setup through Cryzo (Cryzo accounts are Google accounts, so Google's screen names Cryzo); the
 * app's own Google keys take over once added, and Google then shows the app's name. Accounts link
 * by their verified email, so switching keeps every user's data.
 */
export const signInOptions = (env: Env) => ({
  google: env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET ? "google" : cryzo(env) ? "cryzo" : null,
})

/** Sign in with Cryzo, set up by Cryzo on publish. `via: "google"` sends visitors straight to Google. */
function cryzo(env: Env) {
  if (!env.CRYZO_AUTH_URL || !env.CRYZO_CLIENT_ID || !env.CRYZO_CLIENT_SECRET) return undefined
  return {
    providerId: "cryzo",
    clientId: env.CRYZO_CLIENT_ID,
    clientSecret: env.CRYZO_CLIENT_SECRET,
    authorizationUrl: `${env.CRYZO_AUTH_URL}/apps/authorize`,
    tokenUrl: `${env.CRYZO_AUTH_URL}/apps/token`,
    userInfoUrl: `${env.CRYZO_AUTH_URL}/apps/userinfo`,
    scopes: ["profile", "email"],
    authorizationUrlParams: { via: "google" },
    tokenEndpointAuth: { method: "client_secret_post" as const },
  }
}

/** Sends a sign-in email from the published app. In `npm run dev` the link is printed to the log instead. */
async function mail(env: Env, to: string, subject: string, text: string, url: string) {
  if (!env.EMAIL || !env.EMAIL_FROM) {
    console.log(`[email to ${to}] ${subject}: ${url}`)
    return
  }
  const site = new URL(url).host
  await env.EMAIL.send({
    from: { email: env.EMAIL_FROM, name: site },
    to,
    subject: `${subject} for ${site}`,
    text: `${text}\n\n${url}\n\nIf you didn't ask for this, ignore this email.`,
    html: `<p>${text}</p><p><a href="${url}">${subject}</a></p><p style="color:#777">If you didn't ask for this, ignore this email.</p>`,
  })
}

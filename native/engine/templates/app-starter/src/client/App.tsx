import { useEffect, useState, type FormEvent } from "react"
import { authClient } from "./auth"

export function App() {
  const session = authClient.useSession()
  return (
    <main className="min-h-screen bg-stone-50 px-4 py-12 text-stone-900 dark:bg-stone-950 dark:text-stone-100">
      <div className="mx-auto flex max-w-md flex-col gap-6">
        <h1 className="text-2xl font-semibold tracking-tight">My app</h1>
        {location.pathname === "/reset-password" ? (
          <ResetPassword />
        ) : session.isPending ? (
          <p className="text-sm text-stone-500">Loading…</p>
        ) : session.data ? (
          <Notes email={session.data.user.email} />
        ) : (
          <SignIn />
        )}
      </div>
    </main>
  )
}

type Options = { google: "google" | "cryzo" | null }

function SignIn() {
  const [mode, setMode] = useState<"in" | "up" | "forgot">("in")
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState(false)
  const [options, setOptions] = useState<Options>({ google: null })

  useEffect(() => {
    void fetch("/api/sign-in-options")
      .then((response) => (response.ok ? response.json() : { google: null }))
      .then(setOptions)
  }, [])

  const switchTo = (next: typeof mode) => {
    setMode(next)
    setError("")
    setNotice("")
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const email = String(form.get("email"))
    const password = String(form.get("password"))
    setBusy(true)
    setError("")
    setNotice("")
    if (mode === "forgot") {
      const result = await authClient.requestPasswordReset({ email, redirectTo: "/reset-password" })
      setBusy(false)
      if (result.error) return setError(result.error.message ?? "That didn't work. Try again.")
      return setNotice("If that address has an account, we've emailed it a link to reset the password.")
    }
    const result =
      mode === "up"
        ? await authClient.signUp.email({ email, password, name: String(form.get("name")) })
        : await authClient.signIn.email({ email, password })
    setBusy(false)
    // A new account confirms its email address first when the app can send email.
    if (mode === "up" && result.data && !result.data.token) return setNotice("Check your email for a link to confirm your address.")
    if (result.error?.code === "EMAIL_NOT_VERIFIED") return setNotice("Confirm your email address first. We've sent you a new link.")
    if (result.error) setError(result.error.message ?? "That didn't work. Try again.")
  }

  const google = () => options.google && void authClient.signIn.social({ provider: options.google, callbackURL: "/" })

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-stone-200 bg-white p-5 dark:border-stone-800 dark:bg-stone-900">
      <h2 className="font-medium">{mode === "up" ? "Create an account" : mode === "forgot" ? "Reset your password" : "Sign in"}</h2>
      {mode !== "forgot" && options.google && (
        <>
          <button type="button" onClick={google} className="flex items-center justify-center gap-2 rounded-lg border border-stone-300 px-4 py-2 text-sm font-medium dark:border-stone-700">
            <GoogleMark />
            Continue with Google
          </button>
          <p className="text-center text-xs text-stone-500">or use your email</p>
        </>
      )}
      <form onSubmit={submit} className="flex flex-col gap-3">
        {mode === "up" && <Field name="name" label="Name" autoComplete="name" />}
        <Field name="email" label="Email" type="email" autoComplete="email" />
        {mode !== "forgot" && (
          <Field name="password" label="Password" type="password" autoComplete={mode === "up" ? "new-password" : "current-password"} minLength={8} />
        )}
        {error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="text-sm text-stone-600 dark:text-stone-300">
            {notice}
          </p>
        )}
        <button disabled={busy} className="rounded-lg bg-stone-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50 dark:bg-stone-100 dark:text-stone-900">
          {busy ? "One moment…" : mode === "up" ? "Create account" : mode === "forgot" ? "Email me a link" : "Sign in"}
        </button>
      </form>
      {mode === "in" && (
        <button type="button" onClick={() => switchTo("forgot")} className="text-sm text-stone-500 hover:underline">
          Forgot your password?
        </button>
      )}
      <button type="button" onClick={() => switchTo(mode === "in" ? "up" : "in")} className="text-sm text-stone-500 hover:underline">
        {mode === "in" ? "New here? Create an account" : "Back to sign in"}
      </button>
    </div>
  )
}

// The page the password reset email links to.
function ResetPassword() {
  const token = new URLSearchParams(location.search).get("token")
  const [error, setError] = useState(token ? "" : "This link has expired. Ask for a new one from the sign-in screen.")
  const [done, setDone] = useState(false)
  const [busy, setBusy] = useState(false)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true)
    const result = await authClient.resetPassword({ newPassword: String(new FormData(event.currentTarget).get("password")), token: token ?? "" })
    setBusy(false)
    if (result.error) return setError(result.error.message ?? "This link has expired. Ask for a new one from the sign-in screen.")
    setDone(true)
  }

  if (done)
    return (
      <div className="flex flex-col gap-3 rounded-xl border border-stone-200 bg-white p-5 dark:border-stone-800 dark:bg-stone-900">
        <p className="text-sm">Your password is changed.</p>
        <a href="/" className="text-sm font-medium hover:underline">
          Sign in
        </a>
      </div>
    )

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded-xl border border-stone-200 bg-white p-5 dark:border-stone-800 dark:bg-stone-900">
      <h2 className="font-medium">Choose a new password</h2>
      <Field name="password" label="New password" type="password" autoComplete="new-password" minLength={8} />
      {error && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      <button disabled={busy || !token} className="rounded-lg bg-stone-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50 dark:bg-stone-100 dark:text-stone-900">
        {busy ? "One moment…" : "Save password"}
      </button>
    </form>
  )
}

function Field(props: { name: string; label: string; type?: string; autoComplete?: string; minLength?: number }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      {props.label}
      <input
        required
        name={props.name}
        type={props.type ?? "text"}
        autoComplete={props.autoComplete}
        minLength={props.minLength}
        className="rounded-lg border border-stone-300 bg-transparent px-3 py-2 dark:border-stone-700"
      />
    </label>
  )
}

type Note = { id: string; text: string; created_at: number }

// Example feature: notes only the signed-in user can see. Replace it with the real app.
function Notes(props: { email: string }) {
  const [notes, setNotes] = useState<Note[]>([])
  const [text, setText] = useState("")

  useEffect(() => {
    void fetch("/api/notes")
      .then((response) => (response.ok ? response.json() : []))
      .then(setNotes)
  }, [])

  const add = async (event: FormEvent) => {
    event.preventDefault()
    const response = await fetch("/api/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    })
    if (!response.ok) return
    const note: Note = await response.json()
    setNotes([note, ...notes])
    setText("")
  }

  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-center justify-between text-sm text-stone-500">
        <span>{props.email}</span>
        <button onClick={() => void authClient.signOut()} className="hover:underline">
          Sign out
        </button>
      </div>
      <form onSubmit={add} className="flex gap-2">
        <input
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="Write a note"
          aria-label="New note"
          className="min-w-0 flex-1 rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm dark:border-stone-700 dark:bg-stone-900"
        />
        <button disabled={!text.trim()} className="rounded-lg bg-stone-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50 dark:bg-stone-100 dark:text-stone-900">
          Add
        </button>
      </form>
      <ul className="flex flex-col gap-2">
        {notes.map((note) => (
          <li key={note.id} className="rounded-lg border border-stone-200 bg-white px-3 py-2 text-sm dark:border-stone-800 dark:bg-stone-900">
            {note.text}
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Google's "G", in its own colors as Google's sign-in guidelines ask. */
function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  )
}

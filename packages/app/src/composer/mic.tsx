import { onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Loader } from "@opencode/ui/loader"
import { Tooltip } from "@opencode/ui/tooltip"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { useServerSDK } from "@/runtime/server/client"
import { showToast } from "@/shell/notifications/toast"
import { cloudRequest } from "@/shell/cloud/api"
import { track } from "@/runtime/analytics"

// Dictation has no length limit of its own, as ChatGPT's no longer does: the recording is sent in
// pieces shorter than the gateway's 60-second cap, and each piece's words land in the composer as
// soon as it is transcribed. Only the daily allowance (an hour) ends a long dictation.
const PIECE_SECONDS = 50
const BARS = 24

/**
 * Dictation, like the mic next to ChatGPT's send button: click to record and the composer shows a
 * live waveform with a timer, cancel and done; the words land in the composer for review and are
 * never sent on their own. Esc cancels. Audio goes to Whisper through the Cryzo gateway and is not
 * kept.
 */
export function ComposerMic(props: { onText: (text: string) => void }) {
  const sdk = useServerSDK()
  const platform = usePlatform()
  const language = useLanguage()
  const dialog = useDialog()
  const [state, setState] = createStore({ recording: false, busy: false, seconds: 0 })
  const session: {
    stream?: MediaStream
    recorder?: MediaRecorder
    timer?: ReturnType<typeof setInterval>
    cancelled: boolean
    audio?: AudioContext
    frame?: number
    // Pieces are transcribed one after another, so their words land in the order they were said.
    queue: Promise<void>
  } = {
    cancelled: false,
    queue: Promise.resolve(),
  }
  let canvas: HTMLCanvasElement | undefined

  const fail = (description: string) => showToast({ title: language.t("mic.error"), description })

  // Dictation runs on the Cryzo gateway, so a signed-out user signs in first instead of talking
  // for a minute and then getting an error.
  const signedIn = async () => {
    const password = sdk.http.password
    const response = await (platform.fetch ?? fetch)(`${sdk.url}/api/cryzo/account`, {
      headers: password ? { Authorization: `Basic ${authTokenFromCredentials({ password })}` } : {},
    }).catch(() => undefined)
    const data = (await response?.json().catch(() => undefined)) as { signedIn?: boolean } | undefined
    return !!data?.signedIn
  }

  const signIn = async () => {
    const { DialogConnectProvider, useProviderConnectController } = await import("@/providers/connect/dialog")
    const controller = useProviderConnectController()
    controller.select("cryzo")
    void dialog.show(() => <DialogConnectProvider controller={controller} standalone />)
  }

  // Bars that follow the voice, drawn in the text color so they suit both themes.
  const waveform = (stream: MediaStream) => {
    const audio = new AudioContext()
    const analyser = audio.createAnalyser()
    analyser.fftSize = 256
    audio.createMediaStreamSource(stream).connect(analyser)
    session.audio = audio
    const levels = new Uint8Array(analyser.frequencyBinCount)
    const draw = () => {
      session.frame = requestAnimationFrame(draw)
      const context = canvas?.getContext("2d")
      if (!canvas || !context) return
      analyser.getByteFrequencyData(levels)
      const ratio = devicePixelRatio || 1
      const width = canvas.clientWidth * ratio
      const height = canvas.clientHeight * ratio
      if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height })
      context.clearRect(0, 0, width, height)
      context.fillStyle = getComputedStyle(canvas).color
      const step = width / BARS
      for (let bar = 0; bar < BARS; bar++) {
        const level = levels[Math.floor((bar / BARS) * levels.length * 0.6)] / 255
        const size = Math.max(2 * ratio, level * height)
        context.fillRect(bar * step + step * 0.2, (height - size) / 2, step * 0.6, size)
      }
    }
    draw()
  }

  // One piece of the dictation. Each piece is its own recorder, so every upload is a complete file
  // Whisper can decode on its own.
  const piece = (stream: MediaStream) => {
    const recorder = new MediaRecorder(stream)
    const chunks: Blob[] = []
    const started = Date.now()
    recorder.ondataavailable = (event) => chunks.push(event.data)
    recorder.onstop = () => {
      if (session.cancelled) return
      const blob = new Blob(chunks, { type: recorder.mimeType })
      const seconds = (Date.now() - started) / 1000
      session.queue = session.queue.then(() => transcribe(blob, seconds))
    }
    recorder.start()
    session.recorder = recorder
  }

  // Where to allow the microphone, for the system this window runs on.
  const denied = () =>
    language.t(platform.platform === "web" ? "mic.denied.browser" : platform.os === "macos" ? "mic.denied.macos" : "mic.denied")

  // A permission prompt that never shows would leave the button doing nothing; give up instead.
  const microphone = () =>
    Promise.race([
      navigator.mediaDevices.getUserMedia({ audio: true }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(language.t("mic.timeout"))), 10_000)),
    ]).catch((error: unknown) => (error instanceof Error ? error : new Error(denied())))

  const start = async () => {
    if (platform.platform === "web" && !navigator.mediaDevices?.getUserMedia) return fail(language.t("mic.unavailable"))
    // Safari only lets the tap itself ask for the microphone, and on a phone the sign-in check below
    // goes through the relay to the computer first, so a browser asks before anything is awaited.
    const early = platform.platform === "web" ? microphone() : undefined
    if (!(await signedIn())) {
      void early?.then((stream) => stream instanceof Error || stream.getTracks().forEach((track) => track.stop()))
      return void signIn()
    }
    const allowed = platform.requestMicrophone ? await platform.requestMicrophone().catch(() => false) : true
    if (!allowed) return fail(denied())
    if (!navigator.mediaDevices?.getUserMedia) return fail(language.t("mic.unavailable"))
    const stream = await (early ?? microphone())
    if (stream instanceof Error) return fail(stream.name === "NotAllowedError" ? denied() : stream.message)
    session.stream = stream
    session.cancelled = false
    piece(stream)
    setState({ recording: true, seconds: 0 })
    waveform(stream)
    session.timer = setInterval(() => {
      setState("seconds", (seconds) => seconds + 1)
      if (state.seconds % PIECE_SECONDS !== 0 || session.recorder?.state !== "recording") return
      session.recorder.stop()
      piece(stream)
    }, 1000)
    addEventListener("keydown", escape)
  }

  const stop = (cancel = false) => {
    clearInterval(session.timer)
    if (session.frame !== undefined) cancelAnimationFrame(session.frame)
    void session.audio?.close().catch(() => undefined)
    session.audio = undefined
    removeEventListener("keydown", escape)
    session.cancelled = cancel
    if (session.recorder?.state === "recording") session.recorder.stop()
    session.stream?.getTracks().forEach((track) => track.stop())
    session.stream = undefined
    setState("recording", false)
  }

  function escape(event: KeyboardEvent) {
    if (event.key === "Escape") stop(true)
  }

  const transcribe = async (blob: Blob, seconds: number) => {
    setState("busy", true)
    const data = await base64(blob)
      .then((audio) =>
        cloudRequest({
          url: sdk.url,
          password: sdk.http.password,
          platform,
          directory: "",
          path: "transcribe",
          body: { audio, seconds },
          fallback: language.t("mic.error"),
        }),
      )
      .catch((error: unknown) => {
        fail(error instanceof Error ? error.message : String(error))
        // Out of today's allowance (or offline): stop listening rather than fail every piece.
        if (state.recording) stop()
        return undefined
      })
    setState("busy", false)
    const text = typeof data?.text === "string" ? data.text.trim() : ""
    if (text) props.onText(`${text} `)
    if (text) track({ url: sdk.url, password: sdk.http.password }, platform, "dictation_used", { seconds: Math.round(seconds) })
  }

  onCleanup(() => stop(true))

  const label = () => (state.busy ? language.t("mic.busy") : language.t("mic.start"))
  const time = () => `${Math.floor(state.seconds / 60)}:${String(state.seconds % 60).padStart(2, "0")}`

  return (
    <Show
      when={state.recording}
      fallback={
        <Tooltip value={label()} placement="top" openDelay={500}>
          <Button
            type="button"
            size="small"
            variant="ghost-muted"
            data-action="composer-mic"
            aria-label={label()}
            disabled={state.busy}
            class="me-1 px-1.5"
            onClick={() => void start()}
          >
            <Show when={state.busy} fallback={<Icon name="mic" size="small" />}>
              <Loader class="size-4" />
            </Show>
          </Button>
        </Tooltip>
      }
    >
      <div data-slot="composer-dictation" class="me-1 flex items-center gap-1" role="group" aria-label={language.t("mic.recording")}>
        <Tooltip value={language.t("mic.cancel")} placement="top" openDelay={500}>
          <IconButton
            type="button"
            size="small"
            variant="ghost-muted"
            icon={<Icon name="close" size="small" />}
            aria-label={language.t("mic.cancel")}
            onClick={() => stop(true)}
          />
        </Tooltip>
        <canvas ref={canvas} aria-hidden="true" class="h-5 w-16 text-v2-text-text-base" />
        <span class="w-10 text-12-regular tabular-nums text-v2-text-text-muted">{time()}</span>
        <Tooltip value={language.t("mic.stop")} placement="top" openDelay={500}>
          <IconButton
            type="button"
            size="small"
            variant="ghost-muted"
            data-action="composer-mic"
            icon={<Icon name="check" size="small" />}
            aria-label={language.t("mic.stop")}
            onClick={() => stop()}
          />
        </Tooltip>
      </div>
    </Show>
  )
}

/**
 * The recording as base64, exactly as the browser recorded it (AAC in MP4 on iPhones, Opus in WebM
 * elsewhere). Whisper decodes both, so the upload stays small and the browser does no decoding or
 * resampling of its own.
 */
async function base64(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const parts: string[] = []
  for (let index = 0; index < bytes.length; index += 0x8000)
    parts.push(String.fromCharCode(...bytes.subarray(index, index + 0x8000)))
  return btoa(parts.join(""))
}

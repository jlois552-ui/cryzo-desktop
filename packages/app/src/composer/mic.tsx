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
import { chunkRms, encodeWavBase64 } from "./wav"

// Dictation has no length limit of its own, as ChatGPT's no longer does: audio is captured
// continuously as PCM and flushed in 16 kHz mono WAV pieces (on a natural pause after 20s, or at
// 35s max) so words land in the composer as you speak with zero cutoffs. Only the daily allowance
// (an hour) ends a long dictation.
const SOFT_PIECE_SECONDS = 20
const HARD_PIECE_SECONDS = 35
const PAUSE_MS = 650
const VOICE_RMS_THRESHOLD = 0.015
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
  const [state, setState] = createStore({ recording: false, pending: 0, seconds: 0 })
  const session: {
    stream?: MediaStream
    timer?: ReturnType<typeof setInterval>
    cancelled: boolean
    audio?: AudioContext
    source?: MediaStreamAudioSourceNode
    processor?: ScriptProcessorNode
    sink?: GainNode
    frame?: number
    chunks: Float32Array[]
    sampleCount: number
    sampleRate: number
    lastVoiceAt: number
    // Pieces are transcribed one after another, so their words land in the order they were said.
    queue: Promise<void>
  } = {
    cancelled: false,
    chunks: [],
    sampleCount: 0,
    sampleRate: 48_000,
    lastVoiceAt: 0,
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

  // Captures continuous mono PCM audio while drawing the live waveform. Encoding WAV directly from
  // Web Audio avoids Linux WebKitGTK MediaRecorder 0-byte bugs and flushes long dictations with
  // zero gaps between pieces.
  const capture = async (stream: MediaStream) => {
    const audio = new AudioContext()
    if (audio.state === "suspended") await audio.resume().catch(() => undefined)
    const source = audio.createMediaStreamSource(stream)
    const analyser = audio.createAnalyser()
    analyser.fftSize = 256
    source.connect(analyser)

    const processor = audio.createScriptProcessor(4096, 1, 1)
    const sink = audio.createGain()
    sink.gain.value = 0
    source.connect(processor)
    processor.connect(sink)
    sink.connect(audio.destination)

    session.audio = audio
    session.source = source
    session.processor = processor
    session.sink = sink
    session.sampleRate = audio.sampleRate
    session.chunks = []
    session.sampleCount = 0
    session.lastVoiceAt = Date.now()

    processor.onaudioprocess = (event) => {
      if (session.cancelled) return
      const input = event.inputBuffer.getChannelData(0)
      if (input.length === 0) return

      const copy = new Float32Array(input.length)
      copy.set(input)
      session.chunks.push(copy)
      session.sampleCount += copy.length

      const now = Date.now()
      if (chunkRms(copy) >= VOICE_RMS_THRESHOLD) session.lastVoiceAt = now

      const pieceSeconds = session.sampleCount / session.sampleRate
      const paused = now - session.lastVoiceAt >= PAUSE_MS
      if (pieceSeconds >= HARD_PIECE_SECONDS || (pieceSeconds >= SOFT_PIECE_SECONDS && paused)) {
        flushPiece()
      }
    }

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

  const flushPiece = (final = false) => {
    const chunks = session.chunks
    const sampleRate = session.sampleRate
    session.chunks = []
    session.sampleCount = 0
    session.lastVoiceAt = Date.now()
    if (chunks.length === 0) {
      if (final && state.pending === 0) {
        fail("No audio was captured from your microphone. Check your system input device and try again.")
      }

      return
    }

    const encoded = encodeWavBase64(chunks, sampleRate)
    if (!encoded) {
      if (final && state.pending === 0) {
        fail("No audio was captured from your microphone. Check your system input device and try again.")
      }

      return
    }

    setState("pending", (count) => count + 1)
    session.queue = session.queue.then(() => transcribe(encoded.audio, encoded.seconds))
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
    setState({ recording: true, seconds: 0 })
    await capture(stream)
    session.timer = setInterval(() => {
      setState("seconds", (seconds) => seconds + 1)
    }, 1000)
    addEventListener("keydown", escape)
  }

  const stop = (cancel = false) => {
    clearInterval(session.timer)
    if (session.frame !== undefined) cancelAnimationFrame(session.frame)
    removeEventListener("keydown", escape)
    session.cancelled = cancel
    if (session.processor) session.processor.onaudioprocess = null
    if (!cancel && state.recording) flushPiece(true)
    if (cancel) {
      session.chunks = []
      session.sampleCount = 0
    }
    session.processor?.disconnect()
    session.source?.disconnect()
    session.sink?.disconnect()
    session.processor = undefined
    session.source = undefined
    session.sink = undefined
    void session.audio?.close().catch(() => undefined)
    session.audio = undefined
    session.stream?.getTracks().forEach((track) => track.stop())
    session.stream = undefined
    setState("recording", false)
  }

  function escape(event: KeyboardEvent) {
    if (event.key === "Escape") stop(true)
  }

  const transcribe = async (audio: string, seconds: number) => {
    const send = () =>
      cloudRequest({
        url: sdk.url,
        password: sdk.http.password,
        platform,
        directory: "",
        path: "transcribe",
        body: { audio, seconds },
        fallback: language.t("mic.error"),
      })

    const data = await send()
      .catch(async (error: unknown) => {
        const text = error instanceof Error ? error.message : String(error)
        if (/sign in|daily|limit|allowance|429|401/i.test(text)) throw error
        // Retry once on transient network/Whisper glitches during long dictation.
        return send()
      })
      .catch((error: unknown) => {
        const text = error instanceof Error ? error.message : String(error)
        fail(text)
        // Out of today's allowance or signed out: stop listening rather than fail every piece.
        if (state.recording && /sign in|daily|limit|allowance|429|401/i.test(text)) stop()
        return undefined
      })
    setState("pending", (count) => Math.max(0, count - 1))
    const text = typeof data?.text === "string" ? data.text.trim() : ""
    if (text) props.onText(`${text} `)
    if (text) track({ url: sdk.url, password: sdk.http.password }, platform, "dictation_used", { seconds: Math.round(seconds) })
  }

  onCleanup(() => stop(true))

  const busy = () => state.pending > 0
  const label = () => (busy() ? language.t("mic.busy") : language.t("mic.start"))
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
            disabled={busy()}
            class="me-1 px-1.5"
            onClick={() => void start()}
          >
            <Show when={busy()} fallback={<Icon name="mic" size="small" />}>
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

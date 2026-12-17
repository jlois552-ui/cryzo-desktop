export const TARGET_SAMPLE_RATE = 16_000

/** Root-mean-square amplitude of a PCM audio frame, used to detect brief pauses between phrases. */
export function chunkRms(samples: Float32Array): number {
  if (samples.length === 0) return 0

  let sum = 0
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index] ?? 0
    sum += sample * sample
  }

  return Math.sqrt(sum / samples.length)
}

/**
 * Downsamples captured mono float PCM frames to 16 kHz 16-bit mono WAV and encodes as base64.
 * Producing WAV directly from Web Audio avoids Linux WebKitGTK MediaRecorder 0-byte bugs and
 * lets long dictations flush seamlessly every chunk without stopping or restarting the mic.
 */
export function encodeWavBase64(
  chunks: readonly Float32Array[],
  sourceSampleRate: number,
): { audio: string; seconds: number } | undefined {
  let total = 0
  for (const chunk of chunks) total += chunk.length

  if (total === 0 || !Number.isFinite(sourceSampleRate) || sourceSampleRate <= 0) return undefined

  const merged = new Float32Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }

  const pcm = downsampleToInt16(merged, sourceSampleRate, TARGET_SAMPLE_RATE)
  if (pcm.length === 0) return undefined

  const bytes = buildWavBytes(pcm, TARGET_SAMPLE_RATE)
  const audio = bytesToBase64(bytes)
  const seconds = pcm.length / TARGET_SAMPLE_RATE

  return { audio, seconds }
}

function downsampleToInt16(input: Float32Array, inputRate: number, targetRate: number): Int16Array {
  if (inputRate === targetRate) {
    const output = new Int16Array(input.length)
    for (let index = 0; index < input.length; index++) {
      output[index] = floatToInt16(input[index] ?? 0)
    }

    return output
  }

  const ratio = inputRate / targetRate
  const outLength = Math.max(1, Math.floor(input.length / ratio))
  const output = new Int16Array(outLength)

  for (let outIndex = 0; outIndex < outLength; outIndex++) {
    const start = Math.floor(outIndex * ratio)
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((outIndex + 1) * ratio)))
    let sum = 0
    for (let index = start; index < end; index++) {
      sum += input[index] ?? 0
    }
    output[outIndex] = floatToInt16(sum / (end - start))
  }

  return output
}

function floatToInt16(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample))
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
}

function buildWavBytes(samples: Int16Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)

  writeAscii(view, 0, "RIFF")
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(view, 8, "WAVE")
  writeAscii(view, 12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(view, 36, "data")
  view.setUint32(40, dataBytes, true)

  let offset = 44
  for (let index = 0; index < samples.length; index++) {
    view.setInt16(offset, samples[index] ?? 0, true)
    offset += 2
  }

  return new Uint8Array(buffer)
}

function writeAscii(view: DataView, offset: number, text: string) {
  for (let index = 0; index < text.length; index++) {
    view.setUint8(offset + index, text.charCodeAt(index))
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let index = 0; index < bytes.length; index += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(index, index + 0x8000)))
  }

  return btoa(parts.join(""))
}

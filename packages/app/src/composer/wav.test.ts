import { describe, expect, test } from "bun:test"
import { chunkRms, encodeWavBase64, TARGET_SAMPLE_RATE } from "./wav"

describe("composer dictation wav encoder", () => {
  test("returns undefined for empty capture", () => {
    expect(encodeWavBase64([], 48_000)).toBeUndefined()
    expect(encodeWavBase64([new Float32Array(0)], 48_000)).toBeUndefined()
  })

  test("downsamples 48kHz audio to valid 16kHz mono RIFF WAV base64", () => {
    const samples = new Float32Array(48_000)
    for (let i = 0; i < samples.length; i++) {
      samples[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5
    }

    const encoded = encodeWavBase64([samples], 48_000)
    expect(encoded).toBeDefined()
    expect(encoded?.seconds).toBeCloseTo(1, 2)
    expect(encoded?.audio).toMatch(/^[A-Za-z0-9+/]+={0,2}$/)

    const raw = Buffer.from(encoded!.audio, "base64")
    expect(raw.subarray(0, 4).toString("ascii")).toBe("RIFF")
    expect(raw.subarray(8, 12).toString("ascii")).toBe("WAVE")
    expect(raw.readUInt32LE(24)).toBe(TARGET_SAMPLE_RATE)
    expect(raw.readUInt16LE(22)).toBe(1)
    expect(raw.readUInt16LE(34)).toBe(16)
    expect(raw.length).toBe(44 + TARGET_SAMPLE_RATE * 2)
  })

  test("35-second long dictation piece stays well below the 3MB local body limit", () => {
    const chunk = new Float32Array(48_000 * 35)
    const encoded = encodeWavBase64([chunk], 48_000)
    expect(encoded).toBeDefined()
    expect(encoded!.seconds).toBeCloseTo(35, 1)
    expect(encoded!.audio.length).toBeLessThan(1_600_000)
  })

  test("chunkRms distinguishes silence from speech", () => {
    expect(chunkRms(new Float32Array(1024))).toBe(0)
    const loud = new Float32Array(1024).fill(0.25)
    expect(chunkRms(loud)).toBeCloseTo(0.25, 4)
  })
})

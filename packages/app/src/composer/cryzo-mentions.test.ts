import { describe, expect, test } from "bun:test"
import { requestText } from "./cryzo-mentions"

describe("Build an app from @", () => {
  test("the draft's words become the app's request without the typed @App", () => {
    expect(requestText("A habit tracker with streaks @ap")).toBe("A habit tracker with streaks")
    expect(requestText("@App a recipe box")).toBe("a recipe box")
    expect(requestText("Plan:\n- log meals @a\n- weekly chart")).toBe("Plan:\n- log meals\n- weekly chart")
    expect(requestText("@")).toBe("")
  })
})

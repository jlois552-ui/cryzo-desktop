// The benchmark's checker: copied into the agent's folder and run with `bun test`. The agent never
// sees it, so passing means the feature works as the prompt describes, not as its own tests say.
import { expect, test } from "bun:test"
import { applyCoupon, subtotal } from "./src/cart"

const cart = { items: [{ sku: "a", price: 1000, quantity: 2 }, { sku: "b", price: 500, quantity: 1 }] }
const now = new Date("2026-12-10T12:00:00Z")

test("SAVE10 takes 10% off the subtotal", () => {
  expect(applyCoupon(cart, "SAVE10", now)).toBe(2250)
})
test("FLAT5 takes $5 off", () => {
  expect(applyCoupon(cart, "FLAT5", now)).toBe(2000)
})
test("codes ignore case and surrounding spaces", () => {
  expect(applyCoupon(cart, "  save10 ", now)).toBe(2250)
})
test("a discount never makes the total negative", () => {
  expect(applyCoupon({ items: [{ sku: "c", price: 300, quantity: 1 }] }, "FLAT5", now)).toBe(0)
})
test("WINTER25 works until the end of 2026-12-31 UTC, then is expired", () => {
  expect(applyCoupon(cart, "WINTER25", now)).toBe(1875)
  expect(() => applyCoupon(cart, "WINTER25", new Date("2027-01-01T00:00:00Z"))).toThrow(/expired/i)
})
test("unknown codes throw", () => {
  expect(() => applyCoupon(cart, "NOPE", now)).toThrow(/unknown/i)
})
test("subtotal still works", () => {
  expect(subtotal(cart)).toBe(2500)
})

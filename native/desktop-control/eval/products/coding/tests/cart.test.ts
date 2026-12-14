import { expect, test } from "bun:test"
import { subtotal } from "../src/cart"

test("subtotal adds every line", () => {
  expect(subtotal({ items: [{ sku: "a", price: 250, quantity: 2 }, { sku: "b", price: 100, quantity: 1 }] })).toBe(600)
})

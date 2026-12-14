export type Item = { sku: string; price: number; quantity: number }
export type Cart = { items: Item[] }

/** The cart's total in cents. */
export function subtotal(cart: Cart) {
  return cart.items.reduce((sum, item) => sum + item.price * item.quantity, 0)
}

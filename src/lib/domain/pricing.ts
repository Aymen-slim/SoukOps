import { passesPriceFirewall } from "./firewall";

/**
 * The only source of money in replies (AGENTS.md). Amounts are integer
 * millimes everywhere (1 DT = 1000). Delivery fees and negotiation totals
 * extend this module on Day 4; the catalog list price lives here already so
 * price questions can be answered deterministically.
 */

/** Converts Tunisian Dinars (DT) to integer millimes (1 DT = 1000 millimes). */
export function dinarsToMillimes(dinars: number): number {
  if (!Number.isFinite(dinars) || dinars <= 0) return 0;
  return Math.round(dinars * 1000);
}

/**
 * Deterministic conversion from a Shopify decimal price string (in the store's
 * currency) into integer Tunisian millimes using the store's configured rate.
 * TND stores use rateToTnd = 1 (e.g. "120.000" -> 120000 millimes).
 */
export function shopifyAmountToMillimes(amount: string | number, rateToTnd = 1): number {
  const raw = typeof amount === "number" ? amount : Number(String(amount).trim().replace(",", "."));
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const safeRate = Number.isFinite(rateToTnd) && rateToTnd > 0 ? rateToTnd : 1;
  return Math.round(raw * safeRate * 1000);
}

/**
 * Deterministic conversion from integer millimes to a Shopify Admin API decimal
 * money string. Uses 3 decimals for TND and 2 decimals for other currencies.
 */
export function millimesToShopifyAmount(
  millimes: number,
  rateToTnd = 1,
  currencyCode = "TND",
): string {
  const safeMillimes = Number.isFinite(millimes) && millimes > 0 ? Math.round(millimes) : 0;
  const safeRate = Number.isFinite(rateToTnd) && rateToTnd > 0 ? rateToTnd : 1;
  const decimals = currencyCode.trim().toUpperCase() === "TND" ? 3 : 2;
  const units = safeMillimes / (1000 * safeRate);
  return units.toFixed(decimals);
}

/**
 * Computes a safe bargaining floor price for imported Shopify products that do
 * not carry a Wassalha floor price yet. Always guarantees 0 <= floor <= price.
 */
export function computeDefaultFloorMillimes(priceMillimes: number, floorPercent = 90): number {
  if (!Number.isFinite(priceMillimes) || priceMillimes <= 0) return 0;
  const safePrice = Math.round(priceMillimes);
  const clampedPct = Math.min(100, Math.max(50, Math.round(floorPercent)));
  return Math.min(safePrice, Math.max(0, Math.round((safePrice * clampedPct) / 100)));
}

/** Formats millimes for Derja chat: 120000 -> "120DT", 120500 -> "120,500 DT". */
export function formatMillimesForChat(millimes: number): string {
  const dinars = Math.floor(millimes / 1000);
  const rest = millimes % 1000;
  if (rest === 0) return `${dinars}DT`;
  return `${dinars},${String(rest).padStart(3, "0")} DT`;
}

/**
 * Returns the reply only if every amount in it is producible from the given
 * allowed millimes (price firewall); otherwise null so the caller falls back
 * to a fixed amount-free template.
 */
export function firewallChecked(reply: string, allowedMillimes: number[]): string | null {
  return passesPriceFirewall(reply, new Set(allowedMillimes)) ? reply : null;
}

export interface CartTotals extends Totals {
  items: Array<{ subtotalMillimes: number; discountMillimes: number }>;
}

/** Multi-item totals: every amount still comes only from this module. */
export function computeCartTotals(input: {
  items: Array<{ listUnitMillimes: number; agreedUnitMillimes: number; quantity: number }>;
  feeMillimes: number;
  freeDeliveryThresholdMillimes?: number | null;
}): CartTotals {
  const perItem = input.items.map((i) => {
    const t = computeTotals({ ...i, feeMillimes: 0, freeDeliveryThresholdMillimes: null });
    return { subtotalMillimes: t.subtotalMillimes, discountMillimes: t.discountMillimes };
  });
  const subtotalMillimes = perItem.reduce((s, i) => s + i.subtotalMillimes, 0);
  const discountMillimes = perItem.reduce((s, i) => s + i.discountMillimes, 0);
  const net = subtotalMillimes - discountMillimes;
  const freeDelivery =
    input.freeDeliveryThresholdMillimes != null &&
    input.freeDeliveryThresholdMillimes > 0 &&
    net >= input.freeDeliveryThresholdMillimes;
  const deliveryFeeMillimes = freeDelivery ? 0 : input.feeMillimes;
  return {
    subtotalMillimes,
    discountMillimes,
    deliveryFeeMillimes,
    totalMillimes: net + deliveryFeeMillimes,
    freeDelivery,
    items: perItem,
  };
}

export interface Totals {
  subtotalMillimes: number;
  discountMillimes: number;
  deliveryFeeMillimes: number;
  totalMillimes: number;
  freeDelivery: boolean;
}

/**
 * Order totals in integer millimes: subtotal (list x qty) - discount
 * (list - agreed, x qty) + delivery fee. Delivery is free when the net
 * merchandise total reaches the merchant threshold. The fee itself comes
 * from the seller's `delivery_fees` table (looked up by the caller).
 */
export function computeTotals(input: {
  listUnitMillimes: number;
  agreedUnitMillimes: number;
  quantity: number;
  feeMillimes: number;
  freeDeliveryThresholdMillimes?: number | null;
}): Totals {
  const qty = Math.max(1, Math.floor(input.quantity));
  const subtotalMillimes = input.listUnitMillimes * qty;
  const discountMillimes = Math.max(0, input.listUnitMillimes - input.agreedUnitMillimes) * qty;
  const net = subtotalMillimes - discountMillimes;
  const freeDelivery =
    input.freeDeliveryThresholdMillimes !== null &&
    input.freeDeliveryThresholdMillimes !== undefined &&
    input.freeDeliveryThresholdMillimes > 0 &&
    net >= input.freeDeliveryThresholdMillimes;
  const deliveryFeeMillimes = freeDelivery ? 0 : input.feeMillimes;
  return {
    subtotalMillimes,
    discountMillimes,
    deliveryFeeMillimes,
    totalMillimes: net + deliveryFeeMillimes,
    freeDelivery,
  };
}

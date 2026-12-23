import { sizeSlotSatisfied } from "@/lib/domain/catalog-options";

/**
 * Slot policy: code — never the model — decides the next action from the
 * collected slots. Fixed priority:
 * product -> size (or seller options) -> name -> phone -> governorate ->
 * landmark -> pin -> summary -> Akked.
 * A missing sizePolicy still asks for a size. "none" skips it.
 */

export type NextAction =
  | "need_product"
  | "need_size"
  | "need_name"
  | "need_phone"
  | "need_governorate"
  | "need_landmark"
  | "need_pin"
  | "awaiting_pin"
  | "need_summary"
  | "awaiting_confirmation"
  | "ordered";

function str(slots: Record<string, unknown>, key: string): string | null {
  const v = slots[key];
  return typeof v === "string" && v.trim() ? v : null;
}

/**
 * Draft-aware next action: same funnel as nextAction, but a multi-item draft
 * needs every item sized, and a cancelled draft restarts at the product.
 */
export function nextDraftAction(slots: Record<string, unknown>): NextAction {
  if (slots.draftCancelled === true && !str(slots, "matchedProductId")) return "need_product";
  const items = slots.items;
  if (Array.isArray(items) && items.length > 0) {
    if (slots.summaryPending === true) return "awaiting_confirmation";
    if (str(slots, "orderId")) return "ordered";
    const list = items as Array<Record<string, unknown>>;
    if (list.some((i) => !i || typeof i.productId !== "string" || !i.productId)) return "need_product";
    if (list.some((i) => !sizeSlotSatisfied(i))) return "need_size";
    if (!str(slots, "customerName")) return "need_name";
    if (!str(slots, "phone")) return "need_phone";
    if (str(slots, "confirmedAddressId")) return "need_summary";
    if (slots.pinPending === true) return "awaiting_pin";
    if (slots.manualPinRequested === true) return "need_pin";
    const landmarks = slots.landmarks;
    if (Array.isArray(landmarks) && landmarks.length > 0) return "need_pin";
    if (!str(slots, "governorate")) return "need_governorate";
    return "need_landmark";
  }
  return nextAction(slots);
}

/**
 * The ask bundle for the next reply: co-askable missing slots travel in one
 * human message instead of a form (name + phone together, governorate +
 * landmark together). State decisions still use nextAction/nextDraftAction;
 * this only groups what the seller asks. A multi-item draft reuses the same
 * grouping on its own funnel.
 */
export function nextAskBundle(slots: Record<string, unknown>): NextAction[] {
  const action = nextDraftAction(slots);
  if (action === "need_name" && !str(slots, "phone")) return ["need_name", "need_phone"];
  if (action === "need_governorate") {
    const landmarks = slots.landmarks;
    if (!Array.isArray(landmarks) || landmarks.length === 0) return ["need_governorate", "need_landmark"];
  }
  return [action];
}

export function nextAction(slots: Record<string, unknown>): NextAction {
  if (str(slots, "orderId")) return "ordered";
  if (slots.summaryPending === true) return "awaiting_confirmation";
  if (!str(slots, "matchedProductId")) return "need_product";
  if (!sizeSlotSatisfied(slots)) return "need_size";
  if (!str(slots, "customerName")) return "need_name";
  if (!str(slots, "phone")) return "need_phone";
  if (str(slots, "confirmedAddressId")) return "need_summary";
  if (slots.pinPending === true) return "awaiting_pin";
  if (slots.manualPinRequested === true) return "need_pin";
  const landmarks = slots.landmarks;
  if (Array.isArray(landmarks) && landmarks.length > 0) return "need_pin";
  if (!str(slots, "governorate")) return "need_governorate";
  return "need_landmark";
}

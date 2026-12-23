import { channelAdapter } from "@/lib/channels";
import {
  formatOptionValues,
  selectedOptionsOf,
} from "@/lib/domain/catalog-options";
import { localizedCheckoutText } from "@/lib/domain/conversion";
import { draftFromSlots } from "@/lib/domain/draft";
import { buyerLanguageOf, buyerScriptOf, type BuyerLanguage, type TextScript } from "@/lib/domain/language";
import { agreedUnitMillimes, parseNegotiationState } from "@/lib/domain/negotiation";
import { computeCartTotals, computeTotals, firewallChecked, formatMillimesForChat, type Totals } from "@/lib/domain/pricing";
import { computeRisk, PIN_FAR_KM, type RiskResult } from "@/lib/domain/risk";
import { createAdminClient } from "@/lib/supabase/admin";
import { logEvent } from "./events";

type SupabaseClient = ReturnType<typeof createAdminClient>;

export const SUMMARY_HEADING = "Récap el commande:";

export interface OrderPreviewItem {
  productId: string;
  productName: string;
  size: string | null;
  optionLabel?: string | null;
  variantId?: string | null;
  quantity: number;
  listUnitMillimes: number;
  agreedUnitMillimes: number;
  stock: number;
}

export interface OrderPreview {
  conversationId: string;
  merchantId: string;
  customerId: string | null;
  productId: string;
  productName: string;
  size: string | null;
  quantity: number;
  items?: OrderPreviewItem[];
  listUnitMillimes: number;
  agreedUnitMillimes: number;
  stock: number;
  totals: Totals;
  risk: RiskResult;
  pinDistanceKm: number | null;
  addressId: string;
  customerName: string | null;
  phone: string | null;
  landmark: string | null;
  paymentLink: string | null;
}

function slotStr(slots: Record<string, unknown>, key: string): string | null {
  const v = slots[key];
  return typeof v === "string" && v.trim() ? v : null;
}

function lineDetail(item: { optionLabel?: string | null; size?: string | null }): string {
  if (item.optionLabel) return ` (${item.optionLabel})`;
  if (item.size) return ` (taille ${item.size})`;
  return "";
}

async function commerceForLine(
  supabase: SupabaseClient,
  product: { id: string; price_millimes: number; stock: number },
  spec: { variantId: string | null; optionLabel: string | null },
): Promise<{ list: number; stock: number; variantId: string | null; optionLabel: string | null }> {
  if (!spec.variantId) {
    return { list: product.price_millimes, stock: product.stock, variantId: null, optionLabel: spec.optionLabel };
  }
  const { data: variant } = await supabase
    .from("product_variants")
    .select("id, stock, price_millimes, option_values")
    .eq("id", spec.variantId)
    .maybeSingle();
  if (!variant) {
    return { list: product.price_millimes, stock: product.stock, variantId: null, optionLabel: spec.optionLabel };
  }
  const values =
    variant.option_values && typeof variant.option_values === "object" && !Array.isArray(variant.option_values)
      ? selectedOptionsOf({ selectedOptions: variant.option_values })
      : {};
  return {
    list: typeof variant.price_millimes === "number" ? variant.price_millimes : product.price_millimes,
    stock: typeof variant.stock === "number" ? variant.stock : product.stock,
    variantId: variant.id as string,
    optionLabel: spec.optionLabel ?? formatOptionValues(values),
  };
}

async function loadPreview(supabase: SupabaseClient, conversationId: string): Promise<OrderPreview | null> {
  const { data: conversation } = await supabase
    .from("conversations")
    .select("id, merchant_id, customer_id, slots, negotiation")
    .eq("id", conversationId)
    .maybeSingle();
  if (!conversation) return null;
  const slots = (conversation.slots ?? {}) as Record<string, unknown>;
  const productId = slotStr(slots, "matchedProductId");
  const addressId = slotStr(slots, "confirmedAddressId");
  if (!productId || !addressId) return null;

  const [{ data: product }, { data: merchant }, { data: customer }, { data: address }] = await Promise.all([
    supabase.from("products").select("id, name, price_millimes, floor_millimes, stock").eq("id", productId).maybeSingle(),
    supabase
      .from("merchants")
      .select("id, free_delivery_threshold_millimes, payment_link")
      .eq("id", conversation.merchant_id as string)
      .maybeSingle(),
    conversation.customer_id
      ? supabase.from("customers").select("id, name, phone").eq("id", conversation.customer_id as string).maybeSingle()
      : Promise.resolve({ data: null }),
    supabase.from("addresses").select("id, landmark, governorate, delegation, confirmed_at").eq("id", addressId).maybeSingle(),
  ]);
  if (!product || !address?.confirmed_at) return null;

  let feeMillimes = 0;
  if (address.governorate) {
    const { data: fees } = await supabase
      .from("delivery_fees")
      .select("delegation, fee_millimes")
      .eq("merchant_id", conversation.merchant_id as string)
      .eq("governorate", address.governorate as string);
    const match =
      (fees ?? []).find((f) => f.delegation && address.delegation && f.delegation === address.delegation) ??
      (fees ?? []).find((f) => !f.delegation) ??
      (fees ?? [])[0];
    feeMillimes = (match?.fee_millimes as number) ?? 0;
  }

  const negotiation = parseNegotiationState(conversation.negotiation);
  const agreed = agreedUnitMillimes(negotiation, product.price_millimes as number);
  const quantity = typeof slots.quantity === "number" && slots.quantity > 0 ? Math.floor(slots.quantity) : 1;
  // Cart: the draft (synced with the flat matched* slots) wins when present.
  const draftItems = draftFromSlots(slots).items;
  const slotVariantId = slotStr(slots, "variantId");
  const slotOptionLabel = formatOptionValues(selectedOptionsOf(slots));
  const itemSpecs =
    draftItems.length > 0
      ? draftItems
          .map((i) => ({
            productId: i.productId,
            size: i.size,
            quantity: i.quantity,
            variantId: i.variantId ?? (i.productId === (product.id as string) ? slotVariantId : null),
            optionLabel: formatOptionValues(i.selectedOptions) ?? (i.productId === (product.id as string) ? slotOptionLabel : null),
          }))
          .filter((i): i is { productId: string; size: string | null; quantity: number; variantId: string | null; optionLabel: string | null } => Boolean(i.productId))
      : [{ productId: product.id as string, size: slotStr(slots, "size"), quantity, variantId: slotVariantId, optionLabel: slotOptionLabel }];
  const items: OrderPreviewItem[] = [];
  for (const spec of itemSpecs) {
    const { data: ip } =
      spec.productId === (product.id as string)
        ? { data: product }
        : await supabase.from("products").select("id, name, price_millimes, floor_millimes, stock").eq("id", spec.productId).maybeSingle();
    if (!ip) return null;
    const commerce = await commerceForLine(
      supabase,
      { id: ip.id as string, price_millimes: ip.price_millimes as number, stock: ip.stock as number },
      spec,
    );
    const list = commerce.list;
    items.push({
      productId: ip.id as string,
      productName: ip.name as string,
      size: spec.size,
      optionLabel: commerce.optionLabel,
      variantId: commerce.variantId,
      quantity: spec.quantity,
      listUnitMillimes: list,
      agreedUnitMillimes: spec.productId === (product.id as string) ? agreedUnitMillimes(negotiation, list) : list,
      stock: commerce.stock,
    });
  }
  if (items.length === 0) return null;
  const totals =
    items.length === 1
      ? computeTotals({
          listUnitMillimes: items[0].listUnitMillimes,
          agreedUnitMillimes: items[0].agreedUnitMillimes,
          quantity: items[0].quantity,
          feeMillimes,
          freeDeliveryThresholdMillimes: (merchant?.free_delivery_threshold_millimes as number | null) ?? null,
        })
      : computeCartTotals({
          items: items.map((i) => ({ listUnitMillimes: i.listUnitMillimes, agreedUnitMillimes: i.agreedUnitMillimes, quantity: i.quantity })),
          feeMillimes,
          freeDeliveryThresholdMillimes: (merchant?.free_delivery_threshold_millimes as number | null) ?? null,
        });

  let historyKinds: string[] = [];
  if (conversation.customer_id) {
    const { data: events } = await supabase
      .from("risk_events")
      .select("kind")
      .eq("customer_id", conversation.customer_id as string);
    historyKinds = (events ?? []).map((e) => e.kind as string);
  }
  const pinDistanceKm = typeof slots.pinDistanceKm === "number" ? slots.pinDistanceKm : null;
  const risk = computeRisk({ historyKinds, pinDistanceKm });

  return {
    conversationId,
    merchantId: conversation.merchant_id as string,
    customerId: (conversation.customer_id as string | null) ?? null,
    productId: product.id as string,
    productName: product.name as string,
    size: slotStr(slots, "size"),
    quantity,
    items,
    listUnitMillimes: items[0]?.listUnitMillimes ?? (product.price_millimes as number),
    agreedUnitMillimes: items[0]?.agreedUnitMillimes ?? agreed,
    stock: items[0]?.stock ?? (product.stock as number),
    totals,
    risk,
    pinDistanceKm,
    addressId,
    customerName: slotStr(slots, "customerName") ?? ((customer?.name as string | null) ?? null),
    phone: slotStr(slots, "phone") ?? ((customer?.phone as string | null) ?? null),
    landmark: (address.landmark as string | null) ?? null,
    paymentLink: (merchant?.payment_link as string | null) ?? null,
  };
}

/** Writes the name and phone the buyer actually gave onto their customer row. */
export async function persistEnteredBuyer(
  supabase: SupabaseClient,
  customerId: string | null,
  slots: Record<string, unknown>,
): Promise<void> {
  if (!customerId) return;
  const name = slotStr(slots, "customerName");
  const phone = slotStr(slots, "phone");
  if (!name && !phone) return;
  const update: Record<string, string> = {};
  if (name) update.name = name;
  if (phone) update.phone = phone;
  const { error } = await supabase.from("customers").update(update).eq("id", customerId);
  if (error && name) {
    await supabase.from("customers").update({ name }).eq("id", customerId);
  }
}

/** Fixed summary template — never model text. Every amount comes from pricing.ts. */
export function buildSummaryText(
  p: OrderPreview,
  lang: BuyerLanguage = "derja",
  script: TextScript | null = null,
): string {
  const isArDerja = lang === "derja" && script === "arabic";
  const items = p.items && p.items.length > 0 ? p.items : null;

  if (lang === "fr") {
    const lines = ["Parfait ! Voici le récapitulatif de votre commande :"];
    const list = items ?? [
      {
        productName: p.productName,
        size: p.size,
        optionLabel: null,
        quantity: p.quantity,
        agreedUnitMillimes: p.agreedUnitMillimes,
      },
    ];
    for (const item of list) {
      lines.push(`• Produit : ${item.productName}${lineDetail(item)} x${item.quantity}`);
      lines.push(`• Prix : ${formatMillimesForChat(item.agreedUnitMillimes)}`);
    }
    if (p.totals.discountMillimes > 0) lines.push(`• Remise : -${formatMillimesForChat(p.totals.discountMillimes)}`);
    lines.push(
      p.totals.freeDelivery
        ? "• Livraison : gratuite"
        : `• Livraison : ${formatMillimesForChat(p.totals.deliveryFeeMillimes)}`,
    );
    lines.push(`• Total : ${formatMillimesForChat(p.totals.totalMillimes)}`);
    if (p.customerName) lines.push(`• Nom : ${p.customerName}`);
    if (p.phone) lines.push(`• Téléphone : ${p.phone}`);
    if (p.landmark) lines.push(`• Adresse : près de ${p.landmark} (pin confirmé)`);
    if (p.risk.level === "red") {
      lines.push(
        p.paymentLink
          ? `• Un acompte est requis pour confirmer l'envoi : ${p.paymentLink}`
          : "• Retrait en agence transporteur requis pour cette commande.",
      );
    }
    lines.push("Si tout est bon, cliquez sur [Akked] (ou répondez « je confirme »). Sinon cliquez sur [Beddel].");
    return lines.join("\n");
  }

  if (lang === "en") {
    const lines = ["Great! Here is your order summary:"];
    const list = items ?? [
      {
        productName: p.productName,
        size: p.size,
        optionLabel: null,
        quantity: p.quantity,
        agreedUnitMillimes: p.agreedUnitMillimes,
      },
    ];
    for (const item of list) {
      lines.push(`• Product: ${item.productName}${lineDetail(item)} x${item.quantity}`);
      lines.push(`• Price: ${formatMillimesForChat(item.agreedUnitMillimes)}`);
    }
    if (p.totals.discountMillimes > 0) lines.push(`• Discount: -${formatMillimesForChat(p.totals.discountMillimes)}`);
    lines.push(
      p.totals.freeDelivery
        ? "• Delivery: free"
        : `• Delivery: ${formatMillimesForChat(p.totals.deliveryFeeMillimes)}`,
    );
    lines.push(`• Total: ${formatMillimesForChat(p.totals.totalMillimes)}`);
    if (p.customerName) lines.push(`• Name: ${p.customerName}`);
    if (p.phone) lines.push(`• Phone: ${p.phone}`);
    if (p.landmark) lines.push(`• Address: near ${p.landmark} (pin confirmed)`);
    if (p.risk.level === "red") {
      lines.push(
        p.paymentLink
          ? `• Prepayment link required before shipping: ${p.paymentLink}`
          : "• Courier hub pickup is required for this order.",
      );
    }
    lines.push("Tap [Akked] (or reply \"confirm\") if everything looks right, or [Beddel] to change anything.");
    return lines.join("\n");
  }

  if (lang === "ar" || isArDerja) {
    const lines = [isArDerja ? "مريقل! هاو ملخص الكموند متاعك، ثبت فيه وأكد:" : "ملخص طلبك:"];
    const list = items ?? [
      {
        productName: p.productName,
        size: p.size,
        optionLabel: null,
        quantity: p.quantity,
        agreedUnitMillimes: p.agreedUnitMillimes,
      },
    ];
    for (const item of list) {
      lines.push(`• المنتج: ${item.productName}${lineDetail(item)} x${item.quantity}`);
      lines.push(`• السعر: ${formatMillimesForChat(item.agreedUnitMillimes)}`);
    }
    if (p.totals.discountMillimes > 0) lines.push(`• التخفيض: -${formatMillimesForChat(p.totals.discountMillimes)}`);
    lines.push(
      p.totals.freeDelivery
        ? "• التوصيل: مجاني"
        : `• التوصيل: ${formatMillimesForChat(p.totals.deliveryFeeMillimes)}`,
    );
    lines.push(`• المجموع: ${formatMillimesForChat(p.totals.totalMillimes)}`);
    if (p.customerName) lines.push(`• الاسم: ${p.customerName}`);
    if (p.phone) lines.push(`• الهاتف: ${p.phone}`);
    if (p.landmark) lines.push(`• العنوان: قرب ${p.landmark} (الموقع مؤكد)`);
    if (p.risk.level === "red") {
      lines.push(
        p.paymentLink
          ? `• يرجى الدفع المسبق لتأكيد الإرسال: ${p.paymentLink}`
          : "• يتطلب هذا الطلب الاستلام من مكتب شركة التوصيل.",
      );
    }
    lines.push("إذا كانت المعلومات صحيحة اضغط [Akked] (أو اكتب أأكد)، وإذا أردت التعديل اضغط [Beddel].");
    return lines.join("\n");
  }

  const lines = ["Mrigel! Haka el commande mte3ek, choufha bel 3ayni w akked:", SUMMARY_HEADING];
  if (items) {
    for (const item of items) {
      lines.push(`• Produit: ${item.productName}${lineDetail(item)} x${item.quantity}`);
      lines.push(`• Soum: ${formatMillimesForChat(item.agreedUnitMillimes)}`);
    }
  } else {
    lines.push(`• Produit: ${p.productName}${p.size ? ` (taille ${p.size})` : ""} x${p.quantity}`);
    lines.push(`• Soum: ${formatMillimesForChat(p.agreedUnitMillimes)}`);
  }
  if (p.totals.discountMillimes > 0) lines.push(`• Remise: -${formatMillimesForChat(p.totals.discountMillimes)}`);
  lines.push(
    p.totals.freeDelivery
      ? "• Livraison: gratuite"
      : `• Livraison: ${formatMillimesForChat(p.totals.deliveryFeeMillimes)}`,
  );
  lines.push(`• Total: ${formatMillimesForChat(p.totals.totalMillimes)}`);
  if (p.customerName) lines.push(`• Esm: ${p.customerName}`);
  if (p.phone) lines.push(`• Téléphone: ${p.phone}`);
  if (p.landmark) lines.push(`• Adresse: 9rib le ${p.landmark} (pin m2akked)`);
  if (p.risk.level === "red") {
    lines.push(
      p.paymentLink
        ? `• Lezem t5allas avance houni bch nakkedou el envoi: ${p.paymentLink}`
        : "• Lezem tekhou el commande mel bureau el mouwasel (pickup), ma najmnach el livraison lel dar lel commande hethi.",
    );
  }
  lines.push("Ken el ma3loumet koll s7a7, e8et [Akked]. Ken t7eb tbaddel haja, e8et [Beddel], 3adi.");
  return lines.join("\n");
}

export function summaryAllowedAmounts(p: OrderPreview): number[] {
  const itemAmounts = (p.items ?? []).flatMap((i) => [i.agreedUnitMillimes, i.listUnitMillimes]);
  return [
    p.agreedUnitMillimes,
    ...itemAmounts,
    p.totals.subtotalMillimes,
    p.totals.discountMillimes,
    p.totals.deliveryFeeMillimes,
    p.totals.totalMillimes,
  ].filter((n) => n > 0);
}

/** Computes risk + totals and sends the fixed summary with Akked/Beddel. */
export async function sendSummary(supabase: SupabaseClient, conversationId: string): Promise<boolean> {
  const preview = await loadPreview(supabase, conversationId);
  if (!preview) return false;

  const { data: conversation } = await supabase
    .from("conversations")
    .select("slots")
    .eq("id", conversationId)
    .single();
  const slots = { ...((conversation?.slots ?? {}) as Record<string, unknown>) };
  slots.summaryPending = true;
  slots.summary = {
    agreedUnitMillimes: preview.agreedUnitMillimes,
    totalMillimes: preview.totals.totalMillimes,
    deliveryFeeMillimes: preview.totals.deliveryFeeMillimes,
    riskLevel: preview.risk.level,
    riskScore: preview.risk.score,
  };
  await supabase
    .from("conversations")
    .update({ slots })
    .eq("id", conversationId);

  const lang = buyerLanguageOf(slots) ?? "derja";
  const script = buyerScriptOf(slots);
  const text = firewallChecked(buildSummaryText(preview, lang, script), summaryAllowedAmounts(preview)) ?? SUMMARY_HEADING;
  await channelAdapter.sendButtons(conversationId, text, [
    { id: "akked", title: "Akked" },
    { id: "beddel", title: "Beddel" },
  ]);
  await logEvent(conversationId, "risk.scored", {
    score: preview.risk.score,
    level: preview.risk.level,
    reasons: preview.risk.reasons,
  });
  await logEvent(conversationId, "order.summary_sent", {
    totalMillimes: preview.totals.totalMillimes,
    riskLevel: preview.risk.level,
  });
  return true;
}

export type AkkedResult =
  | { ok: true; orderId: string; alreadyExisted: boolean }
  | { ok: false; reason: string };

/**
 * The ONLY order-creation path (AGENTS.md): explicit buyer Akked, after
 * phone + confirmed pin. Re-validates every gate and stock at write time,
 * and is idempotent per conversation.
 */
export async function createOrderFromAkked(
  supabase: SupabaseClient,
  conversationId: string,
): Promise<AkkedResult> {
  const { data: existing } = await supabase
    .from("orders")
    .select("id")
    .eq("conversation_id", conversationId)
    .eq("status", "CONFIRMED_BY_BUYER")
    .maybeSingle();
  if (existing) return { ok: true, orderId: existing.id as string, alreadyExisted: true };

  const { data: conversation } = await supabase
    .from("conversations")
    .select("slots")
    .eq("id", conversationId)
    .maybeSingle();
  const slots = { ...((conversation?.slots ?? {}) as Record<string, unknown>) };
  if (slots.summaryPending !== true) return { ok: false, reason: "no_pending_summary" };
  if (!slotStr(slots, "phone")) return { ok: false, reason: "missing_phone" };

  const preview = await loadPreview(supabase, conversationId);
  if (!preview) return { ok: false, reason: "missing_product_or_confirmed_address" };
  await persistEnteredBuyer(supabase, preview.customerId, {
    customerName: preview.customerName,
    phone: preview.phone,
  });
  const cartItems = preview.items && preview.items.length > 0 ? preview.items : null;
  if (cartItems ? cartItems.some((i) => i.stock < i.quantity) : preview.stock < preview.quantity) {
    return { ok: false, reason: "out_of_stock" };
  }

  const { data: order, error: orderError } = await supabase
    .from("orders")
    .insert({
      merchant_id: preview.merchantId,
      customer_id: preview.customerId,
      conversation_id: conversationId,
      address_id: preview.addressId,
      status: "CONFIRMED_BY_BUYER",
      subtotal_millimes: preview.totals.subtotalMillimes,
      discount_millimes: preview.totals.discountMillimes,
      delivery_fee_millimes: preview.totals.deliveryFeeMillimes,
      total_millimes: preview.totals.totalMillimes,
      risk_score: preview.risk.score,
      risk_level: preview.risk.level,
      risk_reasons: preview.risk.reasons,
    })
    .select("id")
    .single();
  if (orderError || !order) return { ok: false, reason: `order insert failed: ${orderError?.message}` };

  const rows = (
    preview.items && preview.items.length > 0
      ? preview.items
      : [
          {
            productId: preview.productId,
            productName: preview.productName,
            size: preview.size,
            optionLabel: null,
            variantId: null,
            quantity: preview.quantity,
            agreedUnitMillimes: preview.agreedUnitMillimes,
          },
        ]
  ).map((item) => ({
    order_id: order.id as string,
    product_id: item.productId,
    variant_id: item.variantId ?? null,
    name_snapshot: item.optionLabel
      ? `${item.productName} (${item.optionLabel})`
      : item.size
        ? `${item.productName} (${item.size})`
        : item.productName,
    unit_price_millimes: item.agreedUnitMillimes,
    quantity: item.quantity,
  }));
  const { error: itemError } = await supabase.from("order_items").insert(rows);
  if (itemError) return { ok: false, reason: `order item insert failed: ${itemError.message}` };

  if (preview.pinDistanceKm !== null && preview.pinDistanceKm > PIN_FAR_KM) {
    await supabase.from("risk_events").insert({
      merchant_id: preview.merchantId,
      customer_id: preview.customerId,
      order_id: order.id as string,
      kind: "pin_far",
      detail: { distanceKm: preview.pinDistanceKm },
    });
  }

  slots.summaryPending = false;
  slots.orderId = order.id as string;
  await supabase
    .from("conversations")
    .update({ slots })
    .eq("id", conversationId);

  const lang = buyerLanguageOf(slots) ?? "derja";
  const script = buyerScriptOf(slots);
  const name = preview.customerName?.trim() ?? null;
  await channelAdapter.sendText(
    conversationId,
    localizedCheckoutText("order_confirmed", lang, script, { name }),
  );
  await logEvent(conversationId, "order.created", {
    orderId: order.id as string,
    totalMillimes: preview.totals.totalMillimes,
    riskLevel: preview.risk.level,
    riskScore: preview.risk.score,
  });
  return { ok: true, orderId: order.id as string, alreadyExisted: false };
}

/** Beddel: drop the pending summary, create nothing, ask what to change. */
export async function handleBeddel(supabase: SupabaseClient, conversationId: string): Promise<void> {
  const { data: conversation } = await supabase
    .from("conversations")
    .select("slots")
    .eq("id", conversationId)
    .maybeSingle();
  const slots = { ...((conversation?.slots ?? {}) as Record<string, unknown>) };
  const lang = buyerLanguageOf(slots) ?? "derja";
  const script = buyerScriptOf(slots);
  slots.summaryPending = false;
  delete slots.summary;
  await supabase
    .from("conversations")
    .update({ slots })
    .eq("id", conversationId);
  await channelAdapter.sendText(
    conversationId,
    localizedCheckoutText("beddel", lang, script),
  );
  await logEvent(conversationId, "order.beddel", {});
}

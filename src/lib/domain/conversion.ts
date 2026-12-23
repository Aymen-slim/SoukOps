import type { BuyerLanguage, TextScript } from "@/lib/domain/language";
import { formatMillimesForChat } from "@/lib/domain/pricing";

/**
 * Deterministic E-Commerce Conversion & Smooth Checkout Helpers.
 *
 * Non-negotiable rules (AGENTS.md):
 * - Model proposes, code decides.
 * - Money is always integer millimes formatted through `pricing.ts`.
 * - Explicit buyer Akked uses a strict deterministic allowlist before any model call.
 */

export interface FreeDeliveryNudge {
  thresholdMillimes: number;
  remainingMillimes: number;
  suggestedAddon: {
    id: string;
    name: string;
    priceMillimes: number;
  } | null;
}

export interface SimpleCatalogCandidate {
  id: string;
  name: string;
  category: string;
  priceMillimes: number;
  stock: number;
}

/**
 * Computes a deterministic free-delivery progress nudge when the current item subtotal
 * is below the shop's `free_delivery_threshold_millimes` by a realistic add-on margin.
 */
export function computeFreeDeliveryNudge(input: {
  subtotalMillimes: number;
  freeDeliveryThresholdMillimes: number | null | undefined;
  catalogIndex?: SimpleCatalogCandidate[];
  excludeProductId?: string | null;
}): FreeDeliveryNudge | null {
  const threshold = input.freeDeliveryThresholdMillimes;
  if (typeof threshold !== "number" || !Number.isInteger(threshold) || threshold <= 0) return null;
  if (input.subtotalMillimes <= 0 || input.subtotalMillimes >= threshold) return null;

  const remaining = threshold - input.subtotalMillimes;
  // Only nudge when the buyer is within 60% of the threshold so it feels genuinely helpful, not pushy.
  if (remaining > Math.round(threshold * 0.6)) return null;

  const candidates = (input.catalogIndex ?? [])
    .filter(
      (item) =>
        item.stock > 0 &&
        item.priceMillimes > 0 &&
        item.id !== input.excludeProductId &&
        item.priceMillimes >= remaining &&
        item.priceMillimes <= Math.max(remaining * 2, remaining + 60_000),
    )
    .sort((a, b) => a.priceMillimes - b.priceMillimes);

  const pick = candidates[0] ?? null;
  return {
    thresholdMillimes: threshold,
    remainingMillimes: remaining,
    suggestedAddon: pick
      ? { id: pick.id, name: pick.name, priceMillimes: pick.priceMillimes }
      : null,
  };
}

/**
 * Strict deterministic allowlist for explicit buyer order confirmation (`Akked`)
 * when `slots.summaryPending === true`. Executed BEFORE any LLM call so prompt
 * injection can never trigger an order write.
 */
const EXPLICIT_AKKED_REGEX =
  /^(?:(?:ey|ay|oui|yes|ok|okay|beh[iy]|mrigel|tamam|إي|اي|نعم|مريقل|تمام)\s+)?(?:akked|aked|2akked|akid|n2akked|nakked|je\s+confirme|confirmer|confirm[eé]|confirm|i\s+confirm|valider|je\s+valide|أأكد|أكد|أوكي\s+أكد|تأكيد|موافق\s+أكد|أؤكد|نأكد)(?:\s+(?:el\s+commande|la\s+commande|the\s+order|الطلب|الكموند|brabi|svp|please|3aychek|مريقل))?$/i;

const EXPLICIT_BEDDEL_REGEX =
  /^(?:beddel|baddel|badel|modifier|change|edit|بدل|تعديل|تغيير)(?:\s+(?:el\s+commande|la\s+commande|haja|الطلب))?$/i;

function normalizeConfirmInput(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\[\]()]/g, "")
    .replace(/[.!،,؟?]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function isExplicitBuyerAkked(raw: string): boolean {
  const clean = normalizeConfirmInput(raw);
  if (!clean || clean.length > 48) return false;
  return EXPLICIT_AKKED_REGEX.test(clean);
}

export function isExplicitBuyerBeddel(raw: string): boolean {
  const clean = normalizeConfirmInput(raw);
  if (!clean || clean.length > 48) return false;
  return EXPLICIT_BEDDEL_REGEX.test(clean);
}

export type BuyerHesitationType = "size_fit" | "trust_or_cod" | "delivery_cost" | "thinking" | null;

/**
 * Detects real buyer hesitations/objections so the assistant answers with warm,
 * policy-grounded reassurance instead of looping on slot questions.
 */
export function detectBuyerHesitation(text: string): BuyerHesitationType {
  const lower = text.toLowerCase().trim();
  if (!lower) return null;
  if (
    /\b(?:nkhaf|nkhaff|peur|j['’]h[eé]site|si\s+la\s+taille|ken\s+el\s+taille\s+ma\s+jech|fits?|sizing\s+worry|نخاف\s+المقاس|كان\s+التاي\s+ما\s+جاش)\b/i.test(
      lower,
    )
  ) {
    return "size_fit";
  }
  if (
    /\b(?:livraison\s+ghalia|frais\s+de\s+livraison\s+ch[eè]r|tawsil\s+ghali|shipping\s+(?:is\s+)?expensive|التوصيل\s+غالي)\b/i.test(
      lower,
    )
  ) {
    return "delivery_cost";
  }
  if (
    /\b(?:nkhalles\s+kifeh|paiement\s+[àa]\s+la\s+livraison|cod|confiance|qualit[eé]|vrai|original|نخلص\s+وقت\s+التوصيل|مضمون)\b/i.test(
      lower,
    )
  ) {
    return "trust_or_cod";
  }
  if (
    /\b(?:nchawer|nkhammem|je\s+vais\s+r[eé]fl[eé]chir|je\s+te\s+reviens|later|think\s+about\s+it|manich\s+s[uû]re?|نخمم|نشاور|نرجعلك\s+بعد)\b/i.test(
      lower,
    )
  ) {
    return "thinking";
  }
  return null;
}

export interface QuickSizeButton {
  id: string;
  title: string;
}

/**
 * Extracts up to 3-4 clean tappable quick-reply buttons for in-stock variants/sizes.
 * (WhatsApp Cloud API allows up to 3 interactive reply buttons.)
 */
export function buildInStockOptionButtons(
  variants: Array<{ size?: string | null; color?: string | null; option_values?: Record<string, unknown> | null; stock: number }>,
  maxButtons = 3,
): QuickSizeButton[] {
  const labels: string[] = [];
  for (const v of variants) {
    if (v.stock <= 0) continue;
    let label = "";
    if (v.option_values && typeof v.option_values === "object" && !Array.isArray(v.option_values)) {
      const vals = Object.values(v.option_values)
        .filter((x): x is string => typeof x === "string" && Boolean(x.trim()))
        .map((x) => x.trim());
      if (vals.length > 0) label = vals.join(" / ");
    }
    if (!label && v.size?.trim()) {
      label = v.size.trim().toUpperCase();
    }
    if (label && !labels.includes(label)) {
      labels.push(label);
    }
    if (labels.length >= maxButtons) break;
  }
  return labels.map((label, idx) => ({
    id: `opt-${idx}`,
    title: label.slice(0, 20),
  }));
}

export function localizedCheckoutText(
  key:
    | "awaiting_pin"
    | "awaiting_confirmation"
    | "ordered"
    | "handover"
    | "beddel"
    | "order_confirmed"
    | "saved_address_prompt"
    | "size_buttons_prompt",
  lang: BuyerLanguage,
  script: TextScript | null,
  vars?: { name?: string | null; landmark?: string | null; governorate?: string | null; remaining?: number | null },
): string {
  const isArDerja = lang === "derja" && script === "arabic";
  const namePrefix = vars?.name?.trim() ? `${vars.name.trim()}, ` : "";

  switch (key) {
    case "awaiting_pin":
      if (isArDerja) return "مازلت نستنى في تأكيد المكان متاعك على الخريطة. انزل على الرابط اللي بعثتهولك وأكد الـ pin باش نكملو.";
      if (lang === "fr") return "J'attends encore la confirmation de votre position sur la carte. Cliquez sur le lien envoyé et validez le pin pour continuer.";
      if (lang === "ar") return "ما زلت بانتظار تأكيد موقعك على الخريطة. اضغط على الرابط الذي أرسلته وأكد الدبوس لنكمل الطلب.";
      if (lang === "en") return "I'm still waiting for your map pin confirmation. Tap the link I sent and confirm your location so we can finish the order.";
      return "Mazzel nestanna fe takkid el mkan mte3ek 3al kharita. E8et 3al lien elli b3aththoulek w akked el pin bch nkammlou.";

    case "awaiting_confirmation":
      if (isArDerja) return "شوف الملخص الفوق عيشك. انزل على [Akked] كان كل شيء صحيح، ولا [Beddel] كان تحب تبدل حاجة.";
      if (lang === "fr") return "Vérifiez le récapitulatif ci-dessus s'il vous plaît. Cliquez sur [Akked] (ou écrivez « je confirme ») si tout est bon, ou [Beddel] pour modifier.";
      if (lang === "ar") return "راجع الملخص أعلاه من فضلك. اضغط على [Akked] إذا كان كل شيء صحيحاً، أو [Beddel] إذا أردت التعديل.";
      if (lang === "en") return "Please check the summary above. Tap [Akked] (or reply \"confirm\") if everything looks good, or [Beddel] to change anything.";
      return "Chouf el récap l fou9, 3aychek. E8et [Akked] ken kol chay s7a7, w [Beddel] ken t7eb tbaddel haja.";

    case "ordered":
      if (isArDerja) return "الطلب متاعك مأكد ديجا وعند البائع توا. كان تحب حاجة أخرى قولي، أنا موجود!";
      if (lang === "fr") return "Votre commande est déjà confirmée et transmise au vendeur. Si vous souhaitez un autre article, je suis là !";
      if (lang === "ar") return "طلبك مؤكد بالفعل وعند البائع الآن. إذا أردت شيئاً آخر أخبرني، أنا هنا!";
      if (lang === "en") return "Your order is already confirmed and with the seller. Let me know if you'd like anything else!";
      return "El commande mte3ek mtakkda deja, w el vendeur 3liha. Ken t7eb haja okhra 9olli, ana mawjoud!";

    case "handover":
      if (isArDerja) return "حاضر! تو نخلي البائع يكمل معاك شخصياً في أقرب وقت.";
      if (lang === "fr") return "Bien reçu ! Je passe la main directement au vendeur qui va vous répondre très vite.";
      if (lang === "ar") return "تم استلام رسالتك، سيتواصل معك البائع شخصياً في أقرب وقت.";
      if (lang === "en") return "Got it! I'm handing this over to the shop owner directly — they'll reply to you shortly.";
      return "Samahni, bch n5alli el vendeur ykamal m3ak directement.";

    case "beddel":
      if (isArDerja) return "ما فما حتى مشكل، عادي. شنوة تحب نبدلو؟ المقاس، الكمية، المنتج، ولا العنوان؟ قولي ديركت وتو نبدلو.";
      if (lang === "fr") return "Aucun souci ! Que souhaitez-vous modifier ? La taille, la quantité, le produit ou l'adresse ? Dites-le moi directement.";
      if (lang === "ar") return "لا مشكلة أبداً. ما الذي تود تغييره؟ المقاس، الكمية، المنتج، أم العنوان؟ أخبرني مباشرة وسأعدله فوراً.";
      if (lang === "en") return "No problem at all! What would you like to change — size, quantity, product, or address? Just tell me directly.";
      return "Ma femma hatta mochkel, 3adi. Chnowa nbedlou? El taille, el quantité, el produit, walla el adresse? 9olli direct (ex: beddel el taille l XL) w nbeddelha taw.";

    case "order_confirmed":
      if (isArDerja) return `تأكدت الكموند متاعك ${namePrefix}يعطيك الصحة! البائع يشوفها توا ويبعثها. كان تحب حاجة أخرى أنا هنا.`;
      if (lang === "fr") return `Votre commande est confirmée, merci ${namePrefix}! Le vendeur la vérifie maintenant pour l'expédition. Je reste disponible si besoin.`;
      if (lang === "ar") return `تم تأكيد طلبك بنجاح، شكراً ${namePrefix}! سيقوم البائع بمراجعته وتجهيزه للشحن. أنا هنا إن احتجت أي شيء آخر.`;
      if (lang === "en") return `Order confirmed, thank you ${namePrefix}! The seller will review and prepare it for delivery. Let me know if you need anything else.`;
      return `Takkdet el commande, yesss! ${namePrefix}3aychek. El vendeur ychoufha taw w yab3athha. Ken t7eb haja okhra, ana houni.`;

    case "saved_address_prompt": {
      const place = [vars?.landmark, vars?.governorate].filter(Boolean).join(", ");
      if (isArDerja) return `نبعثولك على نفس العنوان المسجل (${place}) ولا تحب عنوان جديد؟`;
      if (lang === "fr") return `On livre à votre adresse habituelle (${place}) ou à une nouvelle adresse ?`;
      if (lang === "ar") return `هل نوصل إلى عنوانك السابق (${place}) أم تفضل عنواناً جديداً؟`;
      if (lang === "en") return `Should we deliver to your saved address (${place}) or a new address?`;
      return `Nb3athoulek 3la nafs el adresse mte3ek (${place}) walla adresse jdida?`;
    }

    case "size_buttons_prompt":
      if (isArDerja) return "اختار المقاس المتوفر بنقرة وحدة:";
      if (lang === "fr") return "Choisissez votre taille disponible en un clic :";
      if (lang === "ar") return "اختر المقاس المتوفر بنقرة واحدة:";
      if (lang === "en") return "Tap an in-stock size below:";
      return "A5tar el taille el mawjouda fisa3:";
  }
}

export function formatFreeDeliveryHint(nudge: FreeDeliveryNudge): string {
  const remaining = formatMillimesForChat(nudge.remainingMillimes);
  const threshold = formatMillimesForChat(nudge.thresholdMillimes);
  if (nudge.suggestedAddon) {
    return `FREE DELIVERY NUDGE (verified): Free delivery starts at ${threshold} (only ${remaining} away!). Optional in-stock add-on: ${nudge.suggestedAddon.name} (${formatMillimesForChat(nudge.suggestedAddon.priceMillimes)}). Mention casually only if helpful, never pushy.`;
  }
  return `FREE DELIVERY NUDGE (verified): Free delivery starts at ${threshold} (only ${remaining} away!). Mention casually if helpful.`;
}

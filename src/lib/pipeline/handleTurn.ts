import { embedImages } from "@/lib/ai/embeddings";
import type { SamBox } from "@/lib/ai/sam";
import { withAiMerchantContext } from "@/lib/ai/trace";
import { channelAdapter } from "@/lib/channels";
import { DERJA_GLOSSARY, detectAssistanceIntent, normalizeTunisianPhone, parseMoneyMillimes, parseOrderChange } from "@/lib/domain/derja";
import { applyDraftChange, buildChangeConfirmation, type ChangeRequest } from "@/lib/domain/draft";
import { landmarkMatchesAny } from "@/lib/domain/landmarks";
import { EMPTY_NEGOTIATION, nextNegotiationStep, parseNegotiationState } from "@/lib/domain/negotiation";
import { firewallChecked, formatMillimesForChat } from "@/lib/domain/pricing";
import { businessProfile, isBusinessType } from "@/lib/domain/business";
import { captureOptionAnswer, optionAskHint, optionAskText } from "@/lib/domain/catalog-options";
import { buyerLanguageOf, buyerScriptOf, detectTextScript, resolveBuyerLanguage } from "@/lib/domain/language";
import { nextAction, nextAskBundle, nextDraftAction } from "@/lib/domain/slots";
import { ensureProductPolicy } from "@/lib/pipeline/product-policy";
import { runProTurn } from "@/lib/pro/turn";
import { isProCategory } from "@/lib/pro/types";
import { transcribe } from "@/lib/ai/asr";
import { createAdminClient } from "@/lib/supabase/admin";
import { findConfirmedAddress, resolveAndSendPin, sendManualPinLink, sendPinForCandidate } from "./address";
import { logEvent } from "./events";
import { detectManualPinRequest } from "./location-ai";
import {
  DEFAULT_AI_CONTROLS,
  resolveControlledReplyLanguage,
  type WorkspaceAiControls,
} from "@/lib/context/ai-controls";
import {
  buildHonestUnknownReply,
  recordKnowledgeGap,
  resolveKnowledgeGap,
  type DetectedKnowledgeGap,
} from "@/lib/context/knowledge-gaps";
import {
  loadEcommerceKnowledgePacket,
  loadRecentConversationHistory,
  matchCatalogProductDirect,
} from "@/lib/context/workspace-context";
import {
  buildInStockOptionButtons,
  computeFreeDeliveryNudge,
  detectBuyerHesitation,
  formatFreeDeliveryHint,
  isExplicitBuyerAkked,
  isExplicitBuyerBeddel,
  localizedCheckoutText,
} from "@/lib/domain/conversion";
import { createOrderFromAkked, handleBeddel, persistEnteredBuyer, sendSummary } from "./order";
import {
  assistanceReply,
  phraseNegotiationReply,
  phraseSellerReply,
  validateSellerCandidateReply,
  type SellerReplyFacts,
} from "./phrasing";
import { loadBusinessContext } from "./business";
import { asrBias, bindBuyerLanguage, bindBuyerScript, bindSellerVoice, clearSellerVoice, loadSellerVoice } from "./seller-voice";
import { parseDispatchReconfirm, parseDispatchReconfirmReply } from "@/lib/domain/reconfirm";
import { applyDispatchReconfirmReply } from "./reconfirm";
import {
  applyDeterministicFallbacks,
  fastPathUnderstanding,
  understand,
  understandAndReply,
  type Understanding,
} from "./understand";
import {
  catalogPhotoPath,
  matchByDescription,
  matchProduct,
  parseChoice,
  resolvePointSelection,
  resolveScreenshot,
  uploadPng,
  type MatchCandidate,
  type MatchResult,
} from "./vision";

/** Text turns start almost immediately. Media keeps a short window so a photo and a voice note still land in one turn. */
export function burstDelayMs(kind: "text" | "image" | "audio" | "button"): number {
  return kind === "text" || kind === "button" ? 280 : 900;
}

const DEBOUNCE_MS = 280;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const running = new Set<string>();
const pendingRerun = new Set<string>();

/**
 * Schedules a turn for a conversation. A short debounce still coalesces a
 * burst, and single-flight so turns never overlap.
 */
export function scheduleTurn(conversationId: string): void {
  const existing = timers.get(conversationId);
  if (existing) clearTimeout(existing);
  timers.set(
    conversationId,
    setTimeout(() => {
      timers.delete(conversationId);
      void runTurn(conversationId).catch((err) => {
        console.error(`[handleTurn] ${conversationId}:`, err);
      });
    }, DEBOUNCE_MS),
  );
}

interface MessageRow {
  id: string;
  kind: string;
  body: string | null;
  media_path: string | null;
  created_at: string;
}

function mergeSlots(current: Record<string, unknown>, u: Understanding, hadNewImage = false): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  if (hadNewImage) {
    // Reset image-specific hints when a new photo is sent, while keeping order slots (size, address, phone).
    delete next.spatialHint;
  }
  const set = (key: string, value: unknown) => {
    if (value !== null && value !== undefined && value !== "") next[key] = value;
  };
  set("productDescriptionEn", u.productDescriptionEn);
  set("samNounPhrase", u.samNounPhrase);
  set("spatialHint", u.spatialHint);
  set("size", u.size);
  set("color", u.color);
  set("quantity", u.quantity);
  set("customerName", u.customerName);
  set("governorate", u.governorate);
  set("delegation", u.delegation);
  set("floor", u.floor);
  set("driverNote", u.driverNote);
  if (u.phone) {
    const phone = normalizeTunisianPhone(u.phone);
    if (phone) next.phone = phone;
  }
  if (u.landmarks.length) next.landmarks = u.landmarks;
  if (u.counterOfferMillimes !== null) next.counterOfferMillimes = u.counterOfferMillimes;
  if (u.discountAskPercent !== null) next.discountAskPercent = u.discountAskPercent;
  next.primaryIntent = u.primaryIntent;
  return next;
}

/** Reply language for this conversation: the buyer's, else Derja. */
function langOf(slots: Record<string, unknown>): "derja" | "ar" | "fr" | "en" {
  return buyerLanguageOf(slots) ?? "derja";
}

function scriptOf(slots: Record<string, unknown>): "arabic" | "latin" | null {
  return buyerScriptOf(slots);
}

function isArabicDerja(slots: Record<string, unknown>): boolean {
  return langOf(slots) === "derja" && scriptOf(slots) === "arabic";
}

/** What the shop sells, as stored on the slots at turn start. Legacy slots
 * without a stored type keep the historic clothing-size wording. */
function businessOf(slots: Record<string, unknown>) {
  if (typeof slots.businessType !== "string") return businessProfile("clothing");
  return businessProfile(isBusinessType(slots.businessType) ? slots.businessType : "general");
}

/** Spark size instruction for this vertical (null keeps the clothing default). */
function sizeAskFor(slots: Record<string, unknown>): string | null {
  const profile = businessOf(slots);
  if (profile.sizeKind === "shoe") return "Ask for their shoe size / pointure (38, 39, 40, 41, 42). Do not ask for a clothing size.";
  if (profile.sizeKind === "none") return "Do not ask for a size. Ask only for the next missing detail.";
  return null;
}

/**
 * Deterministic fallback reply that warmly confirms what was understood
 * (in the buyer's language, never raw English embedding prompts) and asks
 * for the next bundled piece of information. No prices are stated here.
 */
export function buildAck(
  slots: Record<string, unknown>,
  hadImage: boolean,
  hadAudio: boolean,
): string {
  const lang = langOf(slots);
  if (isArabicDerja(slots)) {
    const notedAr: string[] = [];
    if (typeof slots.matchedProductName === "string" && slots.matchedProductName.trim()) notedAr.push(slots.matchedProductName);
    if (typeof slots.size === "string" && slots.size.trim()) notedAr.push(`مقاس ${slots.size as string}`);
    if (typeof slots.customerName === "string" && slots.customerName.trim()) notedAr.push(slots.customerName);
    if (typeof slots.quantity === "number" && (slots.quantity as number) > 1) notedAr.push(`x${slots.quantity as number}`);
    if (typeof slots.governorate === "string" && slots.governorate.trim()) notedAr.push(`في ${slots.governorate as string}`);
    const partsAr: string[] = [];
    if (hadAudio) partsAr.push("سمعت الفوكال متاعك.");
    if (hadImage) partsAr.push("وصلتني التصويرة.");
    if (notedAr.length) partsAr.push(`مريقل، سجلتلك ${notedAr.join("، ")}.`);
    const hasProductAr =
      typeof slots.matchedProductId === "string" ||
      typeof slots.matchedProductName === "string" ||
      typeof slots.productDescriptionEn === "string" ||
      typeof slots.samNounPhrase === "string" ||
      hadImage;
    const intentAr = typeof slots.primaryIntent === "string" ? (slots.primaryIntent as string) : "other";
    if (!hasProductAr && intentAr === "greeting") {
      partsAr.push("أهلا وسهلا! أنا معاك. ابعثلي تصويرة المنتج اللي تحب عليه، وإلا قولي شنوة تحب تشري.");
    } else if (!hasProductAr) {
      partsAr.push("مرحبا بيك! شنوة المنتج اللي تحب عليه؟ ابعثلي تصويرتو وإلا أوصفهولي.");
    } else {
      partsAr.push(nextQuestion({ ...slots, matchedProductId: slots.matchedProductId ?? "pending" }));
    }
    return partsAr.join(" ");
  }
  const sizeWord = businessOf(slots).sizeWord ?? (lang === "en" ? "size" : lang === "ar" ? "مقاس" : "taille");
  const noted: string[] = [];
  if (typeof slots.matchedProductName === "string" && slots.matchedProductName.trim()) {
    noted.push(slots.matchedProductName);
  }
  if (typeof slots.size === "string" && slots.size.trim()) noted.push(`${sizeWord} ${slots.size as string}`);
  if (typeof slots.customerName === "string" && slots.customerName.trim()) noted.push(slots.customerName);
  if (typeof slots.quantity === "number" && (slots.quantity as number) > 1) noted.push(`x${slots.quantity as number}`);
  if (typeof slots.governorate === "string" && slots.governorate.trim()) {
    noted.push(lang === "fr" ? `à ${slots.governorate as string}` : lang === "en" ? `in ${slots.governorate as string}` : lang === "ar" ? `في ${slots.governorate as string}` : `fi ${slots.governorate as string}`);
  }

  const parts: string[] = [];
  if (hadAudio) {
    parts.push(lang === "fr" ? "J'ai bien reçu votre vocal." : lang === "en" ? "I got your voice note." : lang === "ar" ? "وصلني التسجيل الصوتي." : "Sma3t el vocal mte3ek.");
  }
  if (hadImage) {
    parts.push(lang === "fr" ? "J'ai bien reçu la photo." : lang === "en" ? "I got the photo." : lang === "ar" ? "وصلتني الصورة." : "Wesletni el taswira.");
  }
  if (noted.length) {
    parts.push(
      lang === "fr"
        ? `C'est noté : ${noted.join(", ")}.`
        : lang === "en"
          ? `Noted: ${noted.join(", ")}.`
          : lang === "ar"
            ? `تم، سجلت لك ${noted.join(", ")}.`
            : `Mrigel, sajaltlek ${noted.join(", ")}.`,
    );
  }

  const hasProduct =
    typeof slots.matchedProductId === "string" ||
    typeof slots.matchedProductName === "string" ||
    typeof slots.productDescriptionEn === "string" ||
    typeof slots.samNounPhrase === "string" ||
    hadImage;
  const intent = typeof slots.primaryIntent === "string" ? (slots.primaryIntent as string) : "other";

  let next: string;
  if (!hasProduct && intent === "greeting") {
    next =
      lang === "fr"
        ? "Bonjour et bienvenue ! Je suis avec vous. Envoyez-moi une photo du produit qui vous plaît, ou dites-moi ce que vous cherchez."
        : lang === "en"
          ? "Hello and welcome! I'm with you. Send me a photo of the product you like, or tell me what you're looking for."
          : lang === "ar"
            ? "أهلا وسهلا! أنا معك. ابعث صورة المنتج الذي يعجبك، أو قل لي ما الذي تبحث عنه."
            : "Ahla w sahla! Ana m3ak. Ab3atli taswirt el produit elli t7eb alih, walla 9olli chnowa t7eb techri.";
  } else if (!hasProduct) {
    next =
      lang === "fr"
        ? "Bienvenue ! Quel produit cherchez-vous ? Envoyez-moi une photo ou décrivez-le."
        : lang === "en"
          ? "Welcome! Which product are you looking for? Send me a photo or describe it."
          : lang === "ar"
            ? "مرحبا! ما هو المنتج الذي تبحث عنه؟ ابعث صورة أو اوصفه."
            : "Marhba bik! Chnowa el produit elli t7eb alih? Ab3atli taswirt el produit walla ousifhouli.";
  } else {
    next = nextQuestion({ ...slots, matchedProductId: slots.matchedProductId ?? "pending" });
  }
  parts.push(next);
  return parts.join(" ");
}

// ------------------------------------------------------------- Day 3 vision

interface PendingOption {
  label: string;
  productId?: string;
  name?: string;
  cropPath?: string | null;
  sourcePath?: string | null;
  box?: SamBox;
  cropMediaPath?: string;
}

interface PendingChoice {
  kind: "crop" | "product";
  imageMediaPath?: string | null;
  samNounPhrase?: string | null;
  options: PendingOption[];
}

function readPendingChoice(slots: Record<string, unknown>): PendingChoice | null {
  const raw = slots.pendingChoice as PendingChoice | undefined;
  if (!raw || (raw.kind !== "crop" && raw.kind !== "product") || !Array.isArray(raw.options)) return null;
  if (raw.options.length === 0) return null;
  return raw;
}

function buttonTitle(index: number, name?: string): string {
  return `${index + 1} · ${name ?? "Produit"}`.slice(0, 20);
}

/**
 * Answer price and availability without starting checkout. The next order
 * turn can still use the matched product and any size already provided.
 */
export function buildPriceReply(
  name: string,
  priceMillimes: number,
  slots: Record<string, unknown>,
  stock?: number,
): string {
  const lang = langOf(slots);
  const price = formatMillimesForChat(priceMillimes);
  if (isArabicDerja(slots)) {
    const outAr = stock !== undefined && stock <= 0;
    const headAr = outAr ? `${name} سعره ${price}، أما كمل في الستوك توا.` : `${name} سعره ${price}.`;
    return headAr;
  }
  const out = stock !== undefined && stock <= 0;
  const head =
    lang === "fr"
      ? out
        ? `Le ${name} coûte ${price}, mais il est en rupture de stock.`
        : `Le ${name} coûte ${price}.`
      : lang === "en"
        ? out
          ? `The ${name} costs ${price}, but it's out of stock right now.`
          : `The ${name} costs ${price}.`
        : lang === "ar"
          ? out
            ? `${name} سعره ${price}، لكنه نفد من المخزون الآن.`
            : `${name} سعره ${price}.`
          : out
            ? `El ${name} soumou ${price}, amma howa kemmel fel stock taw.`
            : `El ${name} soumou ${price}.`;
  return head;
}

export function buildStockReply(name: string, stock: number, slots: Record<string, unknown>): string {
  if (isArabicDerja(slots)) {
    if (stock > 0) {
      return `إي، ${name} موجود في الستوك.`;
    }
    const alternativeAr = typeof slots.alternativeProductName === "string" ? slots.alternativeProductName : null;
    return alternativeAr
      ? `سامحني، ${name} كمل في الستوك. أما ${alternativeAr} موجود، تحب تشوف؟`
      : `سامحني، ${name} كمل في الستوك توا.`;
  }
  const lang = langOf(slots);
  if (stock > 0) {
    const head =
      lang === "fr"
        ? `Oui, le ${name} est en stock.`
        : lang === "en"
          ? `Yes, the ${name} is in stock.`
          : lang === "ar"
            ? `نعم، ${name} متوفر في المخزون.`
            : `Ay, el ${name} mawjoud fel stock.`;
    return head;
  }
  const alternative = typeof slots.alternativeProductName === "string" ? slots.alternativeProductName : null;
  if (lang === "fr") {
    return alternative
      ? `Désolé, le ${name} est en rupture de stock. Mais le ${alternative} est disponible, vous voulez le voir ?`
      : `Désolé, le ${name} est en rupture de stock.`;
  }
  if (lang === "en") {
    return alternative
      ? `Sorry, the ${name} is out of stock. But the ${alternative} is available, would you like to see it?`
      : `Sorry, the ${name} is out of stock right now.`;
  }
  if (lang === "ar") {
    return alternative
      ? `آسف، ${name} نفد من المخزون. لكن ${alternative} متوفر، هل تريد رؤيته؟`
      : `آسف، ${name} نفد من المخزون الآن.`;
  }
  return alternative
    ? `Samahni, el ${name} kemmel fel stock. Amma el ${alternative} mawjoud, t7eb tchoufou?`
    : `Samahni, el ${name} kemmel fel stock taw.`;
}

function isProductQuestion(slots: Record<string, unknown>) {
  return slots.primaryIntent === "ask_price" || slots.primaryIntent === "ask_stock";
}

export function matchedText(name: string, slots: Record<string, unknown>, priceMillimes?: number, stock?: number): string {
  if (slots.primaryIntent === "ask_stock" && stock !== undefined) return buildStockReply(name, stock, slots);
  // A price question in the same turn as the match gets its answer first.
  if (slots.primaryIntent === "ask_price" && priceMillimes !== undefined) {
    return buildPriceReply(name, priceMillimes, slots, stock);
  }
  const lang = langOf(slots);
  if (isArabicDerja(slots)) {
    const pricePartAr = priceMillimes !== undefined ? ` (${formatMillimesForChat(priceMillimes)})` : "";
    const notedAr: string[] = [];
    if (typeof slots.size === "string" && slots.size.trim()) notedAr.push(`مقاس ${slots.size}`);
    if (typeof slots.quantity === "number" && (slots.quantity as number) > 1) notedAr.push(`x${slots.quantity as number}`);
    if (typeof slots.governorate === "string" && slots.governorate.trim()) notedAr.push(`في ${slots.governorate}`);
    const notedPartAr = notedAr.length > 0 ? ` سجلتلك ${notedAr.join("، ")} مريقل!` : "";
    return `ياس، لقيتو! هذا هو ${name}${pricePartAr}.${notedPartAr} ${nextQuestion({ ...slots, matchedProductId: slots.matchedProductId ?? "matched" })}`;
  }
  const sizeWord = businessOf(slots).sizeWord ?? (lang === "en" ? "size" : lang === "ar" ? "مقاس" : "taille");
  const pricePart = priceMillimes !== undefined ? ` (${formatMillimesForChat(priceMillimes)})` : "";
  const noted: string[] = [];
  if (typeof slots.size === "string" && slots.size.trim()) noted.push(`${sizeWord} ${slots.size}`);
  if (typeof slots.quantity === "number" && (slots.quantity as number) > 1) noted.push(`x${slots.quantity as number}`);
  if (typeof slots.governorate === "string" && slots.governorate.trim()) {
    noted.push(lang === "fr" ? `à ${slots.governorate}` : lang === "en" ? `in ${slots.governorate}` : lang === "ar" ? `في ${slots.governorate}` : `fi ${slots.governorate}`);
  }
  const notedPart =
    noted.length > 0
      ? lang === "fr"
        ? ` J'ai noté ${noted.join(", ")} !`
        : lang === "en"
          ? ` Noted ${noted.join(", ")}!`
          : lang === "ar"
            ? ` سجلت لك ${noted.join(", ")}!`
            : ` Sajaltlek ${noted.join(", ")} mrigel!`
      : "";

  const base =
    lang === "fr"
      ? `Super, je l'ai trouvé ! C'est le ${name}${pricePart}.${notedPart}`
      : lang === "en"
        ? `Great, found it! This is the ${name}${pricePart}.${notedPart}`
        : lang === "ar"
          ? `وجدته! هذا هو ${name}${pricePart}.${notedPart}`
          : `Yesss, l9itou! Hedha el ${name}${pricePart}.${notedPart}`;
  return `${base} ${nextQuestion({ ...slots, matchedProductId: slots.matchedProductId ?? "matched" })}`;
}

/** Compact draft snapshot for the model prompt: no ids or timestamps, so cassette keys stay stable. */
export function draftContext(slots: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  if (typeof slots.matchedProductName === "string") parts.push(`product=${slots.matchedProductName}`);
  if (typeof slots.size === "string") parts.push(`size=${slots.size}`);
  if (typeof slots.color === "string") parts.push(`color=${slots.color}`);
  if (typeof slots.quantity === "number") parts.push(`qty=${slots.quantity}`);
  if (typeof slots.governorate === "string") parts.push(`governorate=${slots.governorate}`);
  if (slots.summaryPending === true) parts.push("summaryPending=1");
  const items = slots.items;
  if (Array.isArray(items) && items.length > 1) parts.push(`items=${items.length}`);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

/**
 * The one bundled question the seller asks next, in the buyer's language and
 * the shop's own words. Amounts never appear here. Name + phone ride in a
 * single message; governorate + landmark already do.
 */
export function nextQuestion(slots: Record<string, unknown>): string {
  if (isArabicDerja(slots)) {
    const bundleAr = nextAskBundle(slots);
    const actionAr = bundleAr[0] ?? nextDraftAction(slots);
    const govAr = typeof slots.governorate === "string" ? slots.governorate : "";
    if (actionAr === "need_size") {
      const stockoutAr = slots.optionStockout === true ? "التركيبة هذه ما عادش في الستوك. " : "";
      const profileAr = businessOf(slots);
      if (profileAr.sizeKind === "shoe") return `${stockoutAr}مريقل! شنوة القياس متاع الصباط؟ (38، 39، 40، 41، 42)`;
      if (profileAr.sizeKind === "clothing") return `${stockoutAr}مريقل! شنوة المقاس متاعك؟ (S، M، L، XL)`;
      return `${stockoutAr}مريقل! شنوة الخيار اللي تحبو؟`;
    }
    if (actionAr === "need_name" && bundleAr.includes("need_phone")) {
      return "مريقل! شنوة اسمك ورقم التليفون متاعك، عيشك؟ (ابعثهم في رسالة وحدة)";
    }
    if (actionAr === "need_name") return "شنوة اسمك، عيشك؟";
    if (actionAr === "need_phone") return "شنوة رقم التليفون متاعك، عيشك؟";
    if (actionAr === "need_governorate") {
      return "وين تسكن؟ عطيني الولاية وأقرب معلم لدارك (صيدلية، قهوة، جامع...).";
    }
    if (actionAr === "need_landmark") {
      return `عطيني برك أقرب معلم لدارك في ${govAr} (صيدلية، قهوة، جامع، مدرسة...) باش نبعثلك الرابط.`;
    }
    if (actionAr === "need_product") {
      return "شنوة المنتج اللي تحب عليه؟ ابعثلي تصويرة المنتج وإلا أوصفهولي.";
    }
    return "نكملو الطلب؟";
  }
  const lang = langOf(slots);
  const profile = businessOf(slots);
  const bundle = nextAskBundle(slots);
  const action = bundle[0] ?? nextDraftAction(slots);
  if (action === "need_size") {
    const stockout =
      slots.optionStockout === true
        ? lang === "fr"
          ? "Cette combinaison n'est plus en stock. "
          : lang === "en"
            ? "That combination is out of stock. "
            : lang === "ar"
              ? "هذا الخيار نفد من المخزون. "
              : "El combinaison hedhi ma3adhech fel stock. "
        : "";
    const optionText = optionAskText(slots, lang);
    if (optionText) return `${stockout}${optionText}`;
    if (profile.sizeKind === "shoe") {
      return `${stockout}${lang === "fr"
        ? "Parfait ! Quelle est votre pointure ? (38, 39, 40, 41, 42)"
        : lang === "en"
          ? "Great! What is your shoe size? (38, 39, 40, 41, 42)"
          : lang === "ar"
            ? "تمام! ما هو مقاس حذائك؟ (38، 39، 40، 41، 42)"
            : "Behi! Chnowa el pointure mte3ek? (38, 39, 40, 41, 42)"
        }`;
    }
    if (profile.sizeKind === "clothing") {
      return `${stockout}${lang === "fr"
        ? "Parfait ! Quelle est votre taille ? (S, M, L, XL)"
        : lang === "en"
          ? "Great! What size do you need? (S, M, L, XL)"
          : lang === "ar"
            ? "تمام! ما هو مقاسك؟ (S, M, L, XL)"
            : "Behi! Chnowa el taille mte3ek? (S, M, L, XL)"
        }`;
    }
    return `${stockout}${lang === "fr"
      ? "Parfait ! Quelle option souhaitez-vous ?"
      : lang === "en"
        ? "Great! Which option would you like?"
        : lang === "ar"
          ? "تمام! ما هو الخيار الذي تريده؟"
          : "Behi! Chnowa el ikhtiyar elli t7ebou?"
      }`;
  }
  if (action === "need_name" && bundle.includes("need_phone")) {
    return lang === "fr"
      ? "Parfait ! Quel est votre nom et votre numéro de téléphone, s'il vous plaît ? (en un seul message)"
      : lang === "en"
        ? "Great! What is your name and phone number, please? (in one message)"
        : lang === "ar"
          ? "تمام! ما اسمك ورقم هاتفك، من فضلك؟ (في رسالة واحدة)"
          : "Behi! Chnowa esmek w numero el téléphone mte3ek, 3aychek? (ab3athom fi message wa7da)";
  }
  if (action === "need_name") {
    return lang === "fr"
      ? "Quel est votre nom, s'il vous plaît ?"
      : lang === "en"
        ? "What is your name, please?"
        : lang === "ar"
          ? "ما اسمك، من فضلك؟"
          : "Chnowa esmek, 3aychek?";
  }
  if (action === "need_phone") {
    return lang === "fr"
      ? "Quel est votre numéro de téléphone, s'il vous plaît ?"
      : lang === "en"
        ? "What is your phone number, please?"
        : lang === "ar"
          ? "ما هو رقم هاتفك، من فضلك؟"
          : "Aatini numero el téléphone mte3ek, w nkammlou el commande bel 3ayni.";
  }
  if (action === "need_governorate") {
    return lang === "fr"
      ? "Où habitez-vous ? Donnez-moi le gouvernorat (wilaya) et le repère le plus proche de chez vous (pharmacie, café, mosquée...)."
      : lang === "en"
        ? "Where do you live? Tell me the governorate and the nearest landmark (pharmacy, café, mosque...) to your home."
        : lang === "ar"
          ? "أين تسكن؟ أعطني الولاية وأقرب معلم لدارك (صيدلية، مقهى، مسجد...)."
          : "Win toskon? Aatini el wilaya w a9reb repère (pharmacie, café, mosquée...) lel dar.";
  }
  if (action === "need_landmark") {
    const gov = typeof slots.governorate === "string" ? slots.governorate : "";
    return lang === "fr"
      ? `Donnez-moi seulement le repère le plus proche de chez vous à ${gov} (pharmacie, café, mosquée, école...) pour vous envoyer le pin.`
      : lang === "en"
        ? `Just give me the nearest landmark to your home in ${gov} (pharmacy, café, mosque, school...) so I can send you the pin.`
        : lang === "ar"
          ? `أعطني فقط أقرب معلم لدارك في ${gov} (صيدلية، مقهى، مسجد، مدرسة...) لأبعث لك الرابط.`
          : `Aatini bark a9reb repère (pharmacie, café, mosquée, école...) ba7dha darek fi ${slots.governorate as string} bch nab3athlek el pin.`;
  }
  if (action === "need_product") {
    return lang === "fr"
      ? "Quel produit cherchez-vous ? Envoyez-moi une photo du produit ou décrivez-le."
      : lang === "en"
        ? "Which product are you looking for? Send me a photo of the product or describe it."
        : lang === "ar"
          ? "ما هو المنتج الذي تبحث عنه؟ ابعث صورة المنتج أو اوصفه."
          : "Chnowa el produit elli t7eb alih? Ab3atli taswirt el produit walla ousifhouli.";
  }
  return lang === "fr"
    ? "On continue la commande ?"
    : lang === "en"
      ? "Shall we continue the order?"
      : lang === "ar"
        ? "نكملو الطلب؟"
        : "T7eb nkammlou el commande? Ana mrigel.";
}

async function phraseMatchCaption(
  slots: Record<string, unknown>,
  name: string,
  priceMillimes: number | undefined,
  buyerText: string,
  conversationId: string,
  ctx?: {
    stock: number;
    shopContext?: string;
    conversationHistory?: string;
    allowedExtraMillimes?: number[];
    precomputedReply?: string | null;
    controls?: WorkspaceAiControls;
  },
): Promise<string> {
  const withMatch = {
    ...slots,
    matchedProductId: typeof slots.matchedProductId === "string" ? slots.matchedProductId : "matched",
    matchedProductName: name,
  };
  const stock = slots.optionStockout ? 0 : slots.variantId && typeof slots.variantStock === "number" ? slots.variantStock : ctx?.stock;
  const price = slots.variantId && typeof slots.variantPriceMillimes === "number" ? slots.variantPriceMillimes : priceMillimes;
  const facts: SellerReplyFacts = {
    situation: slots.primaryIntent === "ask_price" ? "price_answer" : slots.primaryIntent === "ask_stock" ? "stock_answer" : "matched",
    buyerText,
    productName: name,
    priceMillimes: price ?? null,
    stock,
    size: typeof slots.size === "string" ? slots.size : null,
    quantity: typeof slots.quantity === "number" ? slots.quantity : null,
    governorate: typeof slots.governorate === "string" ? slots.governorate : null,
    hasPhone: typeof slots.phone === "string",
    hasName: typeof slots.customerName === "string",
    nextAction: nextAction(withMatch),
    askBundle: nextAskBundle(withMatch),
    askHint: optionAskHint(withMatch),
    sizeAsk: sizeAskFor(withMatch),
    shopContext: ctx?.shopContext,
    conversationHistory: ctx?.conversationHistory,
    allowedExtraMillimes: ctx?.allowedExtraMillimes,
    controls: ctx?.controls,
    fallbackText: matchedText(name, withMatch, price, stock),
  };
  if (slots.optionStockout && isProductQuestion(slots)) return nextQuestion(withMatch);
  if (ctx?.precomputedReply) {
    const validated = validateSellerCandidateReply(ctx.precomputedReply, facts);
    if (validated) return validated;
  }
  const phrased = await phraseSellerReply(facts, conversationId);
  return phrased.text;
}

type SupabaseClient = ReturnType<typeof createAdminClient>;

async function downloadBuyerMedia(
  supabase: SupabaseClient,
  mediaPath: string,
): Promise<{ buffer: Buffer; mime: string }> {
  const { data: file, error } = await supabase.storage.from("buyer-media").download(mediaPath);
  if (error || !file) throw new Error(`media download failed: ${error?.message}`);
  const buffer = Buffer.from(await file.arrayBuffer());
  const ext = mediaPath.split(".").pop()?.toLowerCase();
  const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
  return { buffer, mime };
}

export async function runTurn(conversationId: string): Promise<void> {
  if (running.has(conversationId)) {
    pendingRerun.add(conversationId);
    return;
  }
  running.add(conversationId);
  const supabase = createAdminClient();
  try {
    const { data: conversation, error: convError } = await supabase
      .from("conversations")
      .select("id, merchant_id, customer_id, slots, negotiation, ai_paused, updated_at")
      .eq("id", conversationId)
      .single();
    if (convError || !conversation) throw new Error(`conversation not found: ${convError?.message}`);
    const merchantId = conversation.merchant_id as string;
    await withAiMerchantContext(merchantId, async () => {
      // Seller voice, workspace mode check, and burst fetch are independent: run them together.
      const [sellerVoice, merchantModeRes, messagesResult] = await Promise.all([
        loadSellerVoice(supabase, merchantId),
        (async () => {
          const rich = await supabase
            .from("merchants")
            .select("name, workspace_mode, pro_category, account_status, ai_suspended")
            .eq("id", merchantId)
            .maybeSingle();
          return rich;
        })().catch(() => ({ data: null })),
        supabase
          .from("messages")
          .select("id, kind, body, media_path, created_at")
          .eq("conversation_id", conversationId)
          .eq("direction", "in")
          .gt("created_at", conversation.updated_at)
          .order("created_at", { ascending: true }),
      ]);
      const merchantMeta = (merchantModeRes?.data ?? null) as {
        name?: unknown;
        workspace_mode?: unknown;
        pro_category?: unknown;
        account_status?: unknown;
        ai_suspended?: unknown;
      } | null;
      if (!merchantMeta) throw new Error("Cannot verify workspace access");
      const stopped = merchantMeta.account_status === "suspended" || merchantMeta.ai_suspended === true;
      if (stopped && !(merchantMeta.workspace_mode === "pro" && merchantMeta.pro_category === "doctor")) {
        await logEvent(conversationId, "turn.blocked_by_admin", {
          reason: merchantMeta.account_status === "suspended" ? "account_suspended" : "ai_suspended",
        });
        const lastMsg = (messagesResult.data as MessageRow[] | null)?.at(-1);
        if (lastMsg?.created_at) {
          await supabase.from("conversations").update({ updated_at: lastMsg.created_at }).eq("id", conversationId);
        }
        return;
      }
      if (merchantMeta?.workspace_mode === "pro") {
        const { data: proMessages, error: proMsgError } = messagesResult;
        if (proMsgError) throw new Error(`messages fetch failed: ${proMsgError.message}`);
        await runProTurn(conversationId, {
          safetyOnly: stopped,
          supabase,
          conversation: conversation as {
            id: string;
            merchant_id: string;
            customer_id: string | null;
            slots: Record<string, unknown> | null;
            negotiation: Record<string, unknown> | null;
            ai_paused: boolean | null;
            updated_at: string;
          },
          messages: (proMessages ?? []) as MessageRow[],
          proCategory: isProCategory(merchantMeta.pro_category) ? merchantMeta.pro_category : null,
          merchantName: typeof merchantMeta.name === "string" ? merchantMeta.name : undefined,
        });
        return;
      }
      bindSellerVoice(conversationId, sellerVoice);
      const { data: messages, error: msgError } = messagesResult;
      if (msgError) throw new Error(`messages fetch failed: ${msgError.message}`);
      const burst = (messages ?? []) as MessageRow[];
      if (burst.length === 0) return;

      let burstCursor = burst[burst.length - 1].created_at;
      await logEvent(conversationId, "turn.start", { burstSize: burst.length });

      // Akked / Beddel are deterministic buyer decisions on a pending summary:
      // intercepted before any model call, so prompt injection in the same
      // burst can never reach the order write. Only the policy engine writes.
      {
        const currentSlots = (conversation.slots ?? {}) as Record<string, unknown>;
        const rawText = burst
          .map((m) => m.body ?? "")
          .join(" ")
          .trim();
        const isAkked = currentSlots.summaryPending === true && isExplicitBuyerAkked(rawText);
        const isBeddel = currentSlots.summaryPending === true && isExplicitBuyerBeddel(rawText);
        if (isAkked || isBeddel) {
          if (isAkked) {
            const result = await createOrderFromAkked(supabase, conversationId);
            if (!result.ok) {
              await channelAdapter.sendText(
                conversationId,
                "Mazzel na9es ma3loumet bch nakked el commande. Rja3 chouf el récap w akked marra o5ra.",
              );
              await logEvent(conversationId, "order.akked_rejected", { reason: result.reason });
            }
          } else {
            await handleBeddel(supabase, conversationId);
          }
          await supabase.from("conversations").update({ updated_at: burstCursor }).eq("id", conversationId);
          return;
        }

        // 1-tap Returning Buyer Saved Address confirmation (deterministic before any LLM call)
        const pendingSavedAddr = currentSlots.pendingSavedAddress as
          | { id: string; landmark: string | null; governorate: string | null }
          | undefined;
        if (pendingSavedAddr?.id && rawText) {
          const lowerRaw = rawText.toLowerCase();
          const wantsSame = /^(?:1|m[eê]me\s+adresse|same\s+address|nafs\s+el\s+adresse|نفس\s+العنوان|oui|ey|ay|yes)$/i.test(
            lowerRaw.replace(/[.!؟?]+$/g, "").trim(),
          );
          const wantsNew = /^(?:2|nouvelle\s+adresse|new\s+address|adresse\s+jdida|عنوان\s+جديد)$/i.test(
            lowerRaw.replace(/[.!؟?]+$/g, "").trim(),
          );
          if (wantsSame) {
            const updatedSlots: Record<string, unknown> = {
              ...currentSlots,
              confirmedAddressId: pendingSavedAddr.id,
              pinReused: true,
              ...(pendingSavedAddr.governorate ? { governorate: pendingSavedAddr.governorate } : {}),
              ...(pendingSavedAddr.landmark ? { landmarks: [{ name: pendingSavedAddr.landmark, relation: "near" }] } : {}),
            };
            delete updatedSlots.pendingSavedAddress;
            await supabase
              .from("conversations")
              .update({ slots: updatedSlots, updated_at: burstCursor })
              .eq("id", conversationId);
            await logEvent(conversationId, "address.pin_reused", {
              addressId: pendingSavedAddr.id,
              source: "returning_quick_button",
            });
            await sendSummary(supabase, conversationId);
            return;
          }
          if (wantsNew) {
            const updatedSlots: Record<string, unknown> = {
              ...currentSlots,
              savedAddressDeclined: true,
            };
            delete updatedSlots.pendingSavedAddress;
            await supabase
              .from("conversations")
              .update({ slots: updatedSlots, updated_at: burstCursor })
              .eq("id", conversationId);
            await channelAdapter.sendText(conversationId, nextQuestion(updatedSlots));
            return;
          }
        }
      }

      // Pre-dispatch reconfirmation answer: deterministic intercept before any
      // model call, same trust boundary as Akked/Beddel above.
      {
        const currentSlots = (conversation.slots ?? {}) as Record<string, unknown>;
        const pending = parseDispatchReconfirm(currentSlots);
        if (pending?.status === "pending") {
          const rawText = burst.map((m) => m.body ?? "").join(" ").trim();
          const answer = parseDispatchReconfirmReply(rawText);
          if (answer) {
            await applyDispatchReconfirmReply(supabase, conversationId, currentSlots, answer);
            await supabase.from("conversations").update({ updated_at: burstCursor }).eq("id", conversationId);
            return;
          }
        }
      }

      if (conversation.ai_paused) {
        await logEvent(conversationId, "turn.skipped", { reason: "ai_paused (seller has taken over)" });
        await supabase.from("conversations").update({ updated_at: burstCursor }).eq("id", conversationId);
        return;
      }

      // Keywords for ASR biasing: catalog names/categories for this merchant.
      const { data: products } = await supabase
        .from("products")
        .select("name, category_phrase, product_type")
        .eq("merchant_id", merchantId)
        .limit(50);
      const keywords = [
        ...new Set([
          ...(products ?? []).flatMap((p) => [p.name, p.category_phrase]),
          // Tunisian commerce/location vocabulary biases ASR toward Derja
          // words it would otherwise hear as MSA or French.
          ...Object.keys(DERJA_GLOSSARY),
          "taille",
          "pointure",
          "livraison",
          "commande",
          "pharmacie",
          "café",
          "mosquée",
          "école",
          "wilaya",
        ]),
      ].slice(0, 100);
      const productTypes = [
        ...new Set(
          (products ?? []).flatMap((p) => {
            const row = p as { product_type?: unknown; category_phrase?: unknown };
            return [row.product_type, row.category_phrase].filter(
              (v): v is string => typeof v === "string" && Boolean(v.trim()),
            );
          }),
        ),
      ];
      // What the shop sells (seller-confirmed, catalog-suggested) for this turn.
      const business = await loadBusinessContext(supabase, merchantId, productTypes);
      const activeControls = sellerVoice.controls ?? DEFAULT_AI_CONTROLS;
      const priorSlots = (conversation.slots ?? {}) as Record<string, unknown>;
      const asrLanguage = resolveControlledReplyLanguage({
        controls: activeControls,
        priorLanguage: buyerLanguageOf(priorSlots),
      }).language;

      const textParts: string[] = [];
      const imageDataUrls: string[] = [];
      let firstImage: { buffer: Buffer; mime: string; mediaPath: string } | null = null;
      let imageCount = 0;
      let hadAudio = false;
      for (const message of burst) {
        if (message.kind === "audio" && message.media_path) {
          hadAudio = true;
          const { data: file, error: dlError } = await supabase.storage
            .from("buyer-media")
            .download(message.media_path);
          if (dlError || !file) throw new Error(`audio download failed: ${dlError?.message}`);
          const wav = Buffer.from(await file.arrayBuffer());
          const transcript = await transcribe({
            wav,
            keywords,
            conversationId,
            languageBias: asrBias(asrLanguage),
          });
          textParts.push(transcript);
          await logEvent(conversationId, "asr.transcript", { transcript });
        } else if (message.kind === "image") {
          imageCount++;
          if (message.body) textParts.push(message.body); // image caption counts as buyer text
          if (message.media_path) {
            const { buffer, mime } = await downloadBuyerMedia(supabase, message.media_path);
            if (!firstImage) firstImage = { buffer, mime, mediaPath: message.media_path };
            if (imageDataUrls.length < 2) {
              imageDataUrls.push(`data:${mime};base64,${buffer.toString("base64")}`);
            }
          }
        } else if (message.body) {
          textParts.push(message.body);
        }
      }

      const combinedText = textParts.join("\n").trim();
      if (!combinedText && imageCount === 0) {
        await supabase.from("conversations").update({ updated_at: burstCursor }).eq("id", conversationId);
        return;
      }

      const currentSlots = (conversation.slots ?? {}) as Record<string, unknown>;
      const [ecommerceKnowledge, conversationHistory] = await Promise.all([
        loadEcommerceKnowledgePacket(supabase, merchantId),
        loadRecentConversationHistory(supabase, conversationId, { beforeIso: burst[0]?.created_at, limit: 10 }),
      ]);

      const pendingBeforeUnderstand = readPendingChoice(currentSlots);
      const pendingLmBeforeUnderstand = Array.isArray(currentSlots.pendingLandmarkChoice)
        ? currentSlots.pendingLandmarkChoice
        : null;
      const isButtonChoiceTap =
        imageCount === 0 &&
        /^\s*\d{1,2}(?:\s*·\s*.+)?\s*$/.test(combinedText) &&
        Boolean(pendingBeforeUnderstand || (pendingLmBeforeUnderstand && pendingLmBeforeUnderstand.length > 0));

      const expectingSize =
        business.profile.extractSize &&
        typeof currentSlots.size !== "string" &&
        (Boolean(currentSlots.matchedProductId) || imageCount > 0 || Boolean(pendingBeforeUnderstand));

      const fast =
        imageCount === 0 && !hadAudio && !isButtonChoiceTap
          ? fastPathUnderstanding(combinedText, expectingSize)
          : null;

      const previewDetectedLanguage = resolveBuyerLanguage(currentSlots.buyerLanguage, combinedText, {
        fromAudio: hadAudio,
      });
      const previewDetectedScript = detectTextScript(combinedText);
      const previewResolved = resolveControlledReplyLanguage({
        controls: activeControls,
        detectedLanguage: previewDetectedLanguage,
        priorLanguage: buyerLanguageOf(currentSlots),
        detectedScript: previewDetectedScript,
        priorScript: buyerScriptOf(currentSlots),
      });
      const previewLanguage = previewResolved.language;
      const previewScript = previewResolved.script;

      let unifiedReplyText: string | null = null;
      let unifiedMatchedProductName: string | null = null;
      let unifiedKnowledgeGap: { isUnknown: boolean; topicKey: string | null; questionSummary: string | null } | null = null;

      let result: Understanding;
      if (isButtonChoiceTap) {
        result = applyDeterministicFallbacks(
          combinedText,
          {
            primaryIntent: "order",
            change: null,
            samNounPhrase: null,
            productDescriptionEn: null,
            spatialHint: null,
            size: null,
            color: null,
            quantity: null,
            customerName: null,
            phone: null,
            governorate: null,
            delegation: null,
            landmarks: [],
            floor: null,
            driverNote: null,
            discountAskPercent: null,
            counterOfferMillimes: null,
            flags: { offTopic: false, insult: false, wantsHuman: false },
          },
          expectingSize,
        );
      } else if (fast) {
        result = fast;
      } else if (imageCount > 0) {
        result = await understand({
          text: combinedText || "(image only, no text)",
          imageCount,
          images: imageDataUrls,
          expectingSize,
          conversationId,
          context: draftContext(currentSlots),
          business,
        });
      } else {
        // Single unified Gemini call: extracts structured slots + crafts a human contextual reply.
        const unified = await understandAndReply({
          text: combinedText,
          expectingSize,
          conversationId,
          context: draftContext(currentSlots),
          business,
          shopContext: ecommerceKnowledge.promptBlock,
          conversationHistory,
          language: previewLanguage,
          script: previewScript,
          controls: activeControls,
          nextStepHint: nextQuestion(currentSlots),
          allowedMillimes: ecommerceKnowledge.allowedCatalogMillimes,
        });
        result = unified.understanding;
        unifiedReplyText = unified.replyText;
        unifiedMatchedProductName = unified.matchedCatalogProductName;
        unifiedKnowledgeGap = unified.knowledgeGap;
      }
      await logEvent(conversationId, "understand", {
        understanding: result,
        unifiedReplyProduced: Boolean(unifiedReplyText),
        knowledgeGap: unifiedKnowledgeGap,
      });

      let slots = mergeSlots(currentSlots, result, imageCount > 0);
      // Language & Derja script honor the owner's Language Controls (`auto` vs `fixed`, allowed languages, script pref).
      const detectedLanguage = resolveBuyerLanguage(currentSlots.buyerLanguage, combinedText, {
        fromAudio: hadAudio,
      });
      const detectedScript = detectTextScript(combinedText);
      const resolvedLang = resolveControlledReplyLanguage({
        controls: activeControls,
        detectedLanguage,
        priorLanguage: buyerLanguageOf(currentSlots),
        detectedScript,
        priorScript: buyerScriptOf(currentSlots),
      });
      slots.buyerLanguage = resolvedLang.language;
      slots.buyerScript = resolvedLang.script;
      bindBuyerLanguage(conversationId, resolvedLang.language);
      bindBuyerScript(conversationId, resolvedLang.script);
      slots.businessType = business.type;
      await ensureProductPolicy(supabase, slots);
      const option = captureOptionAnswer(slots, combinedText);
      if (!option.filled && !slots.variantId && !slots.optionStockout) {
        captureOptionAnswer(slots, [slots.size, slots.color].filter(Boolean).join("\n"));
      }
      await persistEnteredBuyer(supabase, (conversation.customer_id as string | null) ?? null, slots);
      const priorActionBeforeTurn = nextDraftAction(currentSlots);
      const askedForAddress =
        priorActionBeforeTurn === "need_governorate" || priorActionBeforeTurn === "need_landmark";
      const isNonAddressSideIntent =
        result.primaryIntent === "ask_price" ||
        result.primaryIntent === "ask_stock" ||
        result.primaryIntent === "ask_delivery" ||
        result.primaryIntent === "ask_policy" ||
        result.primaryIntent === "track_order" ||
        result.primaryIntent === "bargain" ||
        result.primaryIntent === "greeting" ||
        Boolean(result.change);

      if (combinedText && detectManualPinRequest(combinedText)) {
        slots.manualPinRequested = true;
        slots.locationMeta = { description: combinedText.slice(0, 280) };
      } else if (combinedText && (result.landmarks.length > 0 || result.delegation || result.governorate)) {
        slots.locationMeta = { description: combinedText.slice(0, 280) };
      } else if (
        askedForAddress &&
        combinedText.length >= 3 &&
        imageCount === 0 &&
        !isNonAddressSideIntent
      ) {
        // Buyer replied to the address question with a free-form description
        // whose place/city wasn't matched by deterministic regexes: hand it to
        // Google Places/Geocoding, and if still not found, open the map pin page.
        slots.locationMeta = { description: combinedText.slice(0, 280) };
        slots.manualPinRequested = true;
      }

      // Handover triggers (Day 2 subset; full policy Day 4).
      const handoverReason = result.flags.insult
        ? "insult"
        : result.flags.wantsHuman
          ? "human_request"
          : result.primaryIntent === "human_request"
            ? "human_request"
            : null;

      if (handoverReason) {
        await supabase.from("handover_logs").insert({ conversation_id: conversationId, reason: handoverReason });
        await supabase
          .from("conversations")
          .update({ slots, ai_paused: true, updated_at: burstCursor })
          .eq("id", conversationId);
        await logEvent(conversationId, "handover", { reason: handoverReason });
        await channelAdapter.sendText(
          conversationId,
          localizedCheckoutText("handover", langOf(slots), scriptOf(slots)),
          "handover",
        );
        return;
      }

      // Strict Knowledge-Only Gap Detection & Recurring Question Owner Alerting
      const ecomKnowledgeGap: DetectedKnowledgeGap =
        imageCount === 0 && combinedText
          ? resolveKnowledgeGap({
            senderText: combinedText,
            verifiedKnowledgeBlock: ecommerceKnowledge.promptBlock,
            modelGap: unifiedKnowledgeGap,
            strictKnowledgeOnly: activeControls.strictKnowledgeOnly,
          })
          : { isUnknown: false, topicKey: null, canonicalQuestion: null, source: "none" };

      if (ecomKnowledgeGap.isUnknown && ecomKnowledgeGap.topicKey && ecomKnowledgeGap.canonicalQuestion) {
        await recordKnowledgeGap(supabase, {
          merchantId,
          conversationId,
          topicKey: ecomKnowledgeGap.topicKey,
          canonicalQuestion: ecomKnowledgeGap.canonicalQuestion,
          senderMessage: combinedText,
          language: langOf(slots),
          script: scriptOf(slots),
          alertThreshold: activeControls.knowledgeAlertThreshold,
          workspaceMode: "ecommerce",
        }).catch(() => undefined);

        if (activeControls.strictKnowledgeOnly && !result.change && result.primaryIntent !== "bargain") {
          await supabase
            .from("conversations")
            .update({ slots, updated_at: burstCursor })
            .eq("id", conversationId);
          const honestFallback = buildHonestUnknownReply({
            ownerLabel: ecommerceKnowledge.shopName,
            language: langOf(slots),
            script: scriptOf(slots),
          });
          const gapFacts: SellerReplyFacts = {
            situation: "general_qa",
            buyerText: combinedText,
            productName: typeof slots.matchedProductName === "string" ? slots.matchedProductName : null,
            nextAction: nextAction(slots),
            shopContext: ecommerceKnowledge.promptBlock,
            conversationHistory,
            allowedExtraMillimes: ecommerceKnowledge.allowedCatalogMillimes,
            controls: activeControls,
            knowledgeGap: ecomKnowledgeGap,
            fallbackText: honestFallback,
          };
          const validGapReply = unifiedReplyText
            ? validateSellerCandidateReply(unifiedReplyText, gapFacts)
            : null;
          const replyText = validGapReply ?? honestFallback;
          const delivery = await channelAdapter.sendText(conversationId, replyText);
          if (delivery.ok) await logEvent(conversationId, "reply.sent", {
            reply: replyText,
            template: "knowledge-gap-honest-deferral",
            topicKey: ecomKnowledgeGap.topicKey,
          });
          return;
        }
      }

      const buyerHesitation = combinedText ? detectBuyerHesitation(combinedText) : null;
      const hesitationHint =
        buyerHesitation === "size_fit"
          ? "Buyer is worried about size fit — reassure warmly using ONLY verified exchange/sizing policy from Shop Knowledge (never invent policies)."
          : buyerHesitation === "trust_or_cod"
            ? "Buyer is checking payment/trust — reassure warmly (Cash on Delivery standard, only mention other methods if verified in Shop Knowledge)."
            : buyerHesitation === "delivery_cost"
              ? "Buyer is hesitant about delivery cost — share verified delivery fee or free delivery threshold if configured."
              : buyerHesitation === "thinking"
                ? "Buyer wants time to think — be warm, zero-pressure, and friendly so they feel comfortable coming back."
                : null;

      /**
       * Absorbs any follow-up text messages the buyer sent while a slow vision
       * step was running (e.g. buyer sends photo, then types "taille L" 2s later).
       */
      const absorbLateTextMessages = async (): Promise<void> => {
        const { data: lateRows } = await supabase
          .from("messages")
          .select("id, kind, body, media_path, created_at")
          .eq("conversation_id", conversationId)
          .eq("direction", "in")
          .eq("kind", "text")
          .gt("created_at", burstCursor)
          .order("created_at", { ascending: true });
        const late = (lateRows ?? []) as MessageRow[];
        if (late.length === 0) return;
        const lateText = late
          .map((m) => m.body ?? "")
          .join("\n")
          .trim();
        burstCursor = late[late.length - 1].created_at;
        pendingRerun.delete(conversationId);
        if (!lateText) return;
        const lateExpectingSize = business.profile.extractSize && typeof slots.size !== "string";
        // Slot-only follow-ups (a size, a phone) need no model round trip.
        const lateUnderstanding =
          fastPathUnderstanding(lateText, lateExpectingSize) ??
          (await understand({
            text: lateText,
            imageCount: 0,
            expectingSize: lateExpectingSize,
            conversationId,
            business,
          }));
        const lateLanguage = resolveBuyerLanguage(slots.buyerLanguage, lateText);
        if (lateLanguage) {
          slots.buyerLanguage = lateLanguage;
          bindBuyerLanguage(conversationId, lateLanguage);
        }
        const lateScript = detectTextScript(lateText);
        if (lateScript) {
          slots.buyerScript = lateScript;
          bindBuyerScript(conversationId, lateScript);
        }
        await logEvent(conversationId, "understand.late", { understanding: lateUnderstanding });
        slots = mergeSlots(slots, lateUnderstanding, false);
      };

      // ------------------------------------------- checkout (Day 4/5 policy)
      let negotiationState = parseNegotiationState(conversation.negotiation);

      /**
       * Advances the deterministic checkout once a product is matched:
       * negotiation ladder -> landmark pin -> summary. Question slots
       * (size/phone/...) are left to the reply templates; this only acts on
       * state transitions. Returns true when it sent the turn's reply.
       */
      const progressCheckout = async (): Promise<boolean> => {
        // Downstream steps (pin, summary, order) read slots from the DB:
        // persist this turn's merged slots first.
        await supabase
          .from("conversations")
          .update({ slots, updated_at: burstCursor })
          .eq("id", conversationId);

      // Buyer answering a landmark disambiguation.
      const pendingLm = slots.pendingLandmarkChoice as
        | Array<{ id: string; name: string; governorate: string | null; delegation: string | null; lat: number; lng: number; score: number }>
        | undefined;
      if (Array.isArray(pendingLm) && pendingLm.length > 0) {
        const wantsMapPin =
          detectManualPinRequest(combinedText) ||
          /^(?:pin\s+on\s+map|7ot\s+pin|kharita|map|carte|خريطة)$/i.test(combinedText.trim());
        if (wantsMapPin) {
          delete slots.pendingLandmarkChoice;
          const hintCenter = pendingLm[0] ? { lat: pendingLm[0].lat, lng: pendingLm[0].lng } : null;
          await sendManualPinLink({
            supabase,
            conversationId,
            slots,
            governorate: pendingLm[0]?.governorate ?? (typeof slots.governorate === "string" ? slots.governorate : null),
            delegation: pendingLm[0]?.delegation ?? (typeof slots.delegation === "string" ? slots.delegation : null),
            centreOverride: hintCenter,
            descriptionHint:
              typeof (slots.locationMeta as { description?: unknown } | undefined)?.description === "string"
                ? ((slots.locationMeta as { description: string }).description)
                : null,
          });
          return true;
        }
        const index = parseChoice(combinedText, pendingLm.length);
        const chosen = index !== null ? pendingLm[index] : undefined;
        if (!chosen) {
          const mapBtnTitle =
            langOf(slots) === "en"
              ? "Pin on map"
              : langOf(slots) === "fr"
                ? "Placer sur la carte"
                : "7ot pin 3al kharita";
          await channelAdapter.sendButtons(
            conversationId,
            "Ma fhemtch a5tartek. A9reb landmark howa anehou? A5tar b el ra9m walla 7ot el pin 3al kharita:",
            [
              ...pendingLm.slice(0, 2).map((c, i) => ({ id: `landmark-${i}`, title: buttonTitle(i, c.name) })),
              { id: "landmark-map", title: mapBtnTitle },
            ],
          );
          return true;
        }
        delete slots.pendingLandmarkChoice;
        await sendPinForCandidate({
          supabase,
          conversationId,
          slots,
          centre: { lat: chosen.lat, lng: chosen.lng },
          landmarkName: chosen.name,
          governorate: chosen.governorate ?? (typeof slots.governorate === "string" ? slots.governorate : null),
          delegation: chosen.delegation,
          source: "buyer_choice",
          matchConfidence: "exact",
        });
        return true;
      }

        const matchedId = typeof slots.matchedProductId === "string" ? slots.matchedProductId : null;
        if (!matchedId) return false;

        // Negotiation ladder (deterministic; amounts only from negotiation.ts).
        // Counter-offer: model proposal first, deterministic Derja money
        // parsing as fallback — code decides the amount either way.
        const counterOfferMillimes = result.counterOfferMillimes ?? parseMoneyMillimes(combinedText);
        if (result.primaryIntent === "bargain" || counterOfferMillimes !== null) {
          const { data: product } = await supabase
            .from("products")
            .select("name, price_millimes, floor_millimes")
            .eq("id", matchedId)
            .maybeSingle();
          if (!product) return false;
          const variantList = typeof slots.variantPriceMillimes === "number" ? slots.variantPriceMillimes : null;
          const listPrice = variantList != null && variantList >= (product.floor_millimes as number)
            ? variantList
            : (product.price_millimes as number);
          const step = nextNegotiationStep({
            priceMillimes: listPrice,
            floorMillimes: product.floor_millimes as number,
            state: negotiationState,
            counterOfferMillimes,
          });
          negotiationState = step.state;
          await supabase
            .from("conversations")
            .update({ negotiation: negotiationState, updated_at: burstCursor })
            .eq("id", conversationId);
          // Spark phrases the reply from ladder facts only; the price
          // firewall inside phrasing falls back to a fixed template.
          const phrased = await phraseNegotiationReply(
            {
              productName: product.name as string,
              offerMillimes: step.offerMillimes,
              listPriceMillimes: listPrice,
              acceptedCounter: step.acceptedCounter,
              isFinal: step.isFinal,
              buyerText: combinedText,
              shopContext: ecommerceKnowledge.promptBlock,
              conversationHistory,
              controls: activeControls,
            },
            conversationId,
          );
          await channelAdapter.sendText(conversationId, phrased.text);
          await logEvent(conversationId, "negotiation.offer", {
            offerMillimes: step.offerMillimes,
            rung: negotiationState.rung,
            acceptedCounter: step.acceptedCounter,
            final: step.isFinal,
            phrasing: phrased.source,
          });
          return true;
        }

        const action = nextDraftAction(slots);
        if (action === "need_pin") {
          // Returning buyers reuse a confirmed pin and skip the map step —
          // but only when the landmark they just stated is that same place.
          // A newly stated, different address always gets a fresh pin for
          // that address; the stored pin must never override it silently.
          if (conversation.customer_id) {
            const confirmed = await findConfirmedAddress(supabase, conversation.customer_id as string).catch(() => null);
            if (confirmed) {
              const statedNames = (Array.isArray(slots.landmarks) ? slots.landmarks : [])
                .map((l) => (l && typeof l === "object" ? (l as { name?: unknown }).name : null))
                .filter((n): n is string => typeof n === "string" && Boolean(n.trim()));
              if (landmarkMatchesAny(statedNames, confirmed.landmark)) {
                slots.confirmedAddressId = confirmed.id;
                slots.pinReused = true;
                await supabase
                  .from("conversations")
                  .update({ slots, updated_at: burstCursor })
                  .eq("id", conversationId);
                await logEvent(conversationId, "address.pin_reused", { addressId: confirmed.id });
                return sendSummary(supabase, conversationId);
              }
              await logEvent(conversationId, "address.reuse_skipped", {
                addressId: confirmed.id,
                confirmedLandmark: confirmed.landmark,
                stated: statedNames,
                reason: "buyer stated a different landmark",
              });
            }
          }
          const outcome = await resolveAndSendPin({ supabase, conversationId, slots });
          if (outcome.status === "miss") {
            // Always send the buyer to the interactive map page so they can drop
            // their pin directly instead of looping in chat.
            const govSlot = typeof slots.governorate === "string" ? slots.governorate : null;
            const delSlot = typeof slots.delegation === "string" ? slots.delegation : null;
            const descHint =
              typeof (slots.locationMeta as { description?: unknown } | undefined)?.description === "string"
                ? (slots.locationMeta as { description: string }).description
                : combinedText || null;
            await sendManualPinLink({
              supabase,
              conversationId,
              slots,
              governorate: govSlot,
              delegation: delSlot,
              descriptionHint: descHint,
            });
          } else if (outcome.status === "ambiguous") {
            const mapBtnTitle =
              langOf(slots) === "en"
                ? "Pin on map"
                : langOf(slots) === "fr"
                  ? "Placer sur la carte"
                  : "7ot pin 3al kharita";
            await channelAdapter.sendButtons(
              conversationId,
              "L9it barcha amaken b nafs el esm. A9reb landmark howa anehou?",
              [
                ...outcome.candidates.slice(0, 2).map((c, i) => ({ id: `landmark-${i}`, title: buttonTitle(i, c.name) })),
                { id: "landmark-map", title: mapBtnTitle },
              ],
            );
          }
          return true;
        }
        if (action === "awaiting_pin") {
          if (result.landmarks.length > 0 || detectManualPinRequest(combinedText)) {
            // Buyer corrected the landmark or asked for a fresh map link.
            slots.pinPending = false;
            delete slots.pendingAddress;
            return progressCheckout();
          }
          await channelAdapter.sendText(
            conversationId,
            localizedCheckoutText("awaiting_pin", langOf(slots), scriptOf(slots)),
          );
          return true;
        }
        if (action === "need_summary") {
          return sendSummary(supabase, conversationId);
        }
        if (action === "awaiting_confirmation") {
          await channelAdapter.sendText(
            conversationId,
            localizedCheckoutText("awaiting_confirmation", langOf(slots), scriptOf(slots)),
          );
          return true;
        }
        if (action === "ordered") {
          await channelAdapter.sendText(
            conversationId,
            localizedCheckoutText("ordered", langOf(slots), scriptOf(slots)),
          );
          return true;
        }
        // 1-Tap Returning Buyer Saved Address Shortcut: when a returning customer
        // reaches `need_governorate` and already has a confirmed address in DB,
        // offer a 1-tap reuse button instead of making them re-enter their location.
        if (
          action === "need_governorate" &&
          conversation.customer_id &&
          !slots.pendingSavedAddress &&
          slots.savedAddressDeclined !== true
        ) {
          const confirmed = await findConfirmedAddress(supabase, conversation.customer_id as string).catch(() => null);
          if (confirmed?.id && (confirmed.landmark || confirmed.governorate)) {
            slots.pendingSavedAddress = {
              id: confirmed.id,
              landmark: confirmed.landmark,
              governorate: confirmed.governorate,
            };
            await supabase
              .from("conversations")
              .update({ slots, updated_at: burstCursor })
              .eq("id", conversationId);
            const lang = langOf(slots);
            const script = scriptOf(slots);
            const prompt = localizedCheckoutText("saved_address_prompt", lang, script, {
              landmark: confirmed.landmark,
              governorate: confirmed.governorate,
            });
            await channelAdapter.sendButtons(conversationId, prompt, [
              {
                id: "saved-addr-same",
                title: lang === "en" ? "Same address" : lang === "ar" || (lang === "derja" && script === "arabic") ? "نفس العنوان" : "Même adresse",
              },
              {
                id: "saved-addr-new",
                title: lang === "en" ? "New address" : lang === "ar" || (lang === "derja" && script === "arabic") ? "عنوان جديد" : "Nouvelle adresse",
              },
            ]);
            return true;
          }
        }
        return false;
      };

      // ------------------------- mid-conversation edits & side questions
      // The model (or the deterministic Derja parser) proposes a change; the
      // draft reducer decides its effect. Product swaps fall through to the
      // matcher below with the old product cleared.
      const parsedChange = imageCount === 0 ? parseOrderChange(combinedText) : null;
      const modelChange = result.change ?? null;
      const changeReq: ChangeRequest | null =
        parsedChange || modelChange
          ? {
            target: (parsedChange?.target ?? modelChange?.target ?? "size") as ChangeRequest["target"],
            operation: (parsedChange?.operation ?? modelChange?.operation ?? "replace") as ChangeRequest["operation"],
            value: parsedChange?.value ?? modelChange?.value ?? null,
            productName: parsedChange?.productName ?? null,
            itemIndex: modelChange?.itemIndex ?? undefined,
            quantityDelta: parsedChange?.quantityDelta,
          }
          : null;
      const isEditIntent = ["change_order", "add_item", "remove_item", "cancel_order", "correction"].includes(
        result.primaryIntent,
      );
      const hadDraft = Boolean(currentSlots.matchedProductId || currentSlots.summaryPending || currentSlots.items);
      if (changeReq && isEditIntent && hadDraft && imageCount === 0) {
        const applied = applyDraftChange(currentSlots, changeReq);
        // Keep other slots extracted this turn (new governorate, landmarks...).
        slots = mergeSlots(applied.slots, result, false);
        // The reducer is authoritative for the changed field: re-apply so a
        // quantity increment is not overwritten by a stale extracted value.
        const reapplied = applyDraftChange(currentSlots, changeReq);
        for (const key of ["size", "color", "quantity", "matchedProductId", "matchedProductName", "landmarks", "confirmedAddressId", "pinPending", "summaryPending", "draftVersion", "draftCancelled", "items"] as const) {
          if (key in reapplied.slots) slots[key] = reapplied.slots[key];
          else delete slots[key];
        }
        if (reapplied.resetNegotiation) {
          negotiationState = { ...EMPTY_NEGOTIATION };
          await supabase.from("conversations").update({ negotiation: negotiationState }).eq("id", conversationId);
        }
        await logEvent(conversationId, "draft.change", {
          target: changeReq.target,
          operation: changeReq.operation,
          diffs: reapplied.diffs,
          draftVersion: slots.draftVersion,
          invalidatedSummary: reapplied.invalidatedSummary,
          needsNewPin: reapplied.needsNewPin,
        });
        if (changeReq.target === "product") {
          // Fall through: vision/text matching below runs with no matched product.
          if (typeof result.productDescriptionEn === "string" && result.productDescriptionEn) {
            slots.productDescriptionEn = result.productDescriptionEn;
          }
          await channelAdapter.sendText(conversationId, "Behi, nbedlou el produit. Nchouflek el produit el jdid taw.");
        } else {
          const actionAfter = nextDraftAction(slots);
          const needsCheckout = actionAfter === "need_pin" || actionAfter === "need_summary";
          await supabase.from("conversations").update({ slots, updated_at: burstCursor }).eq("id", conversationId);
          const fallbackChange = buildChangeConfirmation(reapplied, needsCheckout ? "Nkammlou taw." : nextQuestion(slots));
          const changeFacts: SellerReplyFacts = {
            situation: "draft_change",
            buyerText: combinedText,
            productName: typeof slots.matchedProductName === "string" ? slots.matchedProductName : null,
            size: typeof slots.size === "string" ? slots.size : null,
            quantity: typeof slots.quantity === "number" ? slots.quantity : null,
            governorate: typeof slots.governorate === "string" ? slots.governorate : null,
            hasPhone: typeof slots.phone === "string",
            hasName: typeof slots.customerName === "string",
            nextAction: nextAction(slots),
            askBundle: nextAskBundle(slots),
            askHint: optionAskHint(slots),
            sizeAsk: sizeAskFor(slots),
            shopContext: ecommerceKnowledge.promptBlock,
            conversationHistory,
            allowedExtraMillimes: ecommerceKnowledge.allowedCatalogMillimes,
            controls: activeControls,
            draftChangeNote: reapplied.diffs.join(", "),
            fallbackText: fallbackChange,
          };
          const phrasedChange = needsCheckout
            ? { text: fallbackChange, source: "template" as const }
            : unifiedReplyText && validateSellerCandidateReply(unifiedReplyText, changeFacts)
              ? { text: validateSellerCandidateReply(unifiedReplyText, changeFacts)!, source: "spark" as const }
              : await phraseSellerReply(changeFacts, conversationId);
          const delivery = await channelAdapter.sendText(conversationId, phrasedChange.text);
          if (needsCheckout) {
            await progressCheckout().catch(() => false);
          }
          await supabase.from("conversations").update({ updated_at: burstCursor }).eq("id", conversationId);
          if (delivery.ok) await logEvent(conversationId, "reply.sent", { reply: phrasedChange.text, template: `draft-change-${phrasedChange.source}` });
          return;
        }
      } else if (
        (result.primaryIntent === "ask_delivery" || result.primaryIntent === "ask_policy" || result.primaryIntent === "track_order") ||
        detectAssistanceIntent(combinedText)
      ) {
        const intent = (["ask_delivery", "ask_policy", "track_order"].includes(result.primaryIntent)
          ? result.primaryIntent
          : detectAssistanceIntent(combinedText)) as "ask_delivery" | "ask_policy" | "track_order";
        await supabase.from("conversations").update({ slots, updated_at: burstCursor }).eq("id", conversationId);
        const hasOrder = Boolean(slots.orderId);
        const fallbackAssist = assistanceReply(intent, hasOrder, isArabicDerja(slots) ? "ar" : buyerLanguageOf(slots) ?? "derja");
        const assistFacts: SellerReplyFacts = {
          situation: "delivery_policy",
          buyerText: combinedText,
          productName: typeof slots.matchedProductName === "string" ? slots.matchedProductName : null,
          size: typeof slots.size === "string" ? slots.size : null,
          quantity: typeof slots.quantity === "number" ? slots.quantity : null,
          governorate: typeof slots.governorate === "string" ? slots.governorate : null,
          hasPhone: typeof slots.phone === "string",
          hasName: typeof slots.customerName === "string",
          nextAction: nextAction(slots),
          askBundle: nextAskBundle(slots),
          askHint: optionAskHint(slots),
          sizeAsk: sizeAskFor(slots),
          shopContext: ecommerceKnowledge.promptBlock,
          conversationHistory,
          allowedExtraMillimes: ecommerceKnowledge.allowedCatalogMillimes,
          controls: activeControls,
          draftChangeNote:
            intent === "track_order"
              ? hasOrder
                ? "The buyer has a confirmed order already placed in this conversation."
                : "No confirmed order exists yet in this conversation."
              : null,
          fallbackText: fallbackAssist,
        };
        const validUnifiedAssist = unifiedReplyText
          ? validateSellerCandidateReply(unifiedReplyText, assistFacts)
          : null;
        const phrasedAssist = validUnifiedAssist
          ? { text: validUnifiedAssist, source: "unified" as const }
          : await phraseSellerReply(assistFacts, conversationId);
        const delivery = await channelAdapter.sendText(conversationId, phrasedAssist.text);
        await logEvent(conversationId, "assistance.answer", { intent, source: phrasedAssist.source });
        if (delivery.ok) await logEvent(conversationId, "reply.sent", { reply: phrasedAssist.text, template: `assistance-${phrasedAssist.source}` });
        return;
      }

      // ------------------------------------------------------ vision (Day 3)
      let visionHandled = false;

      const saveAndLog = async (replyLabel: string) => {
        await supabase
          .from("conversations")
          .update({ slots, updated_at: burstCursor })
          .eq("id", conversationId);
        await logEvent(conversationId, "vision.handled", { reply: replyLabel, template: "day3-vision" });
      };

      /** Applies the confidence gate: sends crop/buttons/decline, mutates slots. */
      const applyMatch = async (
        match: MatchResult,
        source: { cropPng?: Buffer; embedding?: number[] | null },
      ): Promise<void> => {
        await absorbLateTextMessages().catch(() => undefined);
        await logEvent(conversationId, "vision.match", {
          decision: match.decision,
          score: Math.round(match.score * 1000) / 1000,
          scoreSource: match.scoreSource,
          productId: match.chosen?.productId ?? null,
          productName: match.chosen?.name ?? null,
          stock: match.chosen?.stock ?? null,
          alternative: match.alternative?.name ?? null,
        });
        delete slots.pendingChoice;

        // Recommend another item (nearest in stock) with a tappable button:
        // accepting it reuses the product-choice path, which sets it as the
        // matched product and continues the order. Price passes the firewall.
        const offerAlternative = async (alternative: MatchCandidate, head: string): Promise<void> => {
          slots.alternativeProductId = alternative.productId;
          slots.alternativeProductName = alternative.name;
          slots.pendingChoice = {
            kind: "product",
            options: [
              {
                label: buttonTitle(0, alternative.name),
                productId: alternative.productId,
                name: alternative.name,
                cropPath: alternative.cropPath,
                sourcePath: alternative.sourcePath,
              },
            ],
          } satisfies PendingChoice;
          const text =
            firewallChecked(
              `${head} ${alternative.name} (${formatMillimesForChat(alternative.priceMillimes)}). T7eb tkammel bih?`,
              [alternative.priceMillimes],
            ) ?? `${head} ${alternative.name}. T7eb tkammel bih?`;
          const photo = catalogPhotoPath(alternative);
          if (photo) await channelAdapter.sendImage(conversationId, photo, text);
          else await channelAdapter.sendText(conversationId, text);
          await channelAdapter.sendButtons(conversationId, "Ken ysa3dek, a5tarou w nkammlou bih:", [
            { id: "product-0", title: buttonTitle(0, alternative.name) },
          ]);
        };

        if (match.decision === "unmatched" || !match.chosen) {
          slots.visionStatus = "unmatched";
          let cropPath: string | null = null;
          if (source.cropPng) {
            cropPath = await uploadPng(supabase, "crops", `unmatched/${conversationId}`, source.cropPng).catch(
              () => null,
            );
          }
          await supabase.from("unmatched_demands").insert({
            merchant_id: merchantId,
            conversation_id: conversationId,
            description:
              (typeof slots.productDescriptionEn === "string" ? slots.productDescriptionEn : null) ??
              (typeof slots.samNounPhrase === "string" ? slots.samNounPhrase : null),
            crop_path: cropPath,
            embedding: source.embedding ?? null,
          });
          if (match.alternative) {
            // Product does not exist here: recommend the nearest in-stock one.
            await offerAlternative(
              match.alternative,
              "Samahni, ma l9itch el produit hedha bel dabt 3andna. Amma a9reb haja mawjouda w techbeh lou:",
            );
          } else {
            await channelAdapter.sendText(
              conversationId,
              "Samahni, ma l9itch el produit hedha 3andna fel catalogue. Tnajem tab3atli taswira awda7, walla ousifli el produit b kelmet o5rin?",
            );
          }
          return;
        }

        const chosen = match.chosen;
        if (match.decision === "buttons") {
          slots.visionStatus = "needs_confirmation";
          slots.pendingChoice = {
            kind: "product",
            options: match.top.map((c, i) => ({
              label: buttonTitle(i, c.name),
              productId: c.productId,
              name: c.name,
              cropPath: c.cropPath,
              sourcePath: c.sourcePath,
            })),
          } satisfies PendingChoice;
          if (source.cropPng) {
            const cropMediaPath = await uploadPng(supabase, "buyer-media", `vision/${conversationId}`, source.cropPng);
            await channelAdapter.sendImage(conversationId, cropMediaPath, "Hedhi el taswira elli b3athetha 👇");
          } else {
            for (const [i, candidate] of match.top.entries()) {
              const photo = catalogPhotoPath(candidate);
              if (photo) await channelAdapter.sendImage(conversationId, photo, `${i + 1} · ${candidate.name}`);
            }
          }
          const sizeNote = typeof slots.size === "string" ? ` (sajaltlek taille ${slots.size}!)` : "";
          await channelAdapter.sendButtons(
            conversationId,
            slots.primaryIntent === "ask_price"
              ? `Qarrebt barcha${sizeNote}! A5tar el produit w na3tik el soum el sahih:`
              : `Qarrebt barcha${sizeNote}! A5tar el produit el sahih:`,
            match.top.map((c, i) => ({ id: `product-${i}`, title: buttonTitle(i, c.name) })),
          );
          return;
        }

        // decision === "propose"
        slots.matchedProductId = chosen.productId;
        slots.matchedProductName = chosen.name;
        slots.matchedSimilarity = Math.round(match.score * 1000) / 1000;
        delete slots.policyProductId;
        await ensureProductPolicy(supabase, slots);
        captureOptionAnswer(slots, combinedText);

        if (chosen.stock <= 0) {
          slots.visionStatus = "out_of_stock";
          if (match.alternative) {
            await offerAlternative(
              match.alternative,
              `Samahni, ${chosen.name} kemmel (ma3adch mawjoud fel stock). Amma l9it hedha el qarib lou barcha:`,
            );
          } else {
            await channelAdapter.sendText(
              conversationId,
              `Samahni, ${chosen.name} kemmel (ma3adch mawjoud fel stock). T7eb nchouflek produit a5ar yechbeh lou?`,
            );
          }
          return;
        }

        slots.visionStatus = "matched";
        const text = await phraseMatchCaption(
          slots,
          chosen.name,
          chosen.priceMillimes,
          combinedText,
          conversationId,
          {
            shopContext: ecommerceKnowledge.promptBlock,
            conversationHistory,
            allowedExtraMillimes: ecommerceKnowledge.allowedCatalogMillimes,
            precomputedReply: firstImage ? null : unifiedReplyText,
            stock: chosen.stock,
            controls: activeControls,
          },
        );
        if (source.cropPng) {
          const cropMediaPath = await uploadPng(supabase, "buyer-media", `vision/${conversationId}`, source.cropPng);
          await channelAdapter.sendImage(conversationId, cropMediaPath, text);
        } else {
          const photo = catalogPhotoPath(chosen);
          if (photo) await channelAdapter.sendImage(conversationId, photo, text);
          else await channelAdapter.sendText(conversationId, text);
        }

        // Send 1-tap in-stock size/option buttons when next step asks for size
        if (!isProductQuestion(slots) && nextAction(slots) === "need_size") {
          try {
            const { data: varRows } = await supabase
              .from("product_variants")
              .select("size, color, option_values, stock")
              .eq("product_id", chosen.productId);
            const buttons = buildInStockOptionButtons(
              (varRows ?? []) as Array<{ size?: string | null; color?: string | null; option_values?: Record<string, unknown> | null; stock: number }>,
            );
            if (buttons.length > 0) {
              await channelAdapter.sendButtons(
                conversationId,
                localizedCheckoutText("size_buttons_prompt", langOf(slots), scriptOf(slots)),
                buttons,
              );
            }
          } catch {
            // Optional quick buttons
          }
        }
      };

      const pending = readPendingChoice(slots);

      try {
        if (pending && imageCount === 0) {
          // The buyer is answering a disambiguation question.
          let index = parseChoice(combinedText, pending.options.length);
          if (index === null) {
            const lowered = combinedText.toLowerCase();
            const byName = pending.options.findIndex(
              (o) => o.name && lowered.includes(o.name.toLowerCase()),
            );
            if (byName >= 0) index = byName;
          }
          if (index === null) {
            await channelAdapter.sendButtons(
              conversationId,
              slots.primaryIntent === "ask_price"
                ? "Lezem ta5tar el produit el sahih bch na3tik el soum. A5tar b el ra9m:"
                : "Ma fhemtch a5tartek. A5tar b el ra9m:",
              pending.options.map((o, i) => ({ id: `${pending.kind}-${i}`, title: o.label })),
            );
            visionHandled = true;
          } else if (pending.kind === "product") {
            const option = pending.options[index];
            await logEvent(conversationId, "vision.choice", { kind: "product", index, productId: option.productId });
            delete slots.pendingChoice;
            await absorbLateTextMessages().catch(() => undefined);
            if (option.productId) {
              const { data: product } = await supabase
                .from("products")
                .select("id, name, stock, price_millimes")
                .eq("id", option.productId)
                .maybeSingle();
              if (product && (product.stock as number) <= 0) {
                // Never start an order on a sold-out choice (stock may have
                // changed since the buttons were sent).
                delete slots.matchedProductId;
                delete slots.matchedProductName;
                slots.visionStatus = "out_of_stock";
                await channelAdapter.sendText(
                  conversationId,
                  `Samahni, ${product.name as string} kemmel fel stock taw. Ab3atli taswirt produit a5ar walla ousifhouli, w nchouflek a9reb haja mawjouda.`,
                );
              } else if (product) {
                slots.matchedProductId = product.id;
                slots.matchedProductName = product.name;
                slots.visionStatus = "matched";
                delete slots.policyProductId;
                await ensureProductPolicy(supabase, slots);
                captureOptionAnswer(slots, combinedText);
                const text = await phraseMatchCaption(
                  slots,
                  product.name as string,
                  product.price_millimes as number,
                  combinedText,
                  conversationId,
                  {
                    stock: product.stock as number,
                    shopContext: ecommerceKnowledge.promptBlock,
                    conversationHistory,
                    allowedExtraMillimes: ecommerceKnowledge.allowedCatalogMillimes,
                    controls: activeControls,
                  },
                );
                const photo = catalogPhotoPath(option);
                if (photo) await channelAdapter.sendImage(conversationId, photo, text);
                else await channelAdapter.sendText(conversationId, text);
              }
            }
            visionHandled = true;
          } else {
            // kind === "crop": ladder step (d) — SAM point prompt on the chosen box.
            const option = pending.options[index];
            await logEvent(conversationId, "vision.choice", { kind: "crop", index });
            delete slots.pendingChoice;
            let resolved: { match: MatchResult; cropPng: Buffer } | null = null;
            if (pending.imageMediaPath && option.box) {
              const original = await downloadBuyerMedia(supabase, pending.imageMediaPath);
              resolved = await resolvePointSelection({
                supabase,
                merchantId,
                image: original.buffer,
                mime: original.mime,
                box: option.box,
                conversationId,
              }).catch(() => null);
              await logEvent(conversationId, "vision.point", { ok: resolved !== null, index });
            }
            if (resolved) {
              await applyMatch(resolved.match, { cropPng: resolved.cropPng });
            } else if (option.cropMediaPath) {
              // Fall back to the stored concept-prompt crop.
              const stored = await downloadBuyerMedia(supabase, option.cropMediaPath);
              const [embedding] = await embedImages([stored.buffer.toString("base64")], conversationId);
              const match = await matchProduct({
                supabase,
                merchantId,
                embedding,
                cropPng: stored.buffer,
                conversationId,
              });
              await applyMatch(match, { cropPng: stored.buffer, embedding });
            }
            visionHandled = true;
          }
        } else if (firstImage) {
          delete slots.pendingChoice;
          const outcome = await resolveScreenshot({
            supabase,
            merchantId,
            image: firstImage.buffer,
            mime: firstImage.mime,
            samNounPhrase:
              (typeof slots.samNounPhrase === "string" ? slots.samNounPhrase : null) ?? "product",
            spatialHint: typeof slots.spatialHint === "string" ? slots.spatialHint : null,
            buyerText: combinedText,
            color: typeof slots.color === "string" ? slots.color : null,
            conversationId,
          });
          await logEvent(conversationId, "vision.ladder", {
            status: outcome.status,
            options: outcome.status === "needs_choice" ? outcome.options.length : undefined,
          });
          if (outcome.status === "matched") {
            await applyMatch(outcome.match, { cropPng: outcome.option.cropPng, embedding: outcome.option.embedding });
          } else if (outcome.status === "unmatched") {
            await applyMatch(outcome.match, {
              cropPng: outcome.option?.cropPng,
              embedding: outcome.embedding,
            });
          } else if (outcome.status === "needs_choice") {
            await absorbLateTextMessages().catch(() => undefined);
            slots.visionStatus = "needs_choice";
            const options: PendingOption[] = [];
            for (const option of outcome.options) {
              const cropMediaPath = await uploadPng(
                supabase,
                "buyer-media",
                `vision/${conversationId}`,
                option.cropPng,
              );
              options.push({
                label: buttonTitle(option.index, option.best?.name),
                name: option.best?.name,
                box: option.box,
                cropMediaPath,
              });
            }
            slots.pendingChoice = {
              kind: "crop",
              imageMediaPath: firstImage.mediaPath,
              samNounPhrase: typeof slots.samNounPhrase === "string" ? slots.samNounPhrase : null,
              options,
            } satisfies PendingChoice;
            const overlayPath = await uploadPng(supabase, "buyer-media", `vision/${conversationId}`, outcome.overlayPng);
            const sizeNote = typeof slots.size === "string" ? ` (sajaltlek taille ${slots.size}!)` : "";
            await channelAdapter.sendImage(conversationId, overlayPath, `L9it barcha produits fel taswira 👇${sizeNote}`);
            await channelAdapter.sendButtons(
              conversationId,
              "Chnowa el produit elli t7eb alih? A5tar el ra9m:",
              options.map((o, i) => ({ id: `crop-${i}`, title: o.label })),
            );
          } else {
            slots.visionStatus = "no_garment";
            await channelAdapter.sendText(
              conversationId,
              "Wesletni el taswira, amma ma l9itch fiha produit lazem. Tnajem tab3atli taswira awda7 lel produit?",
            );
          }
          visionHandled = true;
        } else if (!slots.matchedProductId) {
          // Direct deterministic catalog match first (0 embedding & 0 rerank calls!).
          const directCatalogHit = matchCatalogProductDirect(
            combinedText,
            ecommerceKnowledge.catalogIndex,
            unifiedMatchedProductName,
          );
          if (directCatalogHit) {
            await logEvent(conversationId, "vision.directMatch", {
              productId: directCatalogHit.id,
              productName: directCatalogHit.name,
              stock: directCatalogHit.stock,
            });
            if (directCatalogHit.stock <= 0) {
              slots.visionStatus = "out_of_stock";
              const altItem = ecommerceKnowledge.catalogIndex.find(
                (c) => c.id !== directCatalogHit.id && c.stock > 0,
              );
              const fallbackOos = altItem
                ? `Samahni, ${directCatalogHit.name} kemmel fel stock taw. Amma 3andna ${altItem.name} (${formatMillimesForChat(altItem.priceMillimes)}) mawjoud, t7eb tchoufou?`
                : `Samahni, ${directCatalogHit.name} kemmel fel stock taw. T7eb nchouflek produit a5ar?`;
              const oosFacts: SellerReplyFacts = {
                situation: "out_of_stock",
                buyerText: combinedText,
                productName: directCatalogHit.name,
                priceMillimes: directCatalogHit.priceMillimes,
                stock: 0,
                nextAction: nextAction(slots),
                shopContext: ecommerceKnowledge.promptBlock,
                conversationHistory,
                allowedExtraMillimes: ecommerceKnowledge.allowedCatalogMillimes,
                controls: activeControls,
                fallbackText: fallbackOos,
              };
              const validOos = unifiedReplyText
                ? validateSellerCandidateReply(unifiedReplyText, oosFacts)
                : null;
              const oosReply = validOos ? validOos : (await phraseSellerReply(oosFacts, conversationId)).text;
              await channelAdapter.sendText(conversationId, oosReply);
            } else {
              slots.matchedProductId = directCatalogHit.id;
              slots.matchedProductName = directCatalogHit.name;
              slots.visionStatus = "matched";
              delete slots.policyProductId;
              await ensureProductPolicy(supabase, slots);
              captureOptionAnswer(slots, combinedText);
              const text = await phraseMatchCaption(
                slots,
                directCatalogHit.name,
                directCatalogHit.priceMillimes,
                combinedText,
                conversationId,
                {
                  stock: directCatalogHit.stock,
                  shopContext: ecommerceKnowledge.promptBlock,
                  conversationHistory,
                  allowedExtraMillimes: ecommerceKnowledge.allowedCatalogMillimes,
                  precomputedReply: unifiedReplyText,
                  controls: activeControls,
                },
              );
              const { data: primaryImg } = await supabase
                .from("product_images")
                .select("source_path, crop_path")
                .eq("product_id", directCatalogHit.id)
                .eq("is_primary", true)
                .maybeSingle();
              const photo = primaryImg
                ? catalogPhotoPath({
                  sourcePath: (primaryImg as { source_path?: string | null }).source_path,
                  cropPath: (primaryImg as { crop_path?: string | null }).crop_path,
                })
                : null;
              if (photo) await channelAdapter.sendImage(conversationId, photo, text);
              else await channelAdapter.sendText(conversationId, text);

              if (!isProductQuestion(slots) && nextAction(slots) === "need_size") {
                try {
                  const { data: varRows } = await supabase
                    .from("product_variants")
                    .select("size, color, option_values, stock")
                    .eq("product_id", directCatalogHit.id);
                  const buttons = buildInStockOptionButtons(
                    (varRows ?? []) as Array<{ size?: string | null; color?: string | null; option_values?: Record<string, unknown> | null; stock: number }>,
                  );
                  if (buttons.length > 0) {
                    await channelAdapter.sendButtons(
                      conversationId,
                      localizedCheckoutText("size_buttons_prompt", langOf(slots), scriptOf(slots)),
                      buttons,
                    );
                  }
                } catch {
                  // Optional quick buttons
                }
              }
            }
            visionHandled = true;
          } else if (typeof slots.productDescriptionEn === "string" && slots.productDescriptionEn) {
            // Fuzzy text-only description: embedding search into catalog index.
            const { match, embedding } = await matchByDescription({
              supabase,
              merchantId,
              descriptionEn: slots.productDescriptionEn,
              conversationId,
            });
            await logEvent(conversationId, "vision.textMatch", {
              description: slots.productDescriptionEn,
              decision: match.decision,
            });
            await applyMatch(match, { embedding });
            visionHandled = true;
          }
        }
      } catch (err) {
        // Vision must never kill the turn: log and fall back to the Day-2 ack.
        await logEvent(conversationId, "vision.error", {
          error: err instanceof Error ? err.message : String(err),
        });
        visionHandled = false;
      }

      if (visionHandled) {
        await saveAndLog("vision");
        // Buyer may have given every slot in the matching turn itself:
        // advance straight to pin/summary instead of stopping at the match.
        const action = nextAction(slots);
        if (!isProductQuestion(slots) && (action === "need_pin" || action === "need_summary")) {
          // progressCheckout persists slots itself (pin/summary writes carry
          // their own slot updates) — do not overwrite with the stale copy.
          await progressCheckout().catch(() => false);
        }
        return;
      }

      // Checkout transitions (negotiation, pin, summary) run before the
      // generic question/ack replies; price/stock questions keep priority.
      if (
        typeof slots.matchedProductId === "string" &&
        result.primaryIntent !== "ask_price" &&
        result.primaryIntent !== "ask_stock"
      ) {
        const handled = await progressCheckout().catch(async (err) => {
          await logEvent(conversationId, "checkout.error", {
            error: err instanceof Error ? err.message : String(err),
          });
          return false;
        });
        if (handled) {
          // progressCheckout already persisted the turn's slots at entry.
          await supabase.from("conversations").update({ updated_at: burstCursor }).eq("id", conversationId);
          await logEvent(conversationId, "checkout.handled", { reply: "checkout", template: "day5-checkout" });
          return;
        }
      }

      // Direct questions (price, stock) are answered before any slot is
      // chased: the buyer asked something specific, so reply to that first.
      const matchedId = typeof slots.matchedProductId === "string" ? slots.matchedProductId : null;
      const { data: matchedProduct } = matchedId
        ? await supabase
          .from("products")
          .select("name, price_millimes, stock")
          .eq("id", matchedId)
          .eq("merchant_id", merchantId)
          .maybeSingle()
        : { data: null };
      if (matchedProduct && isProductQuestion(slots) && typeof slots.variantId === "string") {
        const { data: variant } = await supabase.from("product_variants").select("price_millimes, stock")
          .eq("product_id", matchedId).eq("id", slots.variantId).maybeSingle();
        if (variant) {
          matchedProduct.stock = variant.stock;
          matchedProduct.price_millimes = variant.price_millimes ?? matchedProduct.price_millimes;
        } else {
          await supabase.from("conversations").update({ slots, updated_at: burstCursor }).eq("id", conversationId);
          await channelAdapter.sendText(conversationId, assistanceReply("ask_policy", false, isArabicDerja(slots) ? "ar" : langOf(slots)));
          return;
        }
      }
      if (matchedProduct && isProductQuestion(slots) && slots.optionStockout) {
        await supabase.from("conversations").update({ slots, updated_at: burstCursor }).eq("id", conversationId);
        await channelAdapter.sendText(conversationId, nextQuestion(slots));
        return;
      }

      if (
        result.primaryIntent === "ask_price" ||
        result.primaryIntent === "ask_stock" ||
        result.primaryIntent === "bargain"
      ) {
        await supabase
          .from("conversations")
          .update({ slots, updated_at: burstCursor })
          .eq("id", conversationId);
        if (matchedProduct && result.primaryIntent === "bargain") {
          const reply =
            firewallChecked(
              `Fhemt elli t7eb soum a9al. El ${matchedProduct.name as string} soumou ${formatMillimesForChat(matchedProduct.price_millimes as number)} — ken ysa3dek nkammlou bih hakka, walla nchoufou el soum el akher ma3a el vendeur.`,
              [matchedProduct.price_millimes as number],
            ) ?? "Fhemt elli t7eb soum a9al. Nkammlou w nchoufou el soum m3a el vendeur?";
          const delivery = await channelAdapter.sendText(conversationId, reply);
          if (delivery.ok) await logEvent(conversationId, "reply.sent", { reply, template: "bargain-ack" });
        } else if (matchedProduct && result.primaryIntent === "ask_price") {
          const fallback =
            firewallChecked(
              buildPriceReply(
                matchedProduct.name as string,
                matchedProduct.price_millimes as number,
                slots,
                matchedProduct.stock as number,
              ),
              [matchedProduct.price_millimes as number],
            ) ?? formatMillimesForChat(matchedProduct.price_millimes as number);
          const priceFacts: SellerReplyFacts = {
            situation: "price_answer",
            askBundle: nextAskBundle(slots),
            sizeAsk: sizeAskFor(slots),
            buyerText: combinedText,
            productName: matchedProduct.name as string,
            priceMillimes: matchedProduct.price_millimes as number,
            stock: matchedProduct.stock as number,
            size: typeof slots.size === "string" ? slots.size : null,
            quantity: typeof slots.quantity === "number" ? slots.quantity : null,
            governorate: typeof slots.governorate === "string" ? slots.governorate : null,
            hasPhone: typeof slots.phone === "string",
            hasName: typeof slots.customerName === "string",
            nextAction: nextAction(slots),
            askHint: optionAskHint(slots),
            shopContext: ecommerceKnowledge.promptBlock,
            conversationHistory,
            allowedExtraMillimes: ecommerceKnowledge.allowedCatalogMillimes,
            controls: activeControls,
            fallbackText: fallback,
          };
          const validUnifiedPrice = unifiedReplyText
            ? validateSellerCandidateReply(unifiedReplyText, priceFacts)
            : null;
          const phrased = validUnifiedPrice
            ? { text: validUnifiedPrice, source: "unified" as const }
            : await phraseSellerReply(priceFacts, conversationId);
          const delivery = await channelAdapter.sendText(conversationId, phrased.text);
          if (delivery.ok) await logEvent(conversationId, "reply.sent", { reply: phrased.text, template: `price-${phrased.source}` });
        } else if (matchedProduct) {
          const fallback = buildStockReply(matchedProduct.name as string, matchedProduct.stock as number, slots);
          const stockFacts: SellerReplyFacts = {
            situation: "stock_answer",
            askBundle: nextAskBundle(slots),
            sizeAsk: sizeAskFor(slots),
            buyerText: combinedText,
            productName: matchedProduct.name as string,
            priceMillimes: matchedProduct.price_millimes as number,
            stock: matchedProduct.stock as number,
            size: typeof slots.size === "string" ? slots.size : null,
            quantity: typeof slots.quantity === "number" ? slots.quantity : null,
            governorate: typeof slots.governorate === "string" ? slots.governorate : null,
            hasPhone: typeof slots.phone === "string",
            hasName: typeof slots.customerName === "string",
            nextAction: nextAction(slots),
            askHint: optionAskHint(slots),
            shopContext: ecommerceKnowledge.promptBlock,
            conversationHistory,
            allowedExtraMillimes: ecommerceKnowledge.allowedCatalogMillimes,
            controls: activeControls,
            fallbackText: fallback,
          };
          const validUnifiedStock = unifiedReplyText
            ? validateSellerCandidateReply(unifiedReplyText, stockFacts)
            : null;
          const phrased = validUnifiedStock
            ? { text: validUnifiedStock, source: "unified" as const }
            : await phraseSellerReply(stockFacts, conversationId);
          const delivery = await channelAdapter.sendText(conversationId, phrased.text);
          if (delivery.ok) await logEvent(conversationId, "reply.sent", { reply: phrased.text, template: `stock-${phrased.source}` });
        } else {
          const fallbackClarify =
            result.primaryIntent === "ask_stock"
              ? "Marhba bik! Ab3atli taswirt el produit walla ousifhouli, w n9ollek fisa3 ken mawjoud fel stock."
              : "Marhba bik! Bch na3tik el soum el sahih, ab3atli taswirt el produit walla ousifhouli (el loun w el modèle).";
          const clarifyFacts: SellerReplyFacts = {
            situation: "general_qa",
            buyerText: combinedText,
            nextAction: nextAction(slots),
            shopContext: ecommerceKnowledge.promptBlock,
            conversationHistory,
            allowedExtraMillimes: ecommerceKnowledge.allowedCatalogMillimes,
            controls: activeControls,
            fallbackText: fallbackClarify,
          };
          const validUnifiedClarify = unifiedReplyText
            ? validateSellerCandidateReply(unifiedReplyText, clarifyFacts)
            : null;
          const phrased = validUnifiedClarify
            ? { text: validUnifiedClarify, source: "unified" as const }
            : await phraseSellerReply(clarifyFacts, conversationId);
          const delivery = await channelAdapter.sendText(conversationId, phrased.text);
          if (delivery.ok) await logEvent(conversationId, "reply.sent", { reply: phrased.text, template: `question-clarify-${phrased.source}` });
        }
        return;
      }

      await supabase
        .from("conversations")
        .update({ slots, updated_at: burstCursor })
        .eq("id", conversationId);

      const fallbackAck = buildAck(slots, imageCount > 0, hadAudio);
      const ackSituation: SellerReplyFacts["situation"] =
        result.primaryIntent === "greeting"
          ? "greeting"
          : !slots.matchedProductId && (result.primaryIntent === "other" || result.primaryIntent === "off_topic")
            ? "general_qa"
            : "collect_slot";

      const currentQty = typeof slots.quantity === "number" && slots.quantity > 0 ? slots.quantity : 1;
      const matchedPriceMillimes = matchedProduct ? (matchedProduct.price_millimes as number) : null;
      const matchedStockCount = matchedProduct ? (matchedProduct.stock as number) : null;
      const freeDeliveryNudge =
        matchedPriceMillimes !== null && slots.summaryPending !== true
          ? computeFreeDeliveryNudge({
            subtotalMillimes: matchedPriceMillimes * currentQty,
            freeDeliveryThresholdMillimes: ecommerceKnowledge.freeDeliveryThresholdMillimes,
            catalogIndex: ecommerceKnowledge.catalogIndex,
            excludeProductId: matchedId,
          })
          : null;
      const ackAllowedExtra = [
        ...ecommerceKnowledge.allowedCatalogMillimes,
        ...(freeDeliveryNudge ? [freeDeliveryNudge.remainingMillimes, freeDeliveryNudge.thresholdMillimes] : []),
      ];

      const ackFacts: SellerReplyFacts = {
        situation: ackSituation,
        askBundle: nextAskBundle(slots),
        sizeAsk: sizeAskFor(slots),
        buyerText: combinedText,
        productName:
          (typeof slots.matchedProductName === "string" ? slots.matchedProductName : null) ??
          (matchedProduct ? (matchedProduct.name as string) : null),
        priceMillimes: matchedPriceMillimes,
        stock: matchedStockCount,
        lowStockCount: matchedStockCount !== null && matchedStockCount > 0 && matchedStockCount <= 3 ? matchedStockCount : null,
        freeDeliveryHint: freeDeliveryNudge ? formatFreeDeliveryHint(freeDeliveryNudge) : null,
        hesitationHint,
        size: typeof slots.size === "string" ? slots.size : null,
        quantity: typeof slots.quantity === "number" ? slots.quantity : null,
        governorate: typeof slots.governorate === "string" ? slots.governorate : null,
        hasPhone: typeof slots.phone === "string",
        hasName: typeof slots.customerName === "string",
        nextAction: nextAction(slots),
        askHint: optionAskHint(slots),
        shopContext: ecommerceKnowledge.promptBlock,
        conversationHistory,
        allowedExtraMillimes: ackAllowedExtra,
        controls: activeControls,
        fallbackText: fallbackAck,
      };
      const validUnifiedAck = unifiedReplyText
        ? validateSellerCandidateReply(unifiedReplyText, ackFacts)
        : null;
      const phrasedAck = validUnifiedAck
        ? { text: validUnifiedAck, source: "unified" as const }
        : await phraseSellerReply(ackFacts, conversationId);
      const delivery = await channelAdapter.sendText(conversationId, phrasedAck.text);
      if (delivery.ok) await logEvent(conversationId, "reply.sent", { reply: phrasedAck.text, template: `ack-${phrasedAck.source}` });
    });
  } finally {
    clearSellerVoice(conversationId);
    running.delete(conversationId);
    if (pendingRerun.has(conversationId)) {
      pendingRerun.delete(conversationId);
      void runTurn(conversationId).catch((err) => {
        console.error(`[handleTurn] rerun ${conversationId}:`, err);
      });
    }
  }
}

import type { ProSalesStyle } from "@/lib/context/ai-controls";
import type { BuyerLanguage, TextScript } from "@/lib/domain/language";
import type {
  ProCategory,
  ProConversationPosture,
  ProLeadStage,
  ProProfileRow,
  ProServiceRow,
} from "./types";

/**
 * Deterministic Creator & Professional Conversation Posture, Capability-First Gate,
 * Progressive Intake Selector, Lower-Tier Package Rescue, and Lead Scoring Engine.
 *
 * Non-negotiable principle (AGENTS.md): Model proposes, code decides.
 * - Never sound pushy or try to sell when a sender just wants to chat, connect,
 *   or ask a straightforward informational question.
 * - Always verify capabilities against actual `pro_services` & profile before offering anything.
 * - Never collect all 4-5 intake fields in one wall-of-text interrogation.
 */

export type CapabilityFitStatus =
  | "matched_service"
  | "broad_discovery"
  | "outside_scope"
  | "not_applicable";

export type ProMissingField =
  | "service"
  | "clientName"
  | "clientPhone"
  | "requestedDate"
  | "locationOrVenue"
  | "scopeSummary";

export interface ProPostureInput {
  text: string;
  intent: string;
  wantsToBookOrBuy?: boolean;
  requestedCapabilityOutsideServices?: boolean;
  matchedService: ProServiceRow | null;
  priorServiceId: string | null;
  proposedBudgetMillimes: number | null;
  asksDiscountOrGifted: boolean;
  hasExistingInquiry: boolean;
  preset: ProCategory;
  salesStyle?: ProSalesStyle;
}

export interface ProPostureDecision {
  posture: ProConversationPosture;
  capabilityFit: CapabilityFitStatus;
  allowPricing: boolean;
  allowIntakeAsk: boolean;
  shouldUpsertInquiry: boolean;
  askedPriceExplicitly: boolean;
}

export const PRICE_ASK_REGEX =
  /\b(?:b9addech|b9adech|combien|prix|tarif|tarifs|soum|rate|rates|price|pricing|how\s+much|devis|budget|forfait|pack|packs|honoraires)\b|بقداش|قداش|سعر|أسعار|شحال/i;

const BOOKING_OR_HIRE_REGEX =
  /\b(?:n[7h]eb\s+(?:na7jez|n9ayed|rendez[\s-]*vous|rdv|consultation|tournage|shooting|pack|devis|collab|nkhdem\s+m3ak)|je\s+(?:veux|voudrais|souhaite)\s+(?:r[eé]server|prendre\s+(?:un\s+)?(?:rdv|rendez[\s-]*vous)|un\s+devis|travailler\s+avec|collaborer)|book|reserve|(?:want|need|make|schedule) (?:an )?appointment|hire\s+you|work\s+with\s+you|disponible\s+le|dispo\s+(?:demain|ghodwa|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|\d))\b|نحب\s*(?:نحجز|موعد|تصوير|تورناج|خدمة|كولاب|نخدم\s*معاك)|أريد\s*حجز/i;

const CASUAL_CONNECT_REGEX =
  /^(?:(?:ahla|ahlan|marhba|merhba|mar7ba|salut|bonjour|bonsoir|hello|hi|hey|slm|salem|salam|cc|coucou|aslema|asslema|أهلا|اهلا|سلام|مرحبا|عسلامة)(?:\s+(?:bik|bikoum|khoya|khouya|okhti|docteur|doc|dr\.?|[A-Za-zÀ-ÿ\u0600-\u06FF]{2,18}))?|(?:labes|cv|ça\s+va|ca\s+va|kifek|kifach\s+el\s+a7wel|chnowa\s+a7welek|wach\s+ra7tek|how\s+are\s+you|comment\s+(?:vas[\s-]*tu|allez[\s-]*vous)|شنوة\s+أحوالك|لاباس|كيفك)|(?:juste\s+(?:pour\s+)?(?:dire\s+bonjour|passer\s+un\s+coucou|discuter|parler|faire\s+connaissance)|n7eb\s+(?:na7ki|nahki|net3arref|nt3arref)\s*(?:chwaya|m3ak)?|just\s+(?:wanted\s+to\s+)?(?:say\s+hi|chat|connect|talk)|نحب\s+نحكي\s+معاك\s+شوية|جيست\s+نسلم|merci\s+barcha|3aychek\s+barcha|bravo|respect|yar7am\s+weldik|يعطيك\s+الصحة|برافو))[\s!?.،,؟]*$/i;

const CAPABILITY_ASK_REGEX =
  /\b(?:chnowa\s+(?:takhdem|tekhdem|ta3mel|taamel|les\s+services|el\s+services)|chnia\s+(?:khedmtek|les\s+services)|est[\s-]*ce\s+que\s+(?:tu|vous)\s+(?:fais|faites|proposes?|proposez|travailles?|travaillez)|qu['’]est[\s-]*ce\s+que\s+(?:tu|vous)\s+(?:fais|faites|proposes?|proposez)|what\s+do\s+you\s+(?:do|offer)|do\s+you\s+(?:do|offer|handle|make)|tnejem\s+(?:ta3mel|takhdem|t3awenni)|تنجم\s+تعمل|شنوة\s+(?:تخدم|الخدمات|تعمل)|هل\s+تقدم)\b/i;

const PURE_INFO_QUESTION_REGEX =
  /\b(?:win\s+(?:el\s+)?(?:cabinet|studio|adresse|blasa)|adresse|localisation|maps|pin|parking|stationnement|horaire|horaires|heures|wa9tech\s+(?:t7el|t7ellou|msaker)|t7ell?ou|ma7loulin|open|opening hours|ouvert(?:s|es?)?|ferm[eé]|cnam|assurance|mutuelle|carte\s+bancaire|flouci|d17|showreel|portfolio|media\s+kit|lien|link|question|juste\s+une\s+question|sou2el)\b|سؤال|وين\s+(?:العيادة|الستوديو|العنوان)|موقف|ساعات\s+العمل|وقتاش\s+تحل|محلولين|تحلو/i;

export function isClinicInformationQuestion(text: string) {
  return (PRICE_ASK_REGEX.test(text) || PURE_INFO_QUESTION_REGEX.test(text)) &&
    !BOOKING_OR_HIRE_REGEX.test(text) && !/\b(?:prendre (?:un )?rdv|r[eé]server|na7jez|n9ayed|schedule|reschedule)\b|نحجز|نقيّد/i.test(text);
}

const AVAILABILITY_ASK_REGEX =
  /\b(?:wa9tech\s+(?:disponible|dispo|feregh|fadh[iy]|tnajem)|quand\s+(?:[eê]tes[\s-]*vous|es[\s-]*tu)\s+(?:disponible|dispo|libre)|vos\s+disponibilit[eé]s|quel(?:s)?\s+cr[eé]neau|when\s+are\s+you\s+(?:available|free)|open\s+slots?|وقتاش\s+(?:متفرغ|تكون\s+ديسبو|عندك\s+وقت)|الأوقات\s+المتاحة)\b/i;

/**
 * Common requests clearly outside a profession's preset services unless the owner
 * explicitly added a matching service in `pro_services` or bio.
 */
const OUTSIDE_SCOPE_HINTS: Record<ProCategory, RegExp> = {
  doctor:
    /\b(?:implant\s+dentaire|dentiste|orthodont|chirurgie\s+esth[eé]tique|rhinoplastie|botox|filler|v[eé]t[eé]rinaire|avocat|notaire|plombier|تجميل|تقويم\s+الأسنان|زراعة\s+أسنان|بيطري)\b/i,
  real_estate: /\b(?:diagnosis|prescription|ordonnance)\b/i,
  cameraman:
    /\b(?:d[eé]veloppement\s+web|site\s+web|application\s+mobile|logo\s+design|comptabilit[eé]|avocat|m[eé]decin|livraison\s+repas|موقع\s+ويب|تصميم\s+لوغو|تطبيق\s+موبايل)\b/i,
  creator:
    /\b(?:d[eé]veloppement\s+web|application\s+mobile|r[eé]paration\s+t[eé]l[eé]phone|livraison\s+colis|comptable|avocat|تطبيق\s+موبايل|تصليح)\b/i,
  custom: /\b(?:chirurgie|prescription\s+m[eé]dicale|ordonnance)\b/i,
};

export function asksForAvailabilitySlots(text: string): boolean {
  return AVAILABILITY_ASK_REGEX.test(text);
}

export function isCasualGreetingOrConnect(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (CASUAL_CONNECT_REGEX.test(trimmed)) return true;
  // Short friendly phrases with zero commercial/booking tokens
  if (
    trimmed.length <= 65 &&
    !PRICE_ASK_REGEX.test(trimmed) &&
    !BOOKING_OR_HIRE_REGEX.test(trimmed) &&
    !PURE_INFO_QUESTION_REGEX.test(trimmed) &&
    !CAPABILITY_ASK_REGEX.test(trimmed) &&
    /\b(?:ahla|marhba|salut|bonjour|bonsoir|hello|hi|hey|salam|aslema|labes|kifek|merci|3aychek|bravo|n7eb\s+na7ki|just\s+saying\s+hi|juste\s+discuter|سلام|أهلا|عسلامة|لاباس|يعطيك\s+الصحة)\b/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  return false;
}

export function evaluateCapabilityFit(
  text: string,
  matchedService: ProServiceRow | null,
  services: ProServiceRow[],
  profile: Pick<ProProfileRow, "profession_preset" | "bio" | "headline">,
  modelOutsideFlag = false,
): CapabilityFitStatus {
  if (matchedService) return "matched_service";

  const clean = text.trim();
  const capabilityCatalogText = [
    profile.headline,
    profile.bio,
    ...services.map((s) => `${s.title} ${s.category} ${s.description} ${s.deliverables.join(" ")}`),
  ]
    .join(" ")
    .toLowerCase();

  if (modelOutsideFlag) {
    return "outside_scope";
  }

  const presetPattern = OUTSIDE_SCOPE_HINTS[profile.profession_preset];
  const outsideMatch = clean.match(presetPattern);
  if (outsideMatch && !capabilityCatalogText.includes(outsideMatch[0].toLowerCase())) {
    return "outside_scope";
  }

  if (CAPABILITY_ASK_REGEX.test(clean)) {
    return "broad_discovery";
  }

  return "not_applicable";
}

/**
 * Deterministic conversation posture resolver for Creator & Pro accounts.
 * Ensures casual messages and pure Q&A NEVER get hit with a sales pitch or intake form.
 */
export function resolveProConversationPosture(
  input: ProPostureInput,
  services: ProServiceRow[],
  profile: Pick<ProProfileRow, "profession_preset" | "bio" | "headline">,
): ProPostureDecision {
  const clean = input.text.trim();
  const askedPrice = PRICE_ASK_REGEX.test(clean);
  const explicitBookSignal =
    input.wantsToBookOrBuy === true ||
    BOOKING_OR_HIRE_REGEX.test(clean) ||
    input.asksDiscountOrGifted ||
    input.proposedBudgetMillimes !== null;

  const capabilityFit = evaluateCapabilityFit(
    clean,
    input.matchedService,
    services,
    profile,
    input.requestedCapabilityOutsideServices === true,
  );

  // 1. Outside scope always stays honest & non-pushy — never fabricate or force an irrelevant service.
  if (capabilityFit === "outside_scope" && !input.matchedService) {
    return {
      posture: "capability_check",
      capabilityFit: "outside_scope",
      allowPricing: false,
      allowIntakeAsk: false,
      shouldUpsertInquiry: false,
      askedPriceExplicitly: askedPrice,
    };
  }

  // 2. Explicit commercial / booking / negotiation / ongoing active inquiry turn -> active_lead
  // A known service or an earlier inquiry gives context, not permission to
  // start booking when a patient is only asking about a fee or clinic policy.
  if (input.preset === "doctor" && isClinicInformationQuestion(clean) &&
      !input.asksDiscountOrGifted && input.proposedBudgetMillimes === null) {
    return {
      posture: "info_only",
      capabilityFit,
      allowPricing: askedPrice,
      allowIntakeAsk: false,
      shouldUpsertInquiry: false,
      askedPriceExplicitly: askedPrice,
    };
  }

  const commercialIntent =
    input.intent === "service_inquiry" ||
    input.intent === "rate_negotiation" ||
    input.intent === "brand_opportunity";

  if (
    commercialIntent ||
    explicitBookSignal ||
    askedPrice ||
    (input.matchedService !== null && input.intent !== "ask_location" && input.intent !== "general_question") ||
    (input.hasExistingInquiry && !isCasualGreetingOrConnect(clean) && input.intent !== "fan_message")
  ) {
    return {
      posture: "active_lead",
      capabilityFit: input.matchedService ? "matched_service" : capabilityFit,
      allowPricing: true,
      allowIntakeAsk: true,
      shouldUpsertInquiry: true,
      askedPriceExplicitly: askedPrice,
    };
  }

  // 3. Asking what the Pro offers / can do -> capability_check (qualify first before dumping prices/forms)
  if (input.intent === "capability_check" || capabilityFit === "broad_discovery") {
    return {
      posture: "capability_check",
      capabilityFit: "broad_discovery",
      allowPricing: askedPrice,
      allowIntakeAsk: false,
      shouldUpsertInquiry: false,
      askedPriceExplicitly: askedPrice,
    };
  }

  // 4. Pure casual chat / greeting / fan love / connection -> ZERO sales pitch!
  if (
    input.intent === "fan_message" ||
    input.intent === "greeting" ||
    input.intent === "casual_chat" ||
    isCasualGreetingOrConnect(clean)
  ) {
    return {
      posture: "casual_connect",
      capabilityFit: "not_applicable",
      allowPricing: false,
      allowIntakeAsk: false,
      shouldUpsertInquiry: false,
      askedPriceExplicitly: false,
    };
  }

  // 5. Pure informational question (location, parking, hours, CNAM, FAQ) -> answer cleanly, zero push!
  if (
    input.intent === "ask_location" ||
    input.intent === "general_question" ||
    PURE_INFO_QUESTION_REGEX.test(clean) ||
    clean.includes("?") ||
    clean.includes("؟")
  ) {
    return {
      posture: "info_only",
      capabilityFit: "not_applicable",
      allowPricing: askedPrice,
      allowIntakeAsk: false,
      shouldUpsertInquiry: false,
      askedPriceExplicitly: askedPrice,
    };
  }

  // Default for ambiguous / conversational turns: friendly info/connect rather than hard-selling.
  return {
    posture: input.salesStyle === "direct" ? "capability_check" : "info_only",
    capabilityFit: "not_applicable",
    allowPricing: false,
    allowIntakeAsk: false,
    shouldUpsertInquiry: false,
    askedPriceExplicitly: false,
  };
}

/**
 * Progressive conversational intake: never interrogate the client with 4+ fields at once.
 * Returns at most 2 natural fields to ask in the current turn:
 * - Beat 1: scope + date/venue (understand the need & timing first)
 * - Beat 2: name + phone (lock the booking / send details once scope is clear)
 */
export function selectProgressiveIntakeFields(
  preset: ProCategory,
  missingFields: ProMissingField[],
): ProMissingField[] {
  if (missingFields.length <= 2) return missingFields;

  if (preset === "doctor") {
    // Beat 1: date + name (or service if unknown); Beat 2: phone
    if (missingFields.includes("service")) return ["service", "requestedDate"].filter((f) => missingFields.includes(f as ProMissingField)) as ProMissingField[];
    const beat1: ProMissingField[] = [];
    if (missingFields.includes("requestedDate")) beat1.push("requestedDate");
    if (missingFields.includes("clientName")) beat1.push("clientName");
    if (beat1.length >= 2) return beat1.slice(0, 2);
    if (missingFields.includes("clientPhone")) beat1.push("clientPhone");
    return beat1.slice(0, 2);
  }

  if (preset === "cameraman") {
    // Beat 1: date + location/venue; Beat 2: phone
    const beat1: ProMissingField[] = [];
    if (missingFields.includes("service")) beat1.push("service");
    if (missingFields.includes("requestedDate")) beat1.push("requestedDate");
    if (beat1.length < 2 && missingFields.includes("locationOrVenue")) beat1.push("locationOrVenue");
    if (beat1.length > 0) return beat1.slice(0, 2);
    return missingFields.slice(0, 2);
  }

  // Creator / Custom: scope + date first, then contact
  const ordered: ProMissingField[] = ["service", "scopeSummary", "requestedDate", "locationOrVenue", "clientName", "clientPhone"];
  return ordered.filter((f) => missingFields.includes(f)).slice(0, 2);
}

const PUSHY_SALES_OR_INTAKE_PATTERN =
  /(?:\+216|num[eé]ro\s+de\s+t[eé]l[eé]phone|votre\s+num[eé]ro|your\s+phone\s+number|numrok|رقم\s*(?:التليفون|الهاتف)|a3tini\s+esmek|donnez[\s-]*moi\s+votre\s+nom|envoyez[\s-]*moi\s+votre\s+nom|pour\s+r[eé]server\s+d[eè]s\s+maintenant|book\s+now|tarif\s+d[eé]marre|nos\s+packs\s+sont|el\s+tarif\s+howa)/i;

/**
 * Deterministic post-LLM validator ensuring casual chats and pure info questions
 * never sound like a pushy salesperson or ask for booking forms/phone numbers.
 */
export function passesNonSalesyGuardrail(
  reply: string,
  posture: ProConversationPosture,
  askedPrice: boolean,
): boolean {
  if (posture === "active_lead") return true;
  if (posture === "info_only" && /(?:numr(?:o|ou)k|num[eé]ro de t[eé]l[eé]phone|esmek|votre num[eé]ro|votre nom|your (?:phone|name)|اسمك|رقم هاتفك|t7eb (?:na7jez|ta7jez|n9ayed)|book now|would you like to book|تحب نحجز|prendre un rdv|pour r[eé]server|souhaitez-vous (?:r[eé]server|prendre))/iu.test(reply)) return false;
  if (posture === "casual_connect" || (posture === "info_only" && !askedPrice)) {
    if (PUSHY_SALES_OR_INTAKE_PATTERN.test(reply)) return false;
  }
  return true;
}

/**
 * Finds a verified lower-priced active service package when a lead proposes a budget
 * below the currently matched service's floor — turns flat rejections into conversions
 * without ever violating any service's floor_millimes.
 */
export function findLowerTierAlternativeService(input: {
  services: ProServiceRow[];
  currentServiceId: string | null;
  proposedBudgetMillimes: number | null;
  currentFloorMillimes: number | null;
}): ProServiceRow | null {
  const { services, currentServiceId, proposedBudgetMillimes, currentFloorMillimes } = input;
  if (services.length < 2 || currentFloorMillimes === null) return null;

  const candidates = services.filter((s) => {
    if (!s.active) return false;
    if (currentServiceId && s.id === currentServiceId) return false;
    if (typeof s.price_millimes !== "number" || s.price_millimes <= 0) return false;
    if (s.price_millimes >= currentFloorMillimes) return false;
    const svcFloor = s.floor_millimes ?? s.price_millimes;
    // Must either fit within the client's budget (+25% stretch) or simply be meaningfully cheaper
    if (proposedBudgetMillimes !== null && proposedBudgetMillimes > 0) {
      return svcFloor <= Math.round(proposedBudgetMillimes * 1.25);
    }
    return true;
  });

  if (candidates.length === 0) return null;
  // Pick the highest-value package that still fits their budget best
  candidates.sort((a, b) => (b.price_millimes ?? 0) - (a.price_millimes ?? 0));
  return candidates[0] ?? null;
}

export interface ProLeadScoreResult {
  score: number; // 0..100
  stage: ProLeadStage;
  reasons: string[];
}

/**
 * Deterministic lead temperature & stage scoring for Creator/Pro conversations.
 */
export function computeProLeadScore(input: {
  posture: ProConversationPosture;
  hasMatchedService: boolean;
  hasPhone: boolean;
  hasName: boolean;
  hasDate: boolean;
  hasLocation: boolean;
  hasCalendarBooked: boolean;
  isBrandOpportunity: boolean;
  proposedBudgetMillimes: number | null;
  minFloorMillimes: number | null;
  intakeComplete: boolean;
}): ProLeadScoreResult {
  if (input.hasCalendarBooked) {
    return { score: 96, stage: "booked", reasons: ["Calendar slot booked"] };
  }
  if (input.posture === "casual_connect") {
    return { score: 10, stage: "casual", reasons: ["Casual chat / connection"] };
  }
  if (input.posture === "info_only" && !input.hasMatchedService && !input.hasPhone) {
    return { score: 25, stage: "curious", reasons: ["Informational question"] };
  }

  let score = 20;
  const reasons: string[] = [];

  if (input.hasMatchedService) {
    score += 20;
    reasons.push("Matched service");
  }
  if (input.hasDate) {
    score += 15;
    reasons.push("Requested date shared");
  }
  if (input.hasPhone) {
    score += 20;
    reasons.push("Phone captured");
  }
  if (input.hasName) {
    score += 5;
  }
  if (input.hasLocation) {
    score += 5;
  }
  if (input.isBrandOpportunity) {
    score += 15;
    reasons.push("Commercial/brand brief");
  }
  if (
    input.proposedBudgetMillimes !== null &&
    input.minFloorMillimes !== null &&
    input.proposedBudgetMillimes >= input.minFloorMillimes
  ) {
    score += 15;
    reasons.push("Budget meets or exceeds floor");
  }
  if (input.intakeComplete) {
    score += 10;
    reasons.push("Intake details complete");
  }

  const clamped = Math.max(0, Math.min(100, score));
  const stage: ProLeadStage =
    clamped >= 75 ? "hot" : clamped >= 45 ? "qualified" : "curious";

  return { score: clamped, stage, reasons };
}

/**
 * Warm, completely non-salesy fallback templates for casual chats, pure info questions,
 * and honest outside-scope capability clarifications.
 */
export function buildNonSalesyProReply(input: {
  posture: Exclude<ProConversationPosture, "active_lead">;
  capabilityFit: CapabilityFitStatus;
  profile: Pick<ProProfileRow, "display_name" | "headline" | "clinic_or_studio_address" | "location_city">;
  services: ProServiceRow[];
  askedLocation: boolean;
  language: BuyerLanguage;
  script: TextScript | null;
}): string {
  const { posture, capabilityFit, profile, services, askedLocation, language, script } = input;
  const isArDerja = language === "derja" && script === "arabic";

  if (posture === "casual_connect") {
    if (isArDerja) {
      return `أهلا وسهلا بيك! لاباس الحمد لله، مرحبا بيك في كل وقت. شنوة أحوالك، كيفاش نجم نعاونك اليوم؟`;
    }
    if (language === "fr") {
      return `Bonjour ! Merci pour votre message, ça fait plaisir. Comment puis-je vous aider aujourd'hui ?`;
    }
    if (language === "ar") {
      return `أهلاً وسهلاً بك! شكراً على رسالتك، يسعدني التواصل معك. كيف يمكنني مساعدتك اليوم؟`;
    }
    if (language === "en") {
      return `Hey! Thanks for reaching out, great to hear from you. How can I help today?`;
    }
    return `Ahla w sahla bik! Labes hamdoullah, farra7tni b messagek. Kifeh najem n3awnek el youm?`;
  }

  if (posture === "capability_check" && capabilityFit === "outside_scope") {
    const shortScope = services.slice(0, 3).map((s) => s.title).join(", ") || profile.headline;
    if (isArDerja) {
      return `عيشك على سؤالك! الحقيقة هذي موش من ضمن الخدمات اللي نعملها عند ${profile.display_name}. نحنا نخدمو أساساً في: ${shortScope}. كان حاجتك بحاجة من هذوما مرحبا بيك في أي وقت!`;
    }
    if (language === "fr") {
      return `Merci pour votre message ! Pour être tout à fait transparent, cela ne fait pas partie de ce que ${profile.display_name} propose. Nous intervenons surtout sur : ${shortScope}. N'hésitez pas si vous avez besoin d'aide sur l'un de ces sujets.`;
    }
    if (language === "ar") {
      return `شكراً لتواصلك! بكل صراحة، هذه الخدمة غير متوفرة لدينا لدى ${profile.display_name}. نحن نركز على: ${shortScope}. يسعدنا مساعدتك إذا احتجت لأي منها.`;
    }
    if (language === "en") {
      return `Thanks for asking! To be upfront, that's outside what ${profile.display_name} offers. We focus on: ${shortScope}. Happy to help anytime if one of those fits what you need!`;
    }
    return `3aychek 3al sou2el! Bel sara7a hedhi mouch mel khadmet elli na3mlouha 3and ${profile.display_name}. Nkhdmou akther 3la: ${shortScope}. Marhba bik ken 7ajtek b 7aja men hedhouma!`;
  }

  if (posture === "capability_check") {
    const serviceNames = services.slice(0, 3).map((s) => s.title).join(" · ") || profile.headline;
    if (isArDerja) {
      return `مرحبا بيك! عند ${profile.display_name} نعاونو في: ${serviceNames}. قلي برك شنوة بالضبط اللي تلوج عليه باش نشوف كان نجم نعاونك فيه.`;
    }
    if (language === "fr") {
      return `Bonjour ! Chez ${profile.display_name}, nous accompagnons surtout sur : ${serviceNames}. Dites-moi simplement ce que vous avez en tête pour voir si je peux vous aider.`;
    }
    if (language === "ar") {
      return `مرحباً بك! لدى ${profile.display_name} نقدم: ${serviceNames}. أخبرني فقط بما تبحث عنه لنرى كيف يمكننا مساعدتك.`;
    }
    if (language === "en") {
      return `Hi! At ${profile.display_name}, we help with: ${serviceNames}. Tell me a bit about what you're looking for so I can see how we can help.`;
    }
    return `Marhba bik! 3and ${profile.display_name} n3awnou fi: ${serviceNames}. 9olli bark chnowa bel dabt elli tlawej 3lih bch nchouf ken najem n3awnek fih.`;
  }

  // posture === "info_only"
  if (askedLocation && profile.clinic_or_studio_address) {
    if (isArDerja) {
      return `تلقانا في ${profile.clinic_or_studio_address}.`;
    }
    if (language === "fr") {
      return `On est au ${profile.clinic_or_studio_address}.`;
    }
    if (language === "ar") {
      return `عنواننا ${profile.clinic_or_studio_address}.`;
    }
    if (language === "en") {
      return `We’re at ${profile.clinic_or_studio_address}.`;
    }
    return `Tal9ana fi ${profile.clinic_or_studio_address}.`;
  }

  if (isArDerja) {
    return `أهلا بيك! مرحبا بسؤالك — نجم نعاونك بالمعلومات اللي عندي على ${profile.display_name}. قلي شنوة بالضبط تحب تعرف؟`;
  }
  if (language === "fr") {
    return `Bonjour ! Avec plaisir — que souhaitez-vous savoir exactement au sujet de ${profile.display_name} ?`;
  }
  if (language === "ar") {
    return `مرحباً بك! يسعدني الإجابة — ما الذي تود معرفته بالتحديد عن ${profile.display_name}؟`;
  }
  if (language === "en") {
    return `Hi! Happy to help — what would you like to know about ${profile.display_name}?`;
  }
  return `Ahla bik! B kol sorour — chnowa bel dabt t7eb ta3ref 3la ${profile.display_name}?`;
}

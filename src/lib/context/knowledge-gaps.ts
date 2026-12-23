import { randomUUID } from "node:crypto";
import { channelAdapter } from "@/lib/channels";
import type { BuyerLanguage, TextScript } from "@/lib/domain/language";
import { logEvent } from "@/lib/pipeline/events";
import { dispatchProAlertNotifications } from "@/lib/pro/notify";
import type { ProProfileRow } from "@/lib/pro/types";
import type { createAdminClient } from "@/lib/supabase/admin";
import { addContextEntry, type ContextCategory } from "./workspace-context";

type AdminClient = ReturnType<typeof createAdminClient>;

/**
 * Knowledge-Only Guardrail + Recurring Unanswered Question Detection & Owner Alert Loop.
 *
 * Shared across BOTH E-Commerce and Creator/Pro workspaces:
 * 1. Detects when a sender asks a factual/policy/capability question NOT covered in
 *    Verified Workspace Knowledge (combining structured LLM signal + deterministic domain check).
 * 2. Prevents hallucinated yes/no answers when `strictKnowledgeOnly` is enabled.
 * 3. Clusters recurring unanswered questions by normalized topic key / token overlap,
 *    escalating an urgent owner alert once `ask_count >= threshold`.
 * 4. Lets the owner answer ONCE -> saves directly to `workspace_context_entries` so the
 *    AI knows it permanently + optionally replies to waiting senders on owner click.
 */

export interface KnowledgeGapSample {
  conversationId: string;
  text: string;
  language: BuyerLanguage;
  script: TextScript | null;
  askedAt: string;
}

export interface WorkspaceKnowledgeGap {
  id: string;
  merchant_id: string;
  topic_key: string;
  canonical_question: string;
  sample_messages: KnowledgeGapSample[];
  waiting_conversation_ids: string[];
  ask_count: number;
  unique_senders_count: number;
  status: "open" | "answered" | "dismissed";
  owner_answer: string | null;
  context_entry_id: string | null;
  alert_id: string | null;
  last_asked_at: string;
  created_at: string;
  updated_at: string;
}

export interface DetectedKnowledgeGap {
  isUnknown: boolean;
  topicKey: string | null;
  canonicalQuestion: string | null;
  source: "deterministic" | "model" | "none";
}

interface KnowledgeTopicRule {
  topicKey: string;
  canonicalQuestion: string;
  askPattern: RegExp;
  coveredPattern: RegExp;
}

/**
 * High-risk factual/policy domains where hallucinating a "yes" or "no" damages trust.
 * If the sender asks about one of these AND the verified workspace knowledge block does
 * not mention it at all, we deterministically catch the knowledge gap (0 LLM calls).
 */
const HIGH_RISK_TOPIC_RULES: KnowledgeTopicRule[] = [
  {
    topicKey: "payment_digital_methods",
    canonicalQuestion: "Do you accept Flouci, D17, bank card, cheque, or installment payments?",
    askPattern:
      /\b(?:flouci|d17|sobflous|edinar|e-dinar|konnect|carte\s+bancaire|carte\s+visa|mastercard|ch[eè]que|virement|facilit[eé]\s+de\s+paiement|en\s+tranches|par\s+tranches|paiement\s+en\s+ligne|paypal|stripe)\b|فلوسي|كارطة\s*بنكية|شيك|بالتقسيط|دفع\s*إلكتروني/i,
    coveredPattern:
      /\b(?:flouci|d17|sobflous|edinar|e-dinar|konnect|carte\s+bancaire|visa|mastercard|ch[eè]que|virement|facilit[eé]|tranches|online\s+payment\s+link|paiement\s+en\s+ligne|paypal|stripe)\b|فلوسي|كارطة|شيك|تقسيط/i,
  },
  {
    topicKey: "insurance_cnam_coverage",
    canonicalQuestion: "Do you accept CNAM or private health insurance (Star, GAT, Maghrebia, mutuelle)?",
    askPattern:
      /\b(?:cnam|mutuelle|assurance|star\s+assurance|maghrebia|gat\s+assurance|comar|carte\s+de\s+soins|rembours[eé]\s+par|tiers\s+payant|conventionn[eé])\b|الكنام|كنام|تأمين|تغطية\s*صحية/i,
    coveredPattern:
      /\b(?:cnam|mutuelle|assurance|star|maghrebia|gat|comar|carte\s+de\s+soins|conventionn[eé]|tiers\s+payant)\b|الكنام|كنام|تأمين/i,
  },
  {
    topicKey: "opening_hours_schedule",
    canonicalQuestion: "What are your exact opening hours and are you open on weekends / Sundays?",
    askPattern:
      /\b(?:wa9tech\s+(?:t7el|t7ellou|tsakrou)|horaire|horaires|heures?\s+d['’]ouverture|ouvert\s+(?:le\s+)?(?:dimanche|vendredi|samedi|soir|nuit)|mahloul(?:in)?\s+(?:el\s+)?(?:a7ad|dimanche|jom3a|sebt)|opening\s+hours|open\s+on\s+sunday)\b|وقتاش\s*(?:تحلو|تسكرو)|ساعات\s*العمل|مفتوح(?:ين)?\s*(?:الأحد|الجمعة)/i,
    coveredPattern:
      /\b(?:horaire|ouvert|ferm[eé]|open|closed|mahloul|msaker|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|mon[–-]fri|mon[–-]sat|\d{1,2}h\s*[–-]\s*\d{1,2}h)\b|ساعات|مفتوح|مسكر/i,
  },
  {
    topicKey: "parking_access",
    canonicalQuestion: "Is parking available near your location / clinic / studio / showroom?",
    askPattern:
      /\b(?:parking|stationnement|garer|win\s+ngari|famma\s+parking)\b|باركينغ|موقف\s*سيارات/i,
    coveredPattern: /\b(?:parking|stationnement|garage)\b|باركينغ|موقف/i,
  },
  {
    topicKey: "international_shipping",
    canonicalQuestion: "Do you ship internationally outside Tunisia (France, Europe, Libya, Algeria, etc.)?",
    askPattern:
      /\b(?:livraison\s+(?:[àa]\s+l['’])?[eé]tranger|livrez?\s+(?:en\s+)?(?:france|europe|alg[eé]rie|libye|maroc|canada|allemagne|italie)|ship\s+(?:abroad|internationally|to\s+france|to\s+europe)|international\s+shipping|tawsil\s+(?:l\s+)?(?:fransa|barra|etranger))\b|توصيل\s*(?:لخارج\s*تونس|لفرنسا|لأوروبا|للخارج)/i,
    coveredPattern:
      /\b(?:international|france|europe|[eé]tranger|dhl|aramex|hors\s+tunisie|abroad|outside\s+tunisia)\b|خارج\s*تونس|دولي/i,
  },
  {
    topicKey: "return_exchange_refund_policy",
    canonicalQuestion: "What is your return, exchange, or refund policy and time window?",
    askPattern:
      /\b(?:remboursement|rembourser|retourner\s+le\s+produit|politique\s+de\s+retour|nrajja3|tarji3|refund|money\s+back|return\s+policy|garantie|warranty|d[eé]lai\s+d['’][eé]change)\b|استرجاع|ارجاع\s*الفلوس|ضمان|سياسة\s*الاسترجاع/i,
    coveredPattern:
      /\b(?:retour|remboursement|refund|return|exchange|[eé]change|garantie|warranty|jours|days)\b|استرجاع|تبديل|ضمان/i,
  },
  {
    topicKey: "physical_showroom_pickup",
    canonicalQuestion: "Do you have a physical store / showroom where clients can try or pick up in person?",
    askPattern:
      /\b(?:showroom|boutique\s+physique|magasin\s+physique|point\s+de\s+vente|essayer\s+sur\s+place|venir\s+sur\s+place|n7eb\s+nji\s+lel\s+boutique|famma\s+(?:boutique|local|mahal|7anout)|pick\s*up\s+in\s+store|try\s+it\s+on)\b|محل|بوتيك|نجي\s*للمحل|نقيس\s*عندكم/i,
    coveredPattern:
      /\b(?:showroom|boutique\s+physique|magasin|local|point\s+de\s+vente|en\s+ligne\s+uniquement|online\s+only|sur\s+place|pickup|adresse)\b|محل|عرض|أونلاين\s*فقط/i,
  },
  {
    topicKey: "product_material_or_specs",
    canonicalQuestion: "What are the exact materials, composition, care instructions, or technical specs?",
    askPattern:
      /\b(?:100%\s*coton|quelle?\s+mati[eè]re|composition|tissu|imperm[eé]able|waterproof|lavage|machine\s+[àa]\s+laver|hypoallerg[eé]nique|bio|certifi[eé]|dimensions?\s+exactes?|poids|grammage|bluetooth|autonomie\s+batterie)\b|قطن|قماش|مادة|ضد\s*الماء|مواصفات/i,
    coveredPattern:
      /\b(?:coton|cotton|polaire|fleece|polyester|cuir|leather|laine|lin|soie|imperm[eé]able|waterproof|lavage|grammage|gsm|cm|mm|kg|batterie|mah|certifi[eé])\b|قطن|قماش|جلد|صوف/i,
  },
  {
    topicKey: "equipment_or_raw_files",
    canonicalQuestion: "What specific camera/gear do you shoot with, or are raw footage / unedited files included?",
    askPattern:
      /\b(?:sony\s*fx|red\s+komodo|arri|canon\s*r5|rushs?\s+bruts?|raw\s+files?|fichiers?\s+bruts?|caisson\s+[eé]tanche|underwater|stabilisateur|micro\s+cravate|lavalier|lighting\s+kit)\b|ملفات\s*خام|كاميرا\s*سوني/i,
    coveredPattern:
      /\b(?:sony|canon|red|arri|fx3|fx6|rushs?|raw\s+files?|fichiers?\s+bruts?|drone|4k|stabilisateur|éclairage|audio\s+pro)\b/i,
  },
  {
    topicKey: "audience_demographics_stats",
    canonicalQuestion: "What are your audience demographics, engagement rate, or media kit stats?",
    askPattern:
      /\b(?:taux\s+d['’]engagement|engagement\s+rate|audience\s+(?:en\s+france|stats|d[eé]mographie)|media\s+kit|statistiques?\s+(?:instagram|tiktok|youtube)|impressions?\s+moyennes?|reach\s+moyen)\b|نسبة\s*التفاعل|إحصائيات\s*المتابعين/i,
    coveredPattern:
      /\b(?:engagement|audience|media\s+kit|followers|abonn[eé]s|reach|impressions|%\s*tunisi|18[–-]34)\b/i,
  },
];

export function normalizeTopicKey(raw: string): string {
  return raw
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64) || "general_question";
}

function tokenizeForCluster(text: string): Set<string> {
  const stop = new Set([
    "the", "and", "for", "with", "you", "your", "are", "can", "does", "what", "how",
    "est", "que", "vous", "les", "des", "une", "pour", "avec", "sur", "dans", "pas",
    "famma", "3andkom", "walla", "bch", "elli", "mte3", "kifeh", "chnowa", "whether",
  ]);
  const tokens = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter((w) => w.length >= 3 && !stop.has(w));
  return new Set(tokens);
}

export function topicJaccardSimilarity(a: string, b: string): number {
  const setA = tokenizeForCluster(a);
  const setB = tokenizeForCluster(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const tok of setA) {
    if (setB.has(tok)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Deterministic check for unverified high-risk factual questions, combined with
 * any structured `knowledgeGap` proposed by the model.
 */
export function resolveKnowledgeGap(input: {
  senderText: string;
  verifiedKnowledgeBlock: string;
  modelGap?: {
    isUnknown?: boolean;
    topicKey?: string | null;
    questionSummary?: string | null;
  } | null;
  strictKnowledgeOnly?: boolean;
}): DetectedKnowledgeGap {
  const clean = input.senderText.trim();
  const knowledge = input.verifiedKnowledgeBlock ?? "";

  // 1. Deterministic check on high-risk domains
  for (const rule of HIGH_RISK_TOPIC_RULES) {
    if (rule.askPattern.test(clean) && !rule.coveredPattern.test(knowledge)) {
      return {
        isUnknown: true,
        topicKey: rule.topicKey,
        canonicalQuestion: rule.canonicalQuestion,
        source: "deterministic",
      };
    }
  }

  // 2. Model-proposed gap (when model noticed an unanswered factual question not in our static list)
  if (input.modelGap?.isUnknown) {
    const rawKey = input.modelGap.topicKey?.trim() || input.modelGap.questionSummary?.trim() || clean.slice(0, 60);
    const question =
      input.modelGap.questionSummary?.trim() ||
      (clean.length > 140 ? `${clean.slice(0, 137)}…` : clean);
    return {
      isUnknown: true,
      topicKey: normalizeTopicKey(rawKey),
      canonicalQuestion: question,
      source: "model",
    };
  }

  return {
    isUnknown: false,
    topicKey: null,
    canonicalQuestion: null,
    source: "none",
  };
}

const DEFERRAL_SIGNAL_PATTERN =
  /\b(?:v[eé]rifi(?:e|er|erai)|confirme(?:r|rai)?\s+avec|demande(?:r|rai)?\s+[àa]|revien(?:s|t|drai)\s+vers\s+vous|revenir\s+vers\s+vous|je\s+me\s+renseigne|information\s+incertaine|pas\s+s[uû]r|n['’]ai\s+pas\s+(?:cette\s+info|l['’]information)|check\s+with|confirm\s+(?:directly\s+)?with|get\s+(?:right\s+)?back\s+to\s+you|let\s+me\s+(?:verify|confirm|check)|don['’]t\s+(?:want\s+to\s+guess|have\s+that)|nes2el|nas2el|nthabbet|nt2akked|narja3lek|ma\s+3andich\s+el\s+ma3louma|ma\s+n7ebech\s+na3tik\s+ma3louma)\b|نتأكد|نسأل|نرجعلك|سأتحقق|سأسأل|أرجع\s*لك|ما\s*عنديش\s*المعلومة|معلومة\s*(?:غير\s*مؤكدة|موش\s*مؤكدة)/i;

/**
 * Ensures that when `strictKnowledgeOnly` is ON and a knowledge gap is detected,
 * the AI does NOT fabricate a confident answer instead of deferring honestly to the owner.
 */
export function passesKnowledgeGroundGuardrail(
  candidateReply: string,
  gap: DetectedKnowledgeGap,
  strictKnowledgeOnly: boolean,
): boolean {
  if (!strictKnowledgeOnly || !gap.isUnknown) return true;
  return DEFERRAL_SIGNAL_PATTERN.test(candidateReply);
}

/**
 * Warm, human-sounding honest deferral when asked something outside verified knowledge.
 * Contains zero invented facts and zero prices.
 */
export function buildHonestUnknownReply(input: {
  ownerLabel: string;
  language: BuyerLanguage;
  script: TextScript | null;
  hasActiveOrderOrLead?: boolean;
}): string {
  const { ownerLabel, language, script } = input;
  const isArDerja = language === "derja" && script === "arabic";

  if (isArDerja) {
    return `سؤال باهي برشا! ما نحبش نعطيك معلومة موش مؤكدة — تو نسأل ${ownerLabel} ونتأكدلك ونرجعلك بالجواب الصحيح في أقرب وقت.`;
  }
  if (language === "fr") {
    return `Très bonne question ! Je préfère ne pas vous donner d'information incertaine — je vérifie directement avec ${ownerLabel} et je reviens vers vous très vite avec la réponse exacte.`;
  }
  if (language === "ar") {
    return `سؤال مهم! لا أريد إعطاءك معلومة غير مؤكدة — سأتحقق مباشرة مع ${ownerLabel} وأعود إليك بالإجابة الدقيقة في أقرب وقت.`;
  }
  if (language === "en") {
    return `Great question! I don't want to guess or give you wrong info — let me confirm directly with ${ownerLabel} and get right back to you with the exact answer.`;
  }
  return `Sou2el behi barcha! Ma n7ebech na3tik ma3louma mouch m2akkda — taw nes2el ${ownerLabel} w narja3lek b el jawab el sahih fisa3.`;
}

// ---------------------------------------------------------------------------
// Zero-downtime Persistence (`workspace_knowledge_gaps` + `ai_cache` fallback)
// ---------------------------------------------------------------------------

const CACHE_NAMESPACE = "workspace_knowledge_gaps";

function cacheKey(merchantId: string): string {
  return `${CACHE_NAMESPACE}:${merchantId}`;
}

function isMissingTableError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "42P01" || error.code === "PGRST205") return true;
  const msg = (error.message ?? "").toLowerCase();
  return (
    msg.includes("workspace_knowledge_gaps") &&
    (msg.includes("does not exist") || msg.includes("could not find the table") || msg.includes("schema cache"))
  );
}

function mapGapRow(row: Record<string, unknown>, merchantId: string): WorkspaceKnowledgeGap {
  const now = new Date().toISOString();
  const samples = Array.isArray(row.sample_messages)
    ? (row.sample_messages as KnowledgeGapSample[])
    : [];
  const waiting = Array.isArray(row.waiting_conversation_ids)
    ? (row.waiting_conversation_ids as unknown[]).filter((v): v is string => typeof v === "string")
    : [];
  const statusRaw = row.status;
  const status: WorkspaceKnowledgeGap["status"] =
    statusRaw === "answered" || statusRaw === "dismissed" ? statusRaw : "open";
  return {
    id: String(row.id ?? randomUUID()),
    merchant_id: String(row.merchant_id ?? merchantId),
    topic_key: String(row.topic_key ?? "general_question"),
    canonical_question: String(row.canonical_question ?? ""),
    sample_messages: samples,
    waiting_conversation_ids: waiting,
    ask_count: typeof row.ask_count === "number" && row.ask_count >= 1 ? row.ask_count : 1,
    unique_senders_count:
      typeof row.unique_senders_count === "number" && row.unique_senders_count >= 1
        ? row.unique_senders_count
        : Math.max(1, waiting.length),
    status,
    owner_answer: typeof row.owner_answer === "string" ? row.owner_answer : null,
    context_entry_id: typeof row.context_entry_id === "string" ? row.context_entry_id : null,
    alert_id: typeof row.alert_id === "string" ? row.alert_id : null,
    last_asked_at: typeof row.last_asked_at === "string" ? row.last_asked_at : now,
    created_at: typeof row.created_at === "string" ? row.created_at : now,
    updated_at: typeof row.updated_at === "string" ? row.updated_at : now,
  };
}

async function readCacheGaps(supabase: AdminClient, merchantId: string): Promise<WorkspaceKnowledgeGap[]> {
  try {
    const { data, error } = await supabase
      .from("ai_cache")
      .select("value")
      .eq("key", cacheKey(merchantId))
      .maybeSingle();
    if (error || !data) return [];
    const val = (data as { value?: unknown }).value as { gaps?: unknown } | null;
    if (!val || !Array.isArray(val.gaps)) return [];
    return val.gaps
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => mapGapRow(item, merchantId));
  } catch {
    return [];
  }
}

async function writeCacheGaps(
  supabase: AdminClient,
  merchantId: string,
  gaps: WorkspaceKnowledgeGap[],
): Promise<void> {
  const { error } = await supabase.from("ai_cache").upsert(
    {
      key: cacheKey(merchantId),
      namespace: CACHE_NAMESPACE,
      value: { gaps },
    },
    { onConflict: "key" },
  );
  if (error) {
    throw new Error(`knowledge gaps cache save failed: ${error.message}`);
  }
}

export async function listKnowledgeGaps(
  supabase: AdminClient,
  merchantId: string,
  opts?: { status?: "open" | "answered" | "dismissed" | "all" },
): Promise<WorkspaceKnowledgeGap[]> {
  const statusFilter = opts?.status ?? "open";
  const applyFilter = (rows: WorkspaceKnowledgeGap[]) => {
    const filtered = statusFilter === "all" ? rows : rows.filter((g) => g.status === statusFilter);
    return filtered.sort((a, b) => b.ask_count - a.ask_count || b.last_asked_at.localeCompare(a.last_asked_at));
  };

  try {
    const query = supabase
      .from("workspace_knowledge_gaps")
      .select("*")
      .eq("merchant_id", merchantId);
    const res =
      typeof (query as { order?: unknown }).order === "function"
        ? await query.order("ask_count", { ascending: false })
        : await query;
    if (res.error) {
      if (isMissingTableError(res.error)) {
        return applyFilter(await readCacheGaps(supabase, merchantId));
      }
      return [];
    }
    const rows = Array.isArray(res.data)
      ? (res.data as Array<Record<string, unknown>>).map((r) => mapGapRow(r, merchantId))
      : [];
    return applyFilter(rows);
  } catch {
    return applyFilter(await readCacheGaps(supabase, merchantId));
  }
}

async function insertAlertSafe(
  supabase: AdminClient,
  input: {
    merchantId: string;
    conversationId: string;
    severity: "important" | "urgent";
    title: string;
    summary: string;
    recommendedAction: string;
  },
): Promise<string | null> {
  // Try new 'knowledge_gap' category first; fall back to 'custom_request' if migration 0011 isn't pushed yet
  for (const category of ["knowledge_gap", "custom_request"] as const) {
    try {
      const { data, error } = await supabase
        .from("pro_alerts")
        .insert({
          merchant_id: input.merchantId,
          conversation_id: input.conversationId,
          severity: input.severity,
          category,
          title: input.title,
          summary: input.summary,
          recommended_action: input.recommendedAction,
          status: "unread",
          notified_channels: ["in_app"],
        })
        .select("id")
        .maybeSingle();
      if (!error) {
        return data && typeof (data as { id?: unknown }).id === "string"
          ? (data as { id: string }).id
          : null;
      }
    } catch {
      // Non-fatal in unit stubs
    }
  }
  return null;
}

export interface RecordKnowledgeGapInput {
  merchantId: string;
  conversationId: string;
  topicKey: string;
  canonicalQuestion: string;
  senderMessage: string;
  language: BuyerLanguage;
  script: TextScript | null;
  alertThreshold: number;
  workspaceMode: "ecommerce" | "pro";
  profile?: Pick<ProProfileRow, "display_name" | "alert_whatsapp_phone" | "alert_email"> | null;
}

export interface RecordKnowledgeGapResult {
  gap: WorkspaceKnowledgeGap;
  escalated: boolean;
  isNew: boolean;
}

/**
 * Records an unanswered question, clusters it with any matching open gap (by topicKey
 * or semantic token overlap), and escalates an urgent owner alert once `ask_count >= alertThreshold`.
 */
export async function recordKnowledgeGap(
  supabase: AdminClient,
  input: RecordKnowledgeGapInput,
): Promise<RecordKnowledgeGapResult> {
  const now = new Date().toISOString();
  const normalizedKey = normalizeTopicKey(input.topicKey);
  const threshold = Math.max(1, Math.min(5, input.alertThreshold || 2));
  const sample: KnowledgeGapSample = {
    conversationId: input.conversationId,
    text: input.senderMessage.trim().slice(0, 240),
    language: input.language,
    script: input.script,
    askedAt: now,
  };

  const openGaps = await listKnowledgeGaps(supabase, input.merchantId, { status: "open" });
  const existing =
    openGaps.find((g) => g.topic_key === normalizedKey) ??
    openGaps.find(
      (g) =>
        topicJaccardSimilarity(g.canonical_question, input.canonicalQuestion) >= 0.5 ||
        topicJaccardSimilarity(g.canonical_question, input.senderMessage) >= 0.5,
    ) ??
    null;

  let gap: WorkspaceKnowledgeGap;
  let isNew = false;
  let prevCount = 0;

  if (existing) {
    prevCount = existing.ask_count;
    const nextWaiting = existing.waiting_conversation_ids.includes(input.conversationId)
      ? existing.waiting_conversation_ids
      : [...existing.waiting_conversation_ids, input.conversationId];
    const nextSamples = [...existing.sample_messages, sample].slice(-6);
    const nextAskCount = existing.ask_count + 1;
    const nextUniqueCount = Math.max(existing.unique_senders_count, nextWaiting.length);

    const updatedFields = {
      sample_messages: nextSamples,
      waiting_conversation_ids: nextWaiting,
      ask_count: nextAskCount,
      unique_senders_count: nextUniqueCount,
      last_asked_at: now,
      updated_at: now,
    };

    gap = { ...existing, ...updatedFields };

    const { error } = await supabase
      .from("workspace_knowledge_gaps")
      .update(updatedFields)
      .eq("id", existing.id)
      .eq("merchant_id", input.merchantId);

    if (error && isMissingTableError(error)) {
      const allCached = await readCacheGaps(supabase, input.merchantId);
      const nextCached = allCached.map((item) => (item.id === existing.id ? gap : item));
      await writeCacheGaps(supabase, input.merchantId, nextCached);
    }
  } else {
    isNew = true;
    const payload = {
      merchant_id: input.merchantId,
      topic_key: normalizedKey,
      canonical_question: input.canonicalQuestion.trim().slice(0, 260),
      sample_messages: [sample],
      waiting_conversation_ids: [input.conversationId],
      ask_count: 1,
      unique_senders_count: 1,
      status: "open" as const,
      last_asked_at: now,
    };

    const { data, error } = await supabase
      .from("workspace_knowledge_gaps")
      .insert(payload)
      .select("*")
      .single();

    if (!error && data) {
      gap = mapGapRow(data as Record<string, unknown>, input.merchantId);
    } else if (isMissingTableError(error)) {
      gap = mapGapRow({ ...payload, id: randomUUID(), created_at: now, updated_at: now }, input.merchantId);
      const allCached = await readCacheGaps(supabase, input.merchantId);
      await writeCacheGaps(supabase, input.merchantId, [...allCached, gap]);
    } else {
      gap = mapGapRow({ ...payload, id: randomUUID(), created_at: now, updated_at: now }, input.merchantId);
    }
  }

  // Escalate alert when crossing or meeting the recurring threshold
  const crossedThreshold = gap.ask_count >= threshold;
  const firstCrossing = prevCount < threshold && crossedThreshold;
  let escalated = false;

  if (crossedThreshold) {
    const countLabel =
      gap.unique_senders_count > 1
        ? `${gap.unique_senders_count} people asked (${gap.ask_count}×)`
        : `Asked ${gap.ask_count}×`;
    const alertTitle = `${countLabel}: ${gap.canonical_question.slice(0, 110)}`;
    const alertSummary = `Unanswered question from clients — latest: "${sample.text.slice(0, 140)}". Your AI refused to guess.`;
    const alertAction =
      "Provide the answer once in Knowledge Gaps — Wassalha will learn it immediately and can reply to waiting clients.";

    if (gap.alert_id) {
      // Refresh existing alert with updated ask count
      try {
        await supabase
          .from("pro_alerts")
          .update({
            severity: "urgent",
            title: alertTitle,
            summary: alertSummary,
            status: "unread",
            updated_at: now,
          })
          .eq("id", gap.alert_id)
          .eq("merchant_id", input.merchantId);
        escalated = true;
      } catch {
        // Non-fatal
      }
    } else {
      const alertId = await insertAlertSafe(supabase, {
        merchantId: input.merchantId,
        conversationId: input.conversationId,
        severity: "urgent",
        title: alertTitle,
        summary: alertSummary,
        recommendedAction: alertAction,
      });
      if (alertId) {
        gap = { ...gap, alert_id: alertId };
        const { error: linkErr } = await supabase
          .from("workspace_knowledge_gaps")
          .update({ alert_id: alertId, updated_at: now })
          .eq("id", gap.id)
          .eq("merchant_id", input.merchantId);
        if (linkErr && isMissingTableError(linkErr)) {
          const allCached = await readCacheGaps(supabase, input.merchantId);
          await writeCacheGaps(
            supabase,
            input.merchantId,
            allCached.map((item) => (item.id === gap.id ? gap : item)),
          );
        }
      }
      escalated = true;

      if (firstCrossing && input.workspaceMode === "pro") {
        await dispatchProAlertNotifications(
          supabase,
          input.merchantId,
          {
            id: alertId,
            severity: "urgent",
            category: "knowledge_gap",
            title: alertTitle,
            summary: alertSummary,
            recommended_action: alertAction,
          },
          { profile: input.profile },
        ).catch(() => undefined);
      }
    }
  }

  await logEvent(input.conversationId, escalated ? "knowledge_gap.escalated" : "knowledge_gap.recorded", {
    gapId: gap.id,
    topicKey: gap.topic_key,
    canonicalQuestion: gap.canonical_question,
    askCount: gap.ask_count,
    uniqueSendersCount: gap.unique_senders_count,
    threshold,
    escalated,
  });

  return { gap, escalated, isNew };
}

function buildFollowUpMessage(
  answer: string,
  language: BuyerLanguage,
  script: TextScript | null,
): string {
  const clean = answer.trim();
  if (language === "derja" && script === "arabic") {
    return `أهلا بيك! رجعتلك بخصوص سؤالك: ${clean}`;
  }
  if (language === "fr") {
    return `Bonjour ! Comme promis, voici la réponse confirmée à votre question : ${clean}`;
  }
  if (language === "ar") {
    return `مرحباً! كما وعدتك، إليك الإجابة المؤكدة على سؤالك: ${clean}`;
  }
  if (language === "en") {
    return `Hi! Following up with the confirmed answer to your question: ${clean}`;
  }
  return `Ahla bik! Rja3tlek b el jawab el m2akked 3la sou2elek: ${clean}`;
}

/**
 * Owner answers a knowledge gap ONCE:
 * 1. Saves the answer permanently into `workspace_context_entries` (live AI memory).
 * 2. Marks the gap `answered` and resolves any linked `pro_alerts` row.
 * 3. When `notifyWaitingClients` is explicitly true, sends a polite follow-up message
 *    to each waiting conversation in their detected language.
 */
export async function answerKnowledgeGap(
  supabase: AdminClient,
  merchantId: string,
  input: {
    id: string;
    answer: string;
    category?: ContextCategory;
    notifyWaitingClients?: boolean;
  },
): Promise<{
  gap: WorkspaceKnowledgeGap | null;
  contextEntryId: string | null;
  notifiedCount: number;
}> {
  const answer = input.answer.trim().slice(0, 1000);
  if (!answer) return { gap: null, contextEntryId: null, notifiedCount: 0 };

  const allOpen = await listKnowledgeGaps(supabase, merchantId, { status: "all" });
  const target = allOpen.find((g) => g.id === input.id) ?? null;
  if (!target) return { gap: null, contextEntryId: null, notifiedCount: 0 };

  // Save Q&A clearly into Live Workspace Context so Gemini answers it immediately from now on
  const contextContent = `Q: ${target.canonical_question} — A: ${answer}`;
  const contextEntry = await addContextEntry(supabase, merchantId, {
    content: contextContent,
    category: input.category,
  });

  const now = new Date().toISOString();
  const patch = {
    status: "answered" as const,
    owner_answer: answer,
    context_entry_id: contextEntry.id,
    updated_at: now,
  };
  const updatedGap: WorkspaceKnowledgeGap = { ...target, ...patch };

  const { error } = await supabase
    .from("workspace_knowledge_gaps")
    .update(patch)
    .eq("id", target.id)
    .eq("merchant_id", merchantId);

  if (error && isMissingTableError(error)) {
    const cached = await readCacheGaps(supabase, merchantId);
    await writeCacheGaps(
      supabase,
      merchantId,
      cached.map((item) => (item.id === target.id ? updatedGap : item)),
    );
  }

  // Mark linked alert as acted
  if (target.alert_id) {
    try {
      await supabase
        .from("pro_alerts")
        .update({ status: "acted", updated_at: now })
        .eq("id", target.alert_id)
        .eq("merchant_id", merchantId);
    } catch {
      // Non-fatal
    }
  }

  let notifiedCount = 0;
  if (input.notifyWaitingClients && target.waiting_conversation_ids.length > 0) {
    for (const convId of target.waiting_conversation_ids.slice(0, 15)) {
      const sample = [...target.sample_messages]
        .reverse()
        .find((s) => s.conversationId === convId);
      const lang: BuyerLanguage = sample?.language ?? "derja";
      const script: TextScript | null = sample?.script ?? null;
      const followUp = buildFollowUpMessage(answer, lang, script);
      try {
        const result = await channelAdapter.sendText(convId, followUp);
        if (!result.ok) continue;
        await logEvent(convId, "knowledge_gap.client_notified", {
          gapId: target.id,
          topicKey: target.topic_key,
        });
        notifiedCount++;
      } catch {
        // Non-fatal per conversation
      }
    }
  }

  return {
    gap: updatedGap,
    contextEntryId: contextEntry.id,
    notifiedCount,
  };
}

export async function dismissKnowledgeGap(
  supabase: AdminClient,
  merchantId: string,
  id: string,
): Promise<boolean> {
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("workspace_knowledge_gaps")
    .update({ status: "dismissed", updated_at: now })
    .eq("id", id)
    .eq("merchant_id", merchantId)
    .select("id, alert_id")
    .maybeSingle();

  if (!error && data) {
    const alertId = (data as { alert_id?: unknown }).alert_id;
    if (typeof alertId === "string") {
      try {
        await supabase
          .from("pro_alerts")
          .update({ status: "dismissed", updated_at: now })
          .eq("id", alertId)
          .eq("merchant_id", merchantId);
      } catch {
        // Non-fatal
      }
    }
    return true;
  }

  if (error && !isMissingTableError(error)) {
    throw new Error(error.message);
  }

  const cached = await readCacheGaps(supabase, merchantId);
  let found = false;
  const next = cached.map((item) => {
    if (item.id !== id) return item;
    found = true;
    return { ...item, status: "dismissed" as const, updated_at: now };
  });
  if (found) await writeCacheGaps(supabase, merchantId, next);
  return found;
}

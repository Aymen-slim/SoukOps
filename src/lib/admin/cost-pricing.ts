/**
 * Deterministic AI API cost accounting in integer micro-USD (`1 USD = 1_000_000 µUSD`).
 * Using integers prevents floating-point drift across thousands of events, matching
 * Wassalha's integer-millimes pricing discipline (`src/lib/domain/pricing.ts`).
 */

export const MICROS_PER_USD = 1_000_000;

export interface ModelRateCard {
  /** Micro-USD per 1M input tokens (e.g. $0.30/1M = 300_000 µUSD/1M). */
  inputPer1MTokensMicros: number;
  /** Micro-USD per 1M output tokens (e.g. $2.50/1M = 2_500_000 µUSD/1M). */
  outputPer1MTokensMicros: number;
  /** Fallback flat micro-USD per call when token usage is unavailable (legacy events or fixed-price APIs). */
  fallbackPerCallMicros: number;
}

const DEFAULT_RATE: ModelRateCard = {
  inputPer1MTokensMicros: 300_000,
  outputPer1MTokensMicros: 2_000_000,
  fallbackPerCallMicros: 600,
};

const MODEL_RATES: Array<{ match: RegExp; rate: ModelRateCard }> = [
  // Google Gemini models
  {
    match: /gemini.*flash/i,
    rate: {
      inputPer1MTokensMicros: 300_000, // $0.30 / 1M in
      outputPer1MTokensMicros: 2_500_000, // $2.50 / 1M out
      fallbackPerCallMicros: 550, // ~$0.00055 avg DM turn
    },
  },
  {
    match: /gemini.*(argon|pro|ultra)/i,
    rate: {
      inputPer1MTokensMicros: 1_250_000, // $1.25 / 1M in
      outputPer1MTokensMicros: 10_000_000, // $10.00 / 1M out
      fallbackPerCallMicros: 4_500, // ~$0.0045 avg reasoning call
    },
  },
  {
    match: /gemini.*embedding/i,
    rate: {
      inputPer1MTokensMicros: 150_000,
      outputPer1MTokensMicros: 0,
      fallbackPerCallMicros: 80, // ~$0.00008 per embed batch
    },
  },
  {
    match: /nano-banana|imagen/i,
    rate: {
      inputPer1MTokensMicros: 0,
      outputPer1MTokensMicros: 0,
      fallbackPerCallMicros: 39_000, // ~$0.039 per generated image
    },
  },
  // OpenAI models
  {
    match: /gpt-(6\.1|5|4o-mini|4\.1-mini|sol)/i,
    rate: {
      inputPer1MTokensMicros: 400_000,
      outputPer1MTokensMicros: 1_600_000,
      fallbackPerCallMicros: 700,
    },
  },
  {
    match: /gpt-(6-astra|4o|4\.1|o3|o1)/i,
    rate: {
      inputPer1MTokensMicros: 2_500_000,
      outputPer1MTokensMicros: 10_000_000,
      fallbackPerCallMicros: 6_000,
    },
  },
  {
    match: /gpt-transcribe|whisper/i,
    rate: {
      inputPer1MTokensMicros: 0,
      outputPer1MTokensMicros: 0,
      fallbackPerCallMicros: 1_500, // ~15s voice note @ $0.006/min
    },
  },
  {
    match: /gpt-image/i,
    rate: {
      inputPer1MTokensMicros: 0,
      outputPer1MTokensMicros: 0,
      fallbackPerCallMicros: 42_000,
    },
  },
  // Anthropic models
  {
    match: /claude.*opus/i,
    rate: {
      inputPer1MTokensMicros: 15_000_000,
      outputPer1MTokensMicros: 75_000_000,
      fallbackPerCallMicros: 25_000,
    },
  },
  {
    match: /claude.*sonnet/i,
    rate: {
      inputPer1MTokensMicros: 3_000_000,
      outputPer1MTokensMicros: 15_000_000,
      fallbackPerCallMicros: 5_000,
    },
  },
  // Voice ASR (ElevenLabs)
  {
    match: /scribe/i,
    rate: {
      inputPer1MTokensMicros: 0,
      outputPer1MTokensMicros: 0,
      fallbackPerCallMicros: 2_200, // ~$0.0022 avg voice note
    },
  },
  // Embeddings (Voyage & PE)
  {
    match: /voyage|pe-core/i,
    rate: {
      inputPer1MTokensMicros: 120_000,
      outputPer1MTokensMicros: 0,
      fallbackPerCallMicros: 120,
    },
  },
  // Segmentation (SAM 3.1 / fal.ai)
  {
    match: /sam/i,
    rate: {
      inputPer1MTokensMicros: 0,
      outputPer1MTokensMicros: 0,
      fallbackPerCallMicros: 2_500, // ~$0.0025 per segmentation call
    },
  },
  // Meta / Baseten
  {
    match: /muse-spark/i,
    rate: {
      inputPer1MTokensMicros: 350_000,
      outputPer1MTokensMicros: 1_400_000,
      fallbackPerCallMicros: 650,
    },
  },
  {
    match: /muse-voice/i,
    rate: {
      inputPer1MTokensMicros: 0,
      outputPer1MTokensMicros: 0,
      fallbackPerCallMicros: 1_500,
    },
  },
  {
    match: /muse-image/i,
    rate: {
      inputPer1MTokensMicros: 0,
      outputPer1MTokensMicros: 0,
      fallbackPerCallMicros: 30_000,
    },
  },
];

export function rateForModel(model: string | null | undefined, kind?: string | null): ModelRateCard {
  const m = (model ?? "").trim();
  for (const entry of MODEL_RATES) {
    if (entry.match.test(m)) return entry.rate;
  }
  const k = (kind ?? "").toLowerCase();
  if (k.includes("embed")) return { inputPer1MTokensMicros: 120_000, outputPer1MTokensMicros: 0, fallbackPerCallMicros: 100 };
  if (k.includes("asr") || k.includes("transcribe")) return { inputPer1MTokensMicros: 0, outputPer1MTokensMicros: 0, fallbackPerCallMicros: 1_800 };
  if (k.includes("sam")) return { inputPer1MTokensMicros: 0, outputPer1MTokensMicros: 0, fallbackPerCallMicros: 2_500 };
  if (k.includes("image")) return { inputPer1MTokensMicros: 0, outputPer1MTokensMicros: 0, fallbackPerCallMicros: 35_000 };
  return DEFAULT_RATE;
}

/**
 * Classifies an `agent_events.kind` into a coarse billing bucket.
 * Non-billable internal events (e.g. `order.created`, `vision.sam_skipped`) return `null`.
 */
export type AiUsageBucket = "llm" | "asr" | "vision" | "embed" | "image";

export function classifyAiEventBucket(kind: string | null | undefined, provider?: string | null): AiUsageBucket | null {
  const k = (kind ?? "").toLowerCase();
  if (!k || (!provider && k.startsWith("pro.")) || ["pro.turn.start", "pro.reply.sent", "pro.calendar.booked", "asr.transcript"].includes(k)) return null;
  if (k.includes("skipped") || k.includes("blocked") || k.startsWith("order.") || k.startsWith("courier.") || k.startsWith("risk.") || k.startsWith("turn.") || k.startsWith("handover")) {
    return null;
  }
  if (k.includes("asr") || k.includes("transcribe")) return "asr";
  if (k.includes("sam") || k.includes("segment")) return "vision";
  if (k.includes("embed")) return "embed";
  if (k.includes("image")) return "image";
  if (k.startsWith("spark.") || k.startsWith("llm.") || k.startsWith("pro.") || Boolean(provider)) {
    return "llm";
  }
  return null;
}

/** Computes exact or estimated integer micro-USD cost for a single AI call. */
export function computeAiCallCostMicros(input: {
  provider?: string | null;
  model?: string | null;
  kind?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  ok?: boolean;
}): number {
  const bucket = classifyAiEventBucket(input.kind, input.provider);
  if (!bucket) return 0;
  if (input.ok === false && !input.inputTokens && !input.outputTokens) return 0;

  const rate = rateForModel(input.model, input.kind);
  const inTok = typeof input.inputTokens === "number" && input.inputTokens > 0 ? input.inputTokens : 0;
  const outTok = typeof input.outputTokens === "number" && input.outputTokens > 0 ? input.outputTokens : 0;

  if (inTok > 0 || outTok > 0) {
    const inCost = Math.round((inTok / 1_000_000) * rate.inputPer1MTokensMicros);
    const outCost = Math.round((outTok / 1_000_000) * rate.outputPer1MTokensMicros);
    return Math.max(1, inCost + outCost);
  }

  return rate.fallbackPerCallMicros;
}

/** Formats integer micro-USD into readable USD string (`$0.0000`, `$0.0425`, `$12.84`). */
export function formatUsdMicros(micros: number): string {
  const safe = Number.isFinite(micros) && micros > 0 ? Math.round(micros) : 0;
  const usd = safe / MICROS_PER_USD;
  if (usd === 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

/** Converts integer micro-USD into integer Tunisian millimes using the configured USD->TND rate. */
export function usdMicrosToTndMillimes(micros: number, usdToTndRate = 3.1): number {
  if (!Number.isFinite(micros) || micros <= 0) return 0;
  const rate = Number.isFinite(usdToTndRate) && usdToTndRate > 0 ? usdToTndRate : 3.1;
  return Math.round((micros / MICROS_PER_USD) * rate * 1000);
}

/** Formats integer Tunisian millimes with crisp 3-decimal precision for micro API costs (e.g. `0.132 DT`). */
export function formatMicroTnd(millimes: number): string {
  const safe = Number.isFinite(millimes) && millimes > 0 ? Math.round(millimes) : 0;
  if (safe === 0) return "0.00 DT";
  const dt = safe / 1000;
  return dt < 10 ? `${dt.toFixed(3)} DT` : `${dt.toFixed(2)} DT`;
}

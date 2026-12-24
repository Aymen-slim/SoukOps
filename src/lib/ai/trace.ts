import {getServerEnv} from "@/lib/env"
import { AsyncLocalStorage } from "node:async_hooks";
import { computeAiCallCostMicros } from "@/lib/admin/cost-pricing";
import { createAdminClient, hasAdminConfig } from "@/lib/supabase/admin";

export type AiProvider =
  | "meta"
  | "baseten"
  | "gemini"
  | "openai"
  | "anthropic"
  | "elevenlabs"
  | "voyage"
  | "fal";

export interface TraceUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface TraceEvent {
  kind: string; // e.g. "spark.json", "sam.segment", "asr.transcribe", "embed.images", "vision.sam_skipped"
  model: string;
  provider: AiProvider;
  latencyMs: number;
  ok: boolean;
  conversationId?: string;
  merchantId?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsdMicros?: number;
  detail?: Record<string, unknown>;
}

interface AiTraceContext {
  merchantId?: string;
  lastUsage?: TraceUsage;
}

const aiTraceContext = new AsyncLocalStorage<AiTraceContext>();

/**
 * Runs an async operation with a merchant ID bound in AsyncLocalStorage so
 * every nested AI call (`sparkJson`, `transcribe`, `embedImages`, `samSegment`)
 * is attributed to the right user for cost & usage tracking.
 */
export function withAiMerchantContext<T>(merchantId: string | null | undefined, fn: () => Promise<T>): Promise<T> {
  if (!merchantId) return fn();
  const prev = aiTraceContext.getStore();
  return aiTraceContext.run({ ...prev, merchantId }, fn);
}

/** Returns the active merchant ID bound in AsyncLocalStorage, if any. */
export function getAiMerchantContext(): string | null {
  return aiTraceContext.getStore()?.merchantId ?? null;
}

/** Records real provider token usage for the currently executing `traced(...)` span. */
export function recordTracedTokenUsage(usage: TraceUsage): void {
  const store = aiTraceContext.getStore();
  if (!store) return;
  store.lastUsage = {
    inputTokens: (store.lastUsage?.inputTokens ?? 0) + (usage.inputTokens ?? 0),
    outputTokens: (store.lastUsage?.outputTokens ?? 0) + (usage.outputTokens ?? 0),
  };
}

/**
 * Writes one row to `agent_events` when Supabase admin is configured;
 * otherwise logs to stdout. Trace failures never break the AI call.
 */
export async function trace(event: TraceEvent): Promise<void> {
  const store = aiTraceContext.getStore();
  if (getServerEnv().AI_MODE === "replay") return;
  const merchantId = event.merchantId ?? store?.merchantId ?? null;
  const inputTokens = event.inputTokens ?? null;
  const outputTokens = event.outputTokens ?? null;
  const costUsdMicros =
    event.costUsdMicros ??
    computeAiCallCostMicros({
      provider: event.provider,
      model: event.model,
      kind: event.kind,
      inputTokens,
      outputTokens,
      ok: event.ok,
    });

  const line = `[trace] ${event.kind} ${event.provider}/${event.model} ${event.latencyMs}ms ok=${event.ok}`;
  if (!hasAdminConfig()) {
    console.info(line);
    return;
  }
  try {
    const supabase = createAdminClient();
    const baseRow = {
      conversation_id: event.conversationId ?? null,
      kind: event.kind,
      model: event.model,
      provider: event.provider,
      latency_ms: Math.round(event.latencyMs),
      ok: event.ok,
      detail: event.detail ?? {},
    };
    const { error } = await supabase.from("agent_events").insert({
      ...baseRow,
      merchant_id: merchantId,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cost_usd_micros: costUsdMicros,
    });
    if (error && /merchant_id|input_tokens|output_tokens|cost_usd_micros/i.test(error.message)) {
      await supabase.from("agent_events").insert(baseRow);
    }
  } catch (err) {
    console.warn(`${line} (trace insert failed: ${err instanceof Error ? err.message : String(err)})`);
  }
}

/** Times an async call and traces it (including real token usage if reported), rethrowing any error after tracing. */
export async function traced<T>(
  meta: Omit<TraceEvent, "latencyMs" | "ok">,
  call: () => Promise<T>,
): Promise<T> {
  const parent = aiTraceContext.getStore();
  const spanStore: AiTraceContext = {
    merchantId: meta.merchantId ?? parent?.merchantId,
    lastUsage: undefined,
  };
  return aiTraceContext.run(spanStore, async () => {
    const started = performance.now();
    try {
      const result = await call();
      const usage = spanStore.lastUsage;
      await trace({
        ...meta,
        merchantId: spanStore.merchantId,
        inputTokens: meta.inputTokens ?? usage?.inputTokens,
        outputTokens: meta.outputTokens ?? usage?.outputTokens,
        latencyMs: performance.now() - started,
        ok: true,
      });
      return result;
    } catch (err) {
      const usage = spanStore.lastUsage;
      await trace({
        ...meta,
        merchantId: spanStore.merchantId,
        inputTokens: meta.inputTokens ?? usage?.inputTokens,
        outputTokens: meta.outputTokens ?? usage?.outputTokens,
        latencyMs: performance.now() - started,
        ok: false,
        detail: { ...meta.detail, error: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }
  });
}

import { NextResponse } from "next/server";
import { z } from "zod";
import { loadWorkspaceAiControls } from "@/lib/context/ai-controls";
import {
  answerKnowledgeGap,
  dismissKnowledgeGap,
  listKnowledgeGaps,
} from "@/lib/context/knowledge-gaps";
import { CONTEXT_CATEGORIES } from "@/lib/context/workspace-context";
import { parseUuid } from "@/lib/dashboard/guard";
import { simulatorGuard } from "@/lib/security/simulatorGuard";
import { createAdminClient } from "@/lib/supabase/admin";

const actionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("answer"),
    id: z.string().uuid(),
    answer: z.string().trim().min(2, "Write the verified answer first.").max(1000),
    category: z.enum(CONTEXT_CATEGORIES).optional(),
    notifyWaitingClients: z.boolean().optional().default(false),
  }),
  z.object({
    action: z.literal("dismiss"),
    id: z.string().uuid(),
  }),
]);

async function resolveConversationMerchant(conversationId: string) {
  if (!parseUuid(conversationId)) return null;
  const supabase = createAdminClient();
  const { data: conv } = await supabase
    .from("conversations")
    .select("id, merchant_id")
    .eq("id", conversationId)
    .maybeSingle();
  if (!conv?.merchant_id) return null;
  return {
    supabase,
    merchantId: String(conv.merchant_id),
  };
}

export async function GET(
  request: Request,
  ctx: RouteContext<"/api/sim/conversations/[id]/knowledge-gaps">,
) {
  const blocked = simulatorGuard(request, "sim-gaps-get", 90);
  if (blocked) return blocked;
  const { id } = await ctx.params;
  const resolved = await resolveConversationMerchant(id);
  if (!resolved) return NextResponse.json({ error: "conversation not found" }, { status: 404 });

  const [gaps, controls] = await Promise.all([
    listKnowledgeGaps(resolved.supabase, resolved.merchantId, { status: "open" }),
    loadWorkspaceAiControls(resolved.supabase, resolved.merchantId),
  ]);

  const recurringCount = gaps.filter((g) => g.ask_count >= controls.knowledgeAlertThreshold).length;
  return NextResponse.json({
    gaps,
    openCount: gaps.length,
    recurringCount,
    threshold: controls.knowledgeAlertThreshold,
  });
}

export async function POST(
  request: Request,
  ctx: RouteContext<"/api/sim/conversations/[id]/knowledge-gaps">,
) {
  const blocked = simulatorGuard(request, "sim-gaps-post", 60);
  if (blocked) return blocked;
  const { id } = await ctx.params;
  const resolved = await resolveConversationMerchant(id);
  if (!resolved) return NextResponse.json({ error: "conversation not found" }, { status: 404 });

  const parsed = actionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid knowledge gap request." },
      { status: 400 },
    );
  }

  try {
    if (parsed.data.action === "dismiss") {
      const ok = await dismissKnowledgeGap(resolved.supabase, resolved.merchantId, parsed.data.id);
      if (!ok) return NextResponse.json({ error: "Knowledge gap not found." }, { status: 404 });
      return NextResponse.json({ ok: true, id: parsed.data.id, status: "dismissed" });
    }

    const res = await answerKnowledgeGap(resolved.supabase, resolved.merchantId, {
      id: parsed.data.id,
      answer: parsed.data.answer,
      category: parsed.data.category,
      notifyWaitingClients: parsed.data.notifyWaitingClients,
    });
    if (!res.gap) {
      return NextResponse.json({ error: "Knowledge gap not found." }, { status: 404 });
    }
    return NextResponse.json({
      ok: true,
      gap: res.gap,
      contextEntryId: res.contextEntryId,
      notifiedCount: res.notifiedCount,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not process knowledge gap action." },
      { status: 500 },
    );
  }
}

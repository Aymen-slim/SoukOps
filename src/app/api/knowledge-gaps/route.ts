import { NextResponse } from "next/server";
import { z } from "zod";
import { loadWorkspaceAiControls } from "@/lib/context/ai-controls";
import {
  answerKnowledgeGap,
  dismissKnowledgeGap,
  listKnowledgeGaps,
} from "@/lib/context/knowledge-gaps";
import { CONTEXT_CATEGORIES } from "@/lib/context/workspace-context";
import { requireMerchant } from "@/lib/dashboard/guard";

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

export async function GET(request: Request) {
  const gate = await requireMerchant();
  if ("error" in gate) return gate.error;
  const { supabase, merchant } = gate;

  const url = new URL(request.url);
  const rawStatus = url.searchParams.get("status");
  const status: "open" | "answered" | "dismissed" | "all" =
    rawStatus === "answered" || rawStatus === "dismissed" || rawStatus === "all"
      ? rawStatus
      : "open";

  const [gaps, controls] = await Promise.all([
    listKnowledgeGaps(supabase, merchant.id, { status }),
    loadWorkspaceAiControls(supabase, merchant.id),
  ]);

  const openGaps = status === "open" ? gaps : gaps.filter((g) => g.status === "open");
  const recurringCount = openGaps.filter((g) => g.ask_count >= controls.knowledgeAlertThreshold).length;

  return NextResponse.json({
    gaps,
    openCount: openGaps.length,
    recurringCount,
    threshold: controls.knowledgeAlertThreshold,
  });
}

export async function POST(request: Request) {
  const gate = await requireMerchant();
  if ("error" in gate) return gate.error;
  const { supabase, merchant } = gate;

  const parsed = actionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid knowledge gap request." },
      { status: 400 },
    );
  }

  try {
    if (parsed.data.action === "dismiss") {
      const ok = await dismissKnowledgeGap(supabase, merchant.id, parsed.data.id);
      if (!ok) return NextResponse.json({ error: "Knowledge gap not found." }, { status: 404 });
      return NextResponse.json({ ok: true, id: parsed.data.id, status: "dismissed" });
    }

    const res = await answerKnowledgeGap(supabase, merchant.id, {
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

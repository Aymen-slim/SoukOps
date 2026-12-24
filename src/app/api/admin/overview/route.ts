import { z } from "zod";
import { requireAdmin } from "@/lib/admin/guard";
import { report } from "@/lib/admin/overview";
import { actions, allowed, csv, filters, providers } from "@/lib/admin/console";
import { connections, invoice, readCost, saveBill } from "@/lib/admin/billing";
import { dispatchPasswordResetEmail } from "@/lib/auth/password-reset";
import { clearMerchantSessionCache } from "@/lib/auth/session";

const target = z.object({ id: z.uuid(), version: z.number().int().nonnegative() });
const body = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("query"),
    criteria: filters,
    page: z.number().int().min(1),
    focus: z.union([z.uuid(), z.literal("")]),
  }),
  z.object({
    operation: z.literal("save"),
    id: z.uuid().optional(),
    criteria: filters,
    name: z.string().trim().min(1).max(70),
  }),
  z.object({ operation: z.literal("remove"), id: z.uuid() }),
  z.object({ operation: z.literal("invoice"), bill: invoice }),
  z.object({ operation: z.literal("sync"), provider: z.enum(providers), start: z.iso.date(), end: z.iso.date() }),
  z.object({
    operation: z.literal("act"),
    action: z.enum(actions),
    criteria: filters,
    targets: z.array(target).min(1).max(100),
    confirm: z.string().max(255),
    reason: z.string().trim().max(240),
    impact: z.string().max(160),
  }),
]);
const bad = (error: string, status = 400) => Response.json({ error }, { status });
export async function POST(request: Request) {
  const gate = await requireAdmin();
  if ("error" in gate) return gate.error;
  if (
    !request.headers.get("content-type")?.includes("application/json") ||
    request.headers.get("sec-fetch-site") === "cross-site"
  )
    return bad("Invalid request", 403);
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return bad("Check the selected dates, amounts and required fields.");
  const b = parsed.data,
    { supabase: db, adminUserId: actor, adminEmail: email } = gate;
  try {
    const { data: release } = await db.from("admin_release").select("phase").eq("id", true).maybeSingle();
    const canWrite = process.env.ADMIN_READ_ONLY !== "1" && ["controls", "recovery"].includes(release?.phase);
    const recovery = canWrite && release?.phase === "recovery";
    if (b.operation === "query") {
      const result = await report(db, actor, b.criteria, b.page, b.focus);
      return Response.json(
        {
          ...result,
          email,
          ready: result.ready && canWrite,
          recovery,
          connections: connections(),
        },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    if (!canWrite) return bad("Account changes are temporarily paused.", 403);
    if (!recovery && b.operation === "act" && b.action === "recycle")
      return bad("The recycle bin is paused.", 403);
    if (b.operation === "save" || b.operation === "remove") {
      const res =
        b.operation === "save"
          ? b.id
            ? await db
                .from("admin_searches")
                .update({ name: b.name, criteria: b.criteria })
                .eq("owner_id", actor)
                .eq("id", b.id)
            : await db
                .from("admin_searches")
                .upsert({ owner_id: actor, name: b.name, criteria: b.criteria }, { onConflict: "owner_id,name" })
          : await db.from("admin_searches").delete().eq("owner_id", actor).eq("id", b.id);
      if (res.error) throw res.error;
      return Response.json({ message: "Saved views updated." });
    }
    if (b.operation === "invoice" || b.operation === "sync") {
      if (b.operation === "invoice")
        await saveBill(db, actor, email, { ...b.bill, source: "invoice", scope: "Wassalha" });
      else {
        if (!connections().includes(b.provider)) return bad("Billing access is not configured.");
        const amount = await readCost(b.provider, b.start, b.end);
        await saveBill(db, actor, email, {
          provider: b.provider,
          amount,
          currency: "USD",
          from_date: b.start,
          through_date: b.end,
          scope: "Wassalha report",
          source: "report",
        });
      }
      return Response.json({ message: "Provider charges updated." });
    }
    const { action, targets } = b;
    const ids = targets.map((t) => t.id);
    if (
      new Set(ids).size !== ids.length ||
      (["restore", "recycle", "send_password_reset"].includes(action) && ids.length !== 1)
    )
      return bad("Choose one account for this action.");
    const result = await report(db, actor, b.criteria, 1, "", ids);
    if (!result.ready) return bad("Account migration required.", 503);
    const eligible = result.users.filter(
      (u) => allowed(action, u) && targets.some((t) => t.id === u.id && t.version === u.version),
    );
    if (action === "export") {
      if (eligible.length !== ids.length) return bad("Selection changed. Refresh and try again.", 409);
      const log = await db.from("admin_audit_logs").insert(
        eligible.map((u) => ({
          admin_user_id: actor,
          admin_email: email,
          action,
          target_merchant_id: u.id,
          target_name: u.name,
        })),
      );
      if (log.error) throw log.error;
      return Response.json({ csv: csv(eligible), message: "Exported " + eligible.length + " accounts." });
    }
    const skipped: string[] = [],
      failed: string[] = [];
    const unsuccessful: { target_merchant_id: string; detail: { outcome: string } }[] = [];
    let done = 0;
    for (const t of targets) {
      const u = eligible.find((x) => x.id === t.id);
      if (!u) {
        unsuccessful.push({ target_merchant_id: t.id, detail: { outcome: "skipped" } });
        skipped.push(result.users.find((x) => x.id === t.id)?.name ?? "Unavailable");
        continue;
      }
      if (
        action === "recycle" &&
        (b.confirm !== (u.email || u.name) || b.impact !== [u.open, u.transit, u.upcoming].join("/"))
      )
        return bad("Check the account confirmation and refresh the affected work.", 409);
      if (action === "send_password_reset") {
        const sent = await dispatchPasswordResetEmail(u.email, true);
        if (!sent.sent) return bad("Ask the owner to request a link from /forgot-password in their own browser.");
        const log = await db.from("admin_audit_logs").insert({
          admin_user_id: actor,
          admin_email: email,
          action,
          target_merchant_id: u.id,
          target_name: u.name,
        });
        if (log.error) return bad("Email sent. Audit logging failed.", 500);
        done++;
        continue;
      }
      const { error } = await db.rpc("admin_change", {
        target: t.id,
        actor,
        actor_email: email,
        operation: action,
        expected: t.version,
        why: b.reason || null,
      });
      if (error) {
        unsuccessful.push({ target_merchant_id: t.id, detail: { outcome: "failed" } });
        failed.push(u.id);
        continue;
      }
      done++;
    }
    clearMerchantSessionCache();
    const auditError = unsuccessful.length
      ? (
          await db
            .from("admin_audit_logs")
            .insert(unsuccessful.map((x) => ({ ...x, admin_email: email, admin_user_id: actor, action })))
        ).error
      : null;
    return Response.json({
      failed,
      message: [
        done + " completed",
        auditError ? "Some outcomes could not be logged." : "",
        skipped.length ? "Skipped " + skipped.join(", ") : "",
        failed.length ? "Failed " + failed.map((id) => eligible.find((x) => x.id === id)?.name).join(", ") : "",
      ]
        .filter(Boolean)
        .join(" · "),
    });
  } catch (err) {
    console.error("Admin operation failed", b.operation, err instanceof Error ? err.name : "database");
    return bad(
      b.operation === "sync"
        ? "Could not verify provider charges. Check the billing connection and date range."
        : "Could not complete this request. Refresh and check the account before retrying.",
      503,
    );
  }
}
export async function GET() {
  const gate = await requireAdmin();
  if ("error" in gate) return gate.error;
  return Response.json({ ready: true });
}

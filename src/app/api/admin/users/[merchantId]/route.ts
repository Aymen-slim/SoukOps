import { requireAdmin } from "@/lib/admin/guard";
async function retired() {
  const gate = await requireAdmin();
  if ("error" in gate) return gate.error;
  return Response.json({ error: "Refresh the admin console. This endpoint has been retired." }, { status: 410 });
}
export { retired as DELETE, retired as GET };

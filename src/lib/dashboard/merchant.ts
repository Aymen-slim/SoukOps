import { isBusinessType, type BusinessType } from "@/lib/domain/business";
import { isProCategory, isWorkspaceMode, type ProCategory, type WorkspaceMode } from "@/lib/pro/types";
import { createAdminClient } from "@/lib/supabase/admin";
import { isReplyLanguage, type ReplyLanguage } from "@/lib/pipeline/seller-voice";

type Admin = ReturnType<typeof createAdminClient>;

export interface DemoMerchant {
  id: string;
  name: string;
  slug: string | null;
  payment_link: string | null;
  free_delivery_threshold_millimes: number | null;
  courier_mode: "mock_api" | "browser" | "real_api";
  reply_language: ReplyLanguage;
  ai_instructions: string;
  business_type: BusinessType;
  business_description: string;
  workspace_mode: WorkspaceMode;
  pro_category: ProCategory | null;
  is_sandbox: boolean;
  is_admin: boolean;
  account_status: "active" | "suspended";
  ai_suspended: boolean;
  suspended_at: string | null;
  suspended_reason: string | null;
}

export const ADMIN_COLUMNS =
  "id, name, slug, payment_link, free_delivery_threshold_millimes, courier_mode, reply_language, ai_instructions, business_type, business_description, workspace_mode, pro_category, is_sandbox, is_admin, account_status, ai_suspended, suspended_at, suspended_reason";

export const SHOP_COLUMNS =
  "id, name, slug, payment_link, free_delivery_threshold_millimes, courier_mode, reply_language, ai_instructions, business_type, business_description, workspace_mode, pro_category, is_sandbox";

export const PRE_PRO_COLUMNS =
  "id, name, slug, payment_link, free_delivery_threshold_millimes, courier_mode, reply_language, ai_instructions, business_type, business_description, is_sandbox";

export const LEGACY_COLUMNS = "id, name, payment_link, free_delivery_threshold_millimes, courier_mode";

export function mapMerchant(row: Record<string, unknown>): DemoMerchant {
  const mode = row.courier_mode;
  return {
    id: String(row.id),
    name: String(row.name ?? "Shop"),
    slug: typeof row.slug === "string" ? row.slug : null,
    payment_link: (row.payment_link as string | null) ?? null,
    free_delivery_threshold_millimes: (row.free_delivery_threshold_millimes as number | null) ?? null,
    courier_mode: mode === "browser" || mode === "real_api" || mode === "mock_api" ? mode : "mock_api",
    reply_language: isReplyLanguage(row.reply_language) ? row.reply_language : "derja",
    ai_instructions: typeof row.ai_instructions === "string" ? row.ai_instructions : "",
    business_type: isBusinessType(row.business_type) ? row.business_type : "general",
    business_description: typeof row.business_description === "string" ? row.business_description : "",
    workspace_mode: isWorkspaceMode(row.workspace_mode) ? row.workspace_mode : "ecommerce",
    pro_category: isProCategory(row.pro_category) ? row.pro_category : null,
    is_sandbox: Boolean(row.is_sandbox),
    is_admin: Boolean(row.is_admin),
    account_status: row.account_status === "suspended" ? "suspended" : "active",
    ai_suspended: Boolean(row.ai_suspended),
    suspended_at: typeof row.suspended_at === "string" ? row.suspended_at : null,
    suspended_reason: typeof row.suspended_reason === "string" ? row.suspended_reason : null,
  };
}

/** Selects one merchant row with fallback across schema migration levels (0014 -> 0007 -> 0006 -> 0001). */
export async function selectMerchantRow(
  build: (columns: string) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<DemoMerchant | null> {
  for (const cols of [ADMIN_COLUMNS, SHOP_COLUMNS, PRE_PRO_COLUMNS, LEGACY_COLUMNS]) {
    const res = await build(cols);
    if (!res.error && res.data) return mapMerchant(res.data as Record<string, unknown>);
    if (!res.error) return null;
    if (!/column .* does not exist|could not find .*column/i.test(res.error.message)) throw new Error("Workspace lookup unavailable");
  }
  return null;
}

async function oldestShop(supabase: Admin, sandbox: "exclude" | "any"): Promise<DemoMerchant | null> {
  return selectMerchantRow((cols) => {
    let query = supabase.from("merchants").select(cols).order("created_at", { ascending: true }).limit(1);
    if (sandbox === "exclude") query = query.eq("is_sandbox", false);
    return query.maybeSingle();
  });
}

/** Oldest real shop — the one `npm run seed:catalog` already uses. Sandboxes are skipped. */
export async function getDemoMerchant(supabase: Admin): Promise<DemoMerchant | null> {
  return oldestShop(supabase, "exclude");
}

export async function getShopBySlug(supabase: Admin, slug: string): Promise<DemoMerchant | null> {
  return selectMerchantRow((cols) => supabase.from("merchants").select(cols).eq("slug", slug).maybeSingle());
}

function safeId(value: string): boolean {
  return /^[0-9A-Za-z._-]{1,80}$/.test(value);
}

async function shopByColumn(supabase: Admin, column: string, value: string): Promise<DemoMerchant | null> {
  if (!safeId(value)) return null;
  return selectMerchantRow((cols) =>
    supabase.from("merchants").select(cols).eq(column, value).eq("is_sandbox", false).maybeSingle(),
  );
}

export async function merchantForWhatsAppPhone(supabase: Admin, phoneNumberId: string | null): Promise<DemoMerchant | null> {
  if (!phoneNumberId || !safeId(phoneNumberId)) return null;
  const { data, error } = await supabase.from("merchants").select(ADMIN_COLUMNS)
    .eq("whatsapp_phone_number_id", phoneNumberId).eq("is_sandbox", false).maybeSingle();
  if (error) throw new Error("Could not verify WhatsApp destination");
  return data ? mapMerchant(data) : null;
}

export async function merchantForFacebookPage(supabase: Admin, pageId: string | null, platform: "instagram" | "messenger"): Promise<DemoMerchant | null> {
  if (!pageId) return null;
  return shopByColumn(supabase, platform === "instagram" ? "instagram_business_id" : "messenger_page_id", pageId);
}

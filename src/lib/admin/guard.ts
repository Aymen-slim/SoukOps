import { NextResponse } from "next/server";
import { getServerEnv } from "@/lib/env";
import { selectMerchantRow, type DemoMerchant } from "@/lib/dashboard/merchant";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

type AdminDb = ReturnType<typeof createAdminClient>;

/** Parses comma-separated `ADMIN_EMAILS` env var into a normalized lowercase Set. */
export function configuredAdminEmails(raw = getServerEnv().ADMIN_EMAILS): Set<string> {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(/[,;\s]+/)) {
    const clean = part.trim().toLowerCase();
    if (clean && clean.includes("@")) out.add(clean);
  }
  return out;
}

/** Pure helper checking whether an email matches the configured platform admin allowlist. */
export function isAdminEmail(email: string | null | undefined, rawEnv = getServerEnv().ADMIN_EMAILS): boolean {
  if (!email) return false;
  return configuredAdminEmails(rawEnv).has(email.trim().toLowerCase());
}

/**
 * Resolves the signed-in platform administrator for `/admin` and `/api/admin/*`.
 * Always verifies a live Supabase Auth user (rejects sandboxes and guests) and
 * confirms either `ADMIN_EMAILS` membership or `merchants.is_admin = true`.
 */
export async function requireAdmin(): Promise<
  | {
      supabase: AdminDb;
      adminUserId: string;
      adminEmail: string;
      adminMerchant: DemoMerchant | null;
    }
  | { error: NextResponse }
> {
  let adminDb: AdminDb;
  try {
    adminDb = createAdminClient();
  } catch (err) {
    return {
      error: NextResponse.json(
        { error: err instanceof Error ? err.message : "Supabase is not configured" },
        { status: 500 },
      ),
    };
  }

  let userId: string | null = null;
  let userEmail: string | null = null;
  try {
    const supabase = await createClient();
    const { data, error } = await supabase.auth.getUser();
    if (!error && data.user) {
      userId = data.user.id;
      userEmail = data.user.email ?? null;
    }
  } catch {
    userId = null;
  }

  if (!userId || !userEmail) {
    return {
      error: NextResponse.json(
        { error: "Sign in with an administrator account to access Platform Admin." },
        { status: 401 },
      ),
    };
  }

  const merchant = await selectMerchantRow((cols) =>
    adminDb.from("merchants").select(cols).eq("owner_user_id", userId).maybeSingle(),
  );

  const authorized = isAdminEmail(userEmail) || Boolean(merchant?.is_admin);
  if (!authorized || merchant?.is_sandbox || merchant?.account_status === "suspended") {
    return {
      error: NextResponse.json(
        {
          error:
            "An active administrator account is required.",
        },
        { status: 403 },
      ),
    };
  }

  return {
    supabase: adminDb,
    adminUserId: userId,
    adminEmail: userEmail.toLowerCase(),
    adminMerchant: merchant,
  };
}

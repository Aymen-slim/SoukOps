import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { getServerEnv } from "@/lib/env";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { selectMerchantRow, type DemoMerchant } from "@/lib/dashboard/merchant";

export const SANDBOX_COOKIE = "wassalha_sandbox";
export { WORKSPACE_MODE_COOKIE } from "./workspace-routing";

type Admin = ReturnType<typeof createAdminClient>;

// Account permissions are checked on each request, including across server instances.
export function clearMerchantSessionCache(): void {}

function sandboxSecret(): string {
  const secret = getServerEnv().supabaseSecretKey;
  if (!secret) throw new Error("SUPABASE_SECRET_KEY is required to open a demo account");
  return secret;
}

export function signSandbox(merchantId: string): string {
  const sig = createHmac("sha256", sandboxSecret()).update(merchantId).digest("base64url");
  return `${merchantId}.${sig}`;
}

export function readSandboxId(token: string | undefined | null): string | null {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const merchantId = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^[0-9a-f-]{36}$/i.test(merchantId)) return null;
  let expected: string;
  try {
    expected = createHmac("sha256", sandboxSecret()).update(merchantId).digest("base64url");
  } catch {
    return null;
  }
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return merchantId;
}

async function shopById(supabase: Admin, id: string, sandboxOnly: boolean): Promise<DemoMerchant | null> {
  return selectMerchantRow((cols) => {
    let query = supabase.from("merchants").select(cols).eq("id", id);
    if (sandboxOnly) query = query.eq("is_sandbox", true);
    return query.maybeSingle();
  });
}

/** Logged-in workspace wins. Otherwise the signed demo-account cookie. */
export async function resolveRequestMerchant(): Promise<DemoMerchant | null> {
  const jar = await cookies();
  const allCookies = jar.getAll();
  const sbCookies = allCookies.filter((c) => c.name.startsWith("sb-"));
  const sandboxValue = jar.get(SANDBOX_COOKIE)?.value ?? "";

  if (sbCookies.length === 0 && !sandboxValue) {
    return null;
  }

  const admin = createAdminClient();
  if (sbCookies.length > 0) {
    try {
      const supabase = await createClient();
      const { data } = await supabase.auth.getUser();
      const userId = data.user?.id;
      if (userId) {
        const merchant = await selectMerchantRow((cols) =>
          admin.from("merchants").select(cols).eq("owner_user_id", userId).maybeSingle(),
        );
        if (merchant) {
          return merchant;
        }
      }
    } catch {
      // Public env or session cookies may be absent. Fall through to the sandbox cookie.
    }
  }

  const sandboxId = readSandboxId(sandboxValue);
  if (!sandboxId) {
    return null;
  }
  const merchant = await shopById(admin, sandboxId, true);

  return merchant;
}

export function sandboxCookieOptions(): {
  httpOnly: true;
  sameSite: "lax";
  path: string;
  maxAge: number;
  secure: boolean;
} {
  return {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
    secure: process.env.NODE_ENV === "production",
  };
}

export function workspaceModeCookieOptions(): {
  httpOnly: true;
  sameSite: "lax";
  path: string;
  maxAge: number;
  secure: boolean;
} {
  return {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
    secure: process.env.NODE_ENV === "production",
  };
}

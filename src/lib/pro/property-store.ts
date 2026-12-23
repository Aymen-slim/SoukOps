import { z } from "zod";
import type { createAdminClient } from "@/lib/supabase/admin";
import { propertySchema } from "./property";

export function checkoutHosts() {
  return (process.env.PROPERTY_CHECKOUT_HOSTS ?? "").split(",").map(h=>h.trim().toLowerCase()).filter(Boolean);
}
export async function propertiesFor(db: ReturnType<typeof createAdminClient>, merchantId:string) {
  const {data,error} = await db.from("property_listings").select("*").eq("merchant_id",merchantId).order("reference");
  if (error) throw new Error("Property catalog unavailable. Check migration 0015.");
  return z.array(propertySchema).parse(data);
}

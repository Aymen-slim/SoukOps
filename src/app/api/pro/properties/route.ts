import { NextResponse } from "next/server";
import { z } from "zod";
import { requireProMerchant } from "@/lib/pro/guard";
import { approvedCheckout, leadSchema, propertySchema } from "@/lib/pro/property";
import { checkoutHosts, propertiesFor } from "@/lib/pro/property-store";
import { getCalendarConnection } from "@/lib/calendar/calendar-store";
import { pushEventToGoogleCalendar } from "@/lib/calendar/google-calendar";

const fail = (error:string,status=400) => NextResponse.json({error},{status});
async function agency() {
  const gate = await requireProMerchant();
  if ("error" in gate) return gate;
  if (gate.merchant.pro_category !== "real_estate" || gate.merchant.is_sandbox)
    return {error:fail("Sign in with a real estate workspace to manage listings.",403)};
  return gate;
}

export async function GET() {
  const gate = await agency();
  if ("error" in gate) return gate.error;
  const {merchant,supabase} = gate;
  try {
    const listings = await propertiesFor(supabase,merchant.id);
    const {data,error} = await supabase.from("conversations").select("id,channel,slots")
      .eq("merchant_id",merchant.id).neq("channel","simulator").eq("slots->property->>stage","pending")
      .order("updated_at",{ascending:false});
    if (error) return fail("Could not load viewing requests.",503);
    const visits = data.map(row=>({id:row.id, channel:row.channel, lead:leadSchema.parse(row.slots.property)}));
    return NextResponse.json({listings,visits,hosts:checkoutHosts()});
  } catch {
    return fail("Could not load the property workspace. Check migration 0015 and the database connection.",503);
  }
}

const actionSchema = z.discriminatedUnion("action",[
  z.object({action:z.literal("save"),listing:propertySchema,editing:z.boolean()}),
  z.object({action:z.literal("review"),id:z.string().uuid(),lead:leadSchema,approve:z.boolean()}),
]);
export async function POST(req:Request) {
  const gate = await agency();
  if ("error" in gate) return gate.error;
  const {merchant,supabase} = gate;
  const parsed = actionSchema.safeParse(await req.json().catch(()=>null));
  if (!parsed.success) return fail("Check the reference, price and property details. Keep prices and links in their own fields.");
  const input=parsed.data;
  if (input.action==="save") {
    const link=input.listing.payment_url;
    if (link && !approvedCheckout(link,checkoutHosts())) return fail("Use HTTPS and an approved payment provider.");
    const table = supabase.from("property_listings");
    const query = input.editing ? table.update(input.listing).eq("merchant_id",merchant.id).eq("reference",input.listing.reference)
      : table.insert({...input.listing,merchant_id:merchant.id});
    const {error} = await query.select("reference").single();
    if (error) return fail(error.code==="23505" ? "Reference already exists. Edit the existing listing." : "Listing could not be saved.",409);
    return NextResponse.json({message:"Listing saved."});
  }
  const {data,error} = await supabase.rpc("review_property_visit",{
    agency:merchant.id,thread:input.id,expected:input.lead,approve:input.approve,
  });
  if (error || !data) return fail("Could not review the request. Refresh before retrying.",503);
  if (data.error) return fail(data.error,409);
  if (data.declined) return NextResponse.json({message:"Declined. Follow up in the inbox."});
  let message = "Booked locally.";
  try {
    const connection = await getCalendarConnection(supabase,merchant.id);
    if (connection?.auto_push) {
      await pushEventToGoogleCalendar(supabase,merchant.id,data.event);
      message = "Booked locally and synced to Google Calendar.";
    }
  } catch {
    message = "Booked locally. Google sync failed. Retry from Calendar.";
  }
  return NextResponse.json({message:message+" Confirm with the client in the inbox."});
}

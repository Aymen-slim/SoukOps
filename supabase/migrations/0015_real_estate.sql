-- Agent-managed property catalog. All writes go through the authenticated Pro API.
begin;
alter table public.merchants drop constraint merchants_pro_category_check;
alter table public.merchants add constraint merchants_pro_category_check
  check (pro_category is null or pro_category in ('doctor','cameraman','creator','custom','real_estate'));
alter table public.pro_profiles drop constraint pro_profiles_profession_preset_check;
alter table public.pro_profiles add constraint pro_profiles_profession_preset_check
  check (profession_preset in ('doctor','cameraman','creator','custom','real_estate'));

create table public.property_listings (
  merchant_id uuid not null references public.merchants(id) on delete cascade,
  reference text not null check (reference ~ '^[A-Z]{2,6}-[0-9]{2,6}$'),
  offer text not null check (offer in ('rent','sale')),
  area text not null,
  rooms integer not null check (rooms between 0 and 15),
  sqm integer not null check (sqm between 1 and 10000),
  price_millimes bigint not null check (price_millimes between 1 and 99999999000),
  details text not null default '',
  status text not null check (status in ('available','reserved','rented','sold')),
  payment_url text,
  primary key (merchant_id, reference)
);
alter table public.property_listings enable row level security;
revoke all on public.property_listings from anon, authenticated;
grant select, insert, update on public.property_listings to service_role;

-- Serialize competing approvals for the same agency. Check the exact request
-- displayed to staff and only ever read client details from the locked row.
create function public.review_property_visit(
  agency uuid, thread uuid, expected jsonb, approve boolean
) returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  lead jsonb;
  listing public.property_listings%rowtype;
  starts timestamptz;
  booked public.workspace_calendar_events%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended(agency::text, 0));
  select slots->'property' into lead from public.conversations
    where merchant_id=agency and id=thread and channel <> 'simulator' for update;
  if lead is distinct from expected or (lead->>'stage') is distinct from 'pending' then
    return jsonb_build_object('error','This request has changed. Refresh and review again.');
  end if;
  if not approve then
    update public.conversations set slots=jsonb_set(slots,'{property,stage}','"declined"')
      where merchant_id=agency and id=thread;
    return jsonb_build_object('declined',true);
  end if;
  select * into listing from public.property_listings
    where merchant_id=agency and reference=lead->>'ref' and status='available' for update;
  if not found then return jsonb_build_object('error','Listing unavailable.'); end if;
  starts := (lead->>'start')::timestamptz;
  if starts is null or starts <= now() or starts > now()+interval '90 days'
    or nullif(lead->>'name','') is null or nullif(lead->>'phone','') is null then
    return jsonb_build_object('error','Check the date and contact details.');
  end if;
  if exists (select 1 from public.workspace_calendar_events
    where merchant_id=agency and status <> 'cancelled'
      and start_at < starts+interval '30 minutes' and end_at > starts) then
    return jsonb_build_object('error','Calendar conflict. Agree another time in the inbox.');
  end if;
  insert into public.workspace_calendar_events
    (merchant_id,title,start_at,end_at,location,event_type,status,source,conversation_id,client_name,client_phone)
    values (agency,'Viewing · '||listing.reference,starts,starts+interval '30 minutes',
      listing.area,'appointment','confirmed','inquiry',thread,lead->>'name',lead->>'phone')
    returning * into booked;
  update public.conversations set slots=jsonb_set(slots,'{property,stage}','"booked"')
    || jsonb_build_object('calendarEventId',booked.id)
    where merchant_id=agency and id=thread;
  return jsonb_build_object('event',to_jsonb(booked));
end $$;
revoke all on function public.review_property_visit(uuid,uuid,jsonb,boolean) from public,anon,authenticated;
grant execute on function public.review_property_visit(uuid,uuid,jsonb,boolean) to service_role;
commit;

-- Keep ingestion order (created_at) separate from the provider's reply window.
alter table public.messages
  add column if not exists provider_timestamp timestamptz,
  add column if not exists delivery_status text
    check (delivery_status in ('sent', 'delivered', 'read', 'failed'));

-- Only update the outbound message belonging to the webhook destination.
-- Row locking during the UPDATE also covers concurrent, out-of-order callbacks.
create or replace function public.apply_whatsapp_receipt(
  destination text, provider_id text, receipt text
) returns void language sql security invoker set search_path = public as $$
  update public.messages m set delivery_status = receipt
  from public.conversations c join public.merchants b on b.id = c.merchant_id
  where m.conversation_id = c.id and c.channel = 'whatsapp'
    and b.whatsapp_phone_number_id = destination and b.is_sandbox = false
    and m.direction = 'out' and m.external_id = provider_id
    and case receipt
      when 'read' then m.delivery_status is distinct from 'read'
      when 'delivered' then coalesce(m.delivery_status, '') not in ('delivered','read')
      when 'failed' then coalesce(m.delivery_status, '') in ('','sent')
      when 'sent' then m.delivery_status is null
      else false
    end;
$$;
revoke all on function public.apply_whatsapp_receipt(text, text, text) from public, anon, authenticated;
grant execute on function public.apply_whatsapp_receipt(text, text, text) to service_role;

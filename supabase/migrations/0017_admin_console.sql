-- Additive migration. Keep suspended as the access gate for older workers.
create table public.admin_searches (
 id uuid primary key default gen_random_uuid(), owner_id uuid not null references auth.users(id) on delete cascade,
 name text not null check(length(name) between 1 and 70), criteria jsonb not null, unique(owner_id,name)
);
create table public.admin_bills (
 id uuid primary key default gen_random_uuid(), provider text not null, scope text not null,
 from_date date not null, through_date date not null check(through_date>=from_date),
 currency text not null check(currency in ('USD','TND')), amount numeric(16,6) not null,
 source text not null check(source in ('invoice','report')), updated_at timestamptz not null default now(),
 updated_by uuid, unique(provider,scope,from_date,through_date)
);
create table public.admin_recycle (
 merchant_id uuid primary key references public.merchants(id) on delete cascade,
 login_id uuid, previous_status text not null, previous_reason text, previous_since timestamptz,
 removed_at timestamptz not null, expires_at timestamptz not null,
 claimed_at timestamptz, failure text
);
create index admin_due on public.admin_recycle(expires_at);
create table public.admin_recovery_reviews (
 merchant_id uuid primary key references public.merchants(id) on delete cascade,
 removed_at timestamptz not null, restored_at timestamptz not null, dismissed boolean not null default false
);
alter table public.admin_searches enable row level security;
alter table public.admin_bills enable row level security;
alter table public.admin_recycle enable row level security;
alter table public.admin_recovery_reviews enable row level security;
revoke all on public.admin_searches,public.admin_bills,public.admin_recycle,public.admin_recovery_reviews from anon,authenticated;
grant select,insert,update,delete on public.admin_searches,public.admin_bills,public.admin_recycle,public.admin_recovery_reviews to service_role;
alter table public.admin_audit_logs drop constraint admin_audit_logs_action_check;
alter table public.admin_audit_logs add constraint admin_audit_logs_action_check check(action in
('pause_ai','resume_ai','suspend_account','reactivate_account','delete_account','send_password_reset','toggle_admin','recycle','restore','export','invoice','report','cleanup_failed'));
create index admin_history on public.admin_audit_logs(target_merchant_id,created_at desc);
alter table public.merchants add column admin_revision bigint not null default 0;
-- Only the guarded server route may call this function. Admin targets are protected.
create function public.admin_change(target uuid,actor uuid,actor_email text,operation text,expected bigint,why text)
returns void language plpgsql set search_path='' as $$
declare m public.merchants%rowtype; bin public.admin_recycle%rowtype; at_time timestamptz;
begin
 select * into strict m from public.merchants where id=target for update;
 at_time:=clock_timestamp();
 if m.admin_revision<>expected or m.owner_user_id=actor or m.is_admin or actor is null then
   raise exception 'Protected or stale account';
 end if;
 select * into bin from public.admin_recycle where merchant_id=target for update;
 if found and operation<>'restore' then raise exception 'Already recycled'; end if;
 if operation='recycle' then
   insert into public.admin_recycle(merchant_id,login_id,previous_status,previous_reason,previous_since,removed_at,expires_at)
   values(target,m.owner_user_id,m.account_status,m.suspended_reason,m.suspended_at,at_time,at_time+interval '720 hours');
   update public.merchants set account_status='suspended',suspended_reason='Account in recycle bin',suspended_at=at_time where id=target;
   update public.courier_jobs j set status='held' from public.orders o
    where o.id=j.order_id and o.merchant_id=target and j.status in ('queued','awaiting_confirm');
 elsif operation='restore' then
   if bin.merchant_id is null or bin.claimed_at is not null or bin.expires_at<=at_time then raise exception 'Expired'; end if;
   update public.merchants set account_status=bin.previous_status,suspended_reason=bin.previous_reason,suspended_at=bin.previous_since where id=target;
   -- Do not replay inbound events if an old webhook is retried after restoration.
   update public.conversations set updated_at=greatest(updated_at,at_time) where merchant_id=target;
   insert into public.admin_recovery_reviews(merchant_id,removed_at,restored_at) values(target,bin.removed_at,at_time)
    on conflict(merchant_id) do update set removed_at=case when public.admin_recovery_reviews.dismissed then excluded.removed_at else public.admin_recovery_reviews.removed_at end, restored_at=excluded.restored_at,dismissed=false;
   delete from public.admin_recycle where merchant_id=target;
 elsif operation='suspend_account' and m.account_status='active' then
   update public.merchants set account_status='suspended', suspended_reason=why,suspended_at=at_time where id=target;
 elsif operation='reactivate_account' and m.account_status='suspended' then
   update public.merchants set account_status='active',suspended_reason=null,suspended_at=null where id=target;
 elsif operation in ('pause_ai','resume_ai') and m.account_status='active' then
   update public.merchants set ai_suspended=(operation='pause_ai') where id=target;
 else raise exception 'Invalid transition'; end if;
 update public.merchants set admin_revision=admin_revision+1 where id=target;
 insert into public.admin_audit_logs(admin_user_id,admin_email,action,target_merchant_id,target_user_id,target_name,reason)
 values(actor,actor_email,operation,target,m.owner_user_id,m.name,why);
end $$;
revoke all on function public.admin_change(uuid,uuid,text,text,bigint,text) from public,anon,authenticated;
grant execute on function public.admin_change(uuid,uuid,text,text,bigint,text) to service_role;

-- Old clients and duplicate workers cannot bypass the recovery deadline.
create function public.admin_protect_bin() returns trigger language plpgsql set search_path='' as $$
begin
 if exists(select 1 from public.admin_recycle where merchant_id=old.id) then
   if tg_op='DELETE' then
     if old.owner_user_id is not null or old.is_admin or not exists(select 1 from public.admin_recycle where merchant_id=old.id and claimed_at is not null and expires_at<=clock_timestamp()) then raise exception 'Protected workspace'; end if;
   elsif new.is_admin or (new.owner_user_id is distinct from old.owner_user_id and new.owner_user_id is not null) then
     raise exception 'Owner changes disabled during recovery';
   end if;
 elsif tg_op='DELETE' and not old.is_sandbox then raise exception 'Use recycle bin'; end if;
 if tg_op='DELETE' then return old; end if;
 return new;
end $$;
create trigger protect_recycled before delete or update of owner_user_id,is_admin on public.merchants
 for each row execute function public.admin_protect_bin();
-- Each expired account is removed in a single transaction. A failure rolls back
-- both deletes, leaves access blocked and records a non-sensitive error code.
create function public.admin_expire(preview boolean default true)
returns table(workspace uuid,outcome text) language plpgsql set search_path='' as $$
declare entry record;
begin
 for entry in select m.id,m.owner_user_id,m.account_status,m.is_admin,b.login_id
   from public.merchants m join public.admin_recycle b on m.id=b.merchant_id
   where b.expires_at<=clock_timestamp() order by b.expires_at limit 100 for update of m,b skip locked loop
   workspace:=entry.id;
   if preview then outcome:='due'; return next; continue; end if;
   begin
     if entry.is_admin or entry.account_status<>'suspended' or entry.owner_user_id is distinct from entry.login_id then raise exception 'Unsafe cleanup'; end if;
     update public.admin_recycle set claimed_at=clock_timestamp() where merchant_id=entry.id and expires_at<=clock_timestamp();
     if not found then raise exception 'Lease lost'; end if;
     if entry.login_id is not null then
       delete from auth.users where id=entry.login_id;
       if not found then raise exception 'Login missing'; end if;
     end if;
     delete from public.merchants where id=entry.id and owner_user_id is null;
     if not found then raise exception 'Workspace remains'; end if;
     insert into public.admin_audit_logs(admin_email,action,target_merchant_id) values('scheduler','delete_account',entry.id);
     outcome:='removed';
   exception when others then
     update public.admin_recycle set failure=sqlstate where merchant_id=entry.id;
     insert into public.admin_audit_logs(admin_email,action,target_merchant_id) values('scheduler','cleanup_failed',entry.id);
     outcome:='failed';
   end;
   return next;
 end loop;
end $$;
revoke all on function public.admin_expire(boolean) from public,anon,authenticated,service_role;
notify pgrst, 'reload schema';

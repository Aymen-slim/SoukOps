-- Platform Admin console, account governance (AI pause / account suspend / delete),
-- per-user AI usage & cost metering (integer micro-USD), and immutable admin audit logs.
-- Apply with the Supabase CLI (`supabase db push`) or paste into the SQL editor.

-- ----------------------------------------- merchants governance & admin role
alter table merchants
  add column if not exists is_admin boolean not null default false,
  add column if not exists account_status text not null default 'active',
  add column if not exists ai_suspended boolean not null default false,
  add column if not exists suspended_at timestamptz,
  add column if not exists suspended_reason text;

alter table merchants drop constraint if exists merchants_account_status_check;
alter table merchants add constraint merchants_account_status_check
  check (account_status in ('active', 'suspended'));

-- ----------------------------------- agent_events attribution & micro-USD cost
alter table agent_events
  add column if not exists merchant_id uuid references merchants(id) on delete set null,
  add column if not exists input_tokens integer,
  add column if not exists output_tokens integer,
  add column if not exists cost_usd_micros integer;

create index if not exists agent_events_merchant_created_idx
  on agent_events (merchant_id, created_at desc);

create index if not exists agent_events_created_idx
  on agent_events (created_at desc);

-- Backfill merchant_id on historical conversation-linked events when possible
update agent_events ae
set merchant_id = c.merchant_id
from conversations c
where ae.conversation_id = c.id
  and ae.merchant_id is null;

-- ---------------------------------------------------------- admin_audit_logs
create table if not exists admin_audit_logs (
  id uuid primary key default gen_random_uuid(),
  admin_user_id uuid,
  admin_email text not null,
  action text not null
    check (action in (
      'pause_ai',
      'resume_ai',
      'suspend_account',
      'reactivate_account',
      'delete_account',
      'send_password_reset',
      'toggle_admin'
    )),
  target_merchant_id uuid,
  target_user_id uuid,
  target_email text,
  target_name text,
  reason text,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists admin_audit_logs_created_idx
  on admin_audit_logs (created_at desc);

alter table admin_audit_logs enable row level security;

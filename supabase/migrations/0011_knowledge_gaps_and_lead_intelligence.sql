-- Knowledge Gaps & Recurring Question Alerts + Pro Lead Intelligence.
-- Shared across E-Commerce and Creator/Pro workspaces.
-- Apply with `supabase db push` or paste into the Supabase SQL editor.

create table if not exists workspace_knowledge_gaps (
  id uuid primary key default gen_random_uuid(),
  merchant_id uuid not null references merchants(id) on delete cascade,
  topic_key text not null,
  canonical_question text not null,
  sample_messages jsonb not null default '[]'::jsonb,
  waiting_conversation_ids uuid[] not null default '{}',
  ask_count integer not null default 1 check (ask_count >= 1),
  unique_senders_count integer not null default 1 check (unique_senders_count >= 1),
  status text not null default 'open'
    check (status in ('open', 'answered', 'dismissed')),
  owner_answer text,
  context_entry_id uuid references workspace_context_entries(id) on delete set null,
  alert_id uuid references pro_alerts(id) on delete set null,
  last_asked_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists workspace_knowledge_gaps_merchant_status_idx
  on workspace_knowledge_gaps (merchant_id, status, ask_count desc, last_asked_at desc);

create unique index if not exists workspace_knowledge_gaps_open_topic_uidx
  on workspace_knowledge_gaps (merchant_id, topic_key)
  where status = 'open';

alter table workspace_knowledge_gaps enable row level security;

do $$
begin
  begin
    alter publication supabase_realtime add table workspace_knowledge_gaps;
  exception when duplicate_object then
    null;
  end;
end $$;

-- Extend pro_alerts category check to support recurring knowledge gaps & hot leads.
alter table pro_alerts drop constraint if exists pro_alerts_category_check;
alter table pro_alerts add constraint pro_alerts_category_check
  check (
    category in (
      'opportunity_match',
      'medical_red_flag',
      'vip_quote',
      'custom_request',
      'angry_client',
      'deadline',
      'knowledge_gap',
      'hot_lead'
    )
  );

-- Lead intelligence columns on service_inquiries.
alter table service_inquiries
  add column if not exists lead_score integer check (lead_score is null or (lead_score >= 0 and lead_score <= 100)),
  add column if not exists lead_stage text check (lead_stage is null or lead_stage in ('casual', 'curious', 'qualified', 'hot', 'booked'));

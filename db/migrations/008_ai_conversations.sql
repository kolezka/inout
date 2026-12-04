-- AI chat: conversations keep their date range; answers store the numbers the app filled in.
create table ai_conversations (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 80),
  period_from date not null,
  period_to date not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ai_conversations_period_order check (period_to >= period_from)
);
create index ai_conversations_updated on ai_conversations (updated_at desc);

create table ai_messages (
  id bigserial primary key,
  conversation_id uuid not null references ai_conversations(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  status text not null default 'ok' check (status in ('ok', 'limited', 'unavailable', 'no_data')),
  body jsonb not null,
  created_at timestamptz not null default now()
);
create index ai_messages_conversation on ai_messages (conversation_id, id);

-- Chat questions count toward the same monthly limit as explanations.
alter table ai_requests add column kind text not null default 'explain' check (kind in ('explain', 'chat'));
alter table ai_requests add column conversation_id uuid references ai_conversations(id) on delete set null;

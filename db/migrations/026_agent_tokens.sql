-- Bearer tokens for AI agents connecting over MCP. Read-only access; only the hash is stored.

create table agent_tokens (
  id uuid primary key default gen_random_uuid(),
  label text not null check (length(label) between 1 and 60),
  token_hash bytea not null unique,
  token_hint text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

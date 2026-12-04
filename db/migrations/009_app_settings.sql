-- Owner overrides for server defaults. A null column means "use the server value".
-- The AI key is stored only encrypted with INOUT_SECRET_KEY, so a database backup alone cannot reveal it.
create table app_settings (
  id smallint primary key default 1 check (id = 1),
  ai_mode text check (ai_mode in ('server', 'custom', 'off')),
  ai_base_url text check (char_length(ai_base_url) <= 300),
  ai_model text check (char_length(ai_model) between 1 and 200),
  ai_api_key_enc bytea,
  ai_api_key_hint text check (char_length(ai_api_key_hint) <= 8),
  ai_monthly_limit integer check (ai_monthly_limit between 0 and 10000),
  ai_timeout_ms integer check (ai_timeout_ms between 1000 and 120000),
  session_ttl_hours integer check (session_ttl_hours between 1 and 2160),
  assistant_retention_days integer check (assistant_retention_days between 1 and 365),
  ios_shortcut_url text,
  updated_at timestamptz not null default now(),
  constraint app_settings_custom_ai check (ai_mode is distinct from 'custom' or (ai_base_url is not null and ai_model is not null))
);

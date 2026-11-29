-- Editable invoice document templates. Versions are append-only, so an issued invoice can always
-- name the exact template source it was rendered with. The built-in template lives in code and has no row.
create table invoice_templates (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 80),
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index invoice_templates_name on invoice_templates (lower(name));
-- At most one default; none means the built-in template is the default.
create unique index invoice_templates_one_default on invoice_templates (is_default) where is_default;

create table invoice_template_versions (
  id uuid primary key default gen_random_uuid(),
  template_id uuid not null references invoice_templates(id),
  version integer not null check (version >= 1),
  html text not null check (length(html) <= 200000),
  created_at timestamptz not null default now(),
  unique (template_id, version)
);

-- Draft: which template to use (null = default at issue time). Issued: the version actually used (null = built-in).
alter table invoices add column template_id uuid references invoice_templates(id);
alter table invoices add column template_version_id uuid references invoice_template_versions(id);

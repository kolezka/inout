-- Insights explain a date range, not only a calendar month. A month row becomes its full period.
alter table ai_requests add column period_from date;
alter table ai_requests add column period_to date;
update ai_requests set
  period_from = to_date(month || '-01', 'YYYY-MM-DD'),
  period_to = (to_date(month || '-01', 'YYYY-MM-DD') + interval '1 month' - interval '1 day')::date;
alter table ai_requests alter column period_from set not null;
alter table ai_requests alter column period_to set not null;
alter table ai_requests add constraint ai_requests_period_order check (period_to >= period_from);
alter table ai_requests drop column month;

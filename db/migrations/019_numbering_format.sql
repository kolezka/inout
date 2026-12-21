-- Owner-defined number templates. Existing series get the template that reproduces their old numbers,
-- so numbers issued after this migration are identical for unchanged settings. prefix stays for history only.
alter table numbering_series add column format text;
update numbering_series set format = case when reset = 'monthly' then prefix || '/{NR}/{MM}/{RRRR}' else prefix || '/{NR}/{RRRR}' end;
alter table numbering_series alter column format set not null;
alter table numbering_series add constraint numbering_series_format_check check (char_length(format) between 1 and 64);

-- 'never': one counter for the life of the series, period key 'all'.
alter table numbering_series drop constraint numbering_series_reset_check;
alter table numbering_series add constraint numbering_series_reset_check check (reset in ('yearly', 'monthly', 'never'));

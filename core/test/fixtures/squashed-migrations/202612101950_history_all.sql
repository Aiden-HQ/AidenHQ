-- A scope may take its history over every record, not only a day window: `history_days = -1` is that mode, and
-- `baseline_from` records the instant the baseline actually started (1970 for all history).
alter table core.source_scopes drop constraint source_scopes_history_days_check;
alter table core.source_scopes add constraint source_scopes_history_days_check check (history_days >= -1);
alter table core.source_scopes add column baseline_from timestamp with time zone;

comment on column core.source_scopes.history_days is 'Days of history the scope walks; -1 is all history.';
comment on column core.source_scopes.baseline_from is 'The start of the history baseline the scope actually used.';

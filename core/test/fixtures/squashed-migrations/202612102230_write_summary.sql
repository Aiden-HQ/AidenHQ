-- A write's plain-language approval summary, written once by the model and read by every later view of its card.
alter table core.writes add column summary jsonb;

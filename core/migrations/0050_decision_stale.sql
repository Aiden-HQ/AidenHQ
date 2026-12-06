-- A reject of a stale or duplicate decision (an operator or test session clearing it): never the owner's veto, so nothing
-- that reads vetoes or corrections counts it.
alter table core.decisions add column stale boolean not null default false;

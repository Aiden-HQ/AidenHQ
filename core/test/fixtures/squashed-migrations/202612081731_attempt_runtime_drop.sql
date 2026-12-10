-- Every agent runs in its computer (ADR 0024): the owned loop is gone, so an attempt no longer records the runtime it started
-- on. An attempt the owned loop left suspended resumes as a run in its computer, its loop steps unread.
alter table core.attempts drop column runtime;

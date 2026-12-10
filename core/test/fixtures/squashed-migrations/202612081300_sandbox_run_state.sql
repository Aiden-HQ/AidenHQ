-- What an agent box's calls left for its attempt's finish (ADR 0024): a close and its note, a parentless report's words,
-- whether work went through, tasks filed. Written in each call's own transaction, before Codex hears the answer.
alter table core.sandboxes add column run_state jsonb;

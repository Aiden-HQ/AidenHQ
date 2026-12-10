-- Judgment dispatch (C3): a queued item is due like an owed filing. The dispatcher claims due items of one authority class
-- (`claim`: the wake that took them, until `claim_until`: the backoff is the lease) and asks inbox-agent once for them; the
-- run that reads them binds them to its attempt (`reader`, `reader_fence`), and only that attempt records their outcome.
-- An expired claim, a refused ask or a run that left items undecided makes them due again; nothing is dropped.
alter table items add column claim_until timestamptz;
alter table items add column reader text;
alter table items add column reader_fence int;
alter table items drop column claim_at;
update items set claim = null, next_at = now() where state = 'queued';

-- The core is the one truth for which task holds a conversation (C4 filings), lane A owes each source's Day 0, and Intake
-- learns no rules: their old tables go.
drop table markers;
drop table tasks;
drop table routed;
drop table day0;
drop table decisions;
drop table proposals;

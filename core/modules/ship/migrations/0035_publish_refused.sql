-- A fix task's publish the remote refused on a repository rule (signed commits, a protected branch): GitHub's words and
-- code, the commit it refused and the PR head it was to land on. The round holds the PR for a person at that head; a new
-- head (or a hand-off) clears it.
alter table fixes
  add column refused text,
  add column refused_code text,
  add column refused_at text,
  add column refused_head text;

-- When the agent decided an item, so "what did you last do" reads in order (intake_decisions_recent). Earlier rows fall back to when they arrived.
alter table items add column decided_at timestamptz;

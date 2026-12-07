-- A fork's pull request is reviewed by code review before Ship does anything else with it: the one-off review Ship asks at the
-- head (kind fork_review), landed once the call delivered.
alter table asks drop constraint asks_kind_check, add constraint asks_kind_check check (kind in ('retarget', 'update', 'rerun', 'unwedge', 'title', 'resolve', 'fork_review'));

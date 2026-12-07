-- Approval carry-forward: the head a smaller retry of the approval check was asked at, what a hold is waiting for, the review
-- threads (root comment ids) a fix task was asked to answer, and the one resolve of a head's threads Ship asks.
alter table adoptions add column carry_head text, add column held_for text;
alter table fixes add column threads jsonb not null default '[]';
alter table asks drop constraint asks_kind_check, add constraint asks_kind_check check (kind in ('retarget', 'update', 'rerun', 'unwedge', 'title', 'resolve'));

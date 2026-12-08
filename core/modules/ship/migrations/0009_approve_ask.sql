-- The GitHub App's approving review, and the dismissal of its earlier ones, are writes Ship asks at a head (asked again after a while, a few times).
alter table asks drop constraint asks_kind_check, add constraint asks_kind_check check (kind in ('retarget', 'update', 'rerun', 'unwedge', 'title', 'resolve', 'fork_review', 'approve', 'unapprove'));

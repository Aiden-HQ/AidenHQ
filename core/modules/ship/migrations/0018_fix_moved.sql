-- The head a fix task goes on from after the PR's head moved only by its base being merged in (github's `pr_head_moved`): the
-- task keeps its own head and marker, and a later round reads this one as the fix's, so it is not ended as another's push.
alter table fixes add column moved_to text;

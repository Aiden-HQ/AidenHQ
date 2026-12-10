-- The head a fix task goes on from after the PR's head moved only by its base being merged in (github's `pr_head_moved`): the
-- task keeps its own head and marker, and a later round reads this one as the fix's, so it is not ended as another's push.
alter table fixes add column moved_to text;

-- A repair commit the code host refused (the kernel's merge didn't take what the check kept): the conflicts are the Engineer's.
alter table repairs add column refused text;
-- The Engineer's words for what a repair left at its head, said at every round of that head until the head moves.
alter table repairs add column engineer_why text;

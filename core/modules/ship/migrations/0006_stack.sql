-- The head GitHub refused to queue as part of a stack: the next ask at that head goes through GitHub's stack API (pr_merge's `stack`).
alter table adoptions add column stack_head text;

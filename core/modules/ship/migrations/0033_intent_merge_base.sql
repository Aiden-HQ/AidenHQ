-- Intent checks recorded before the merge-base change stored the base branch's tip as `base`, not the pull request's
-- merge-base: a base-added path could never clear and re-filed `intent` forever. Clear the adoption's intent state so the
-- next round resumes without a new commit, and forget old-shape intent on fixes (a new conflict fix records it again).
update adoptions set intent_broken = null, intent_head = null, intent = null
 where intent_broken is not null or intent_head is not null or intent is not null;
update fixes set intent = null
 where intent is not null and intent->>'v' is distinct from '2';

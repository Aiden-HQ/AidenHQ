-- Intent checks recorded before the merge-base change stored the base branch's tip as `base`, not the pull request's
-- merge-base: a base-added path could never clear and re-filed `intent` forever. Clear the adoption's intent state so the
-- next round resumes without a new commit, and forget old-shape intent on fixes (an in-flight conflict fix whose intent
-- was dropped is held for a person when it lands). `intent_unverified` holds a merge whose intent could not be checked.
alter table adoptions add column if not exists intent_unverified text;
update adoptions set intent_broken = null, intent_head = null, intent = null, intent_unverified = null
 where intent_broken is not null or intent_head is not null or intent is not null or intent_unverified is not null;
update fixes set intent = null
 where intent is not null and intent->>'v' is distinct from '2';

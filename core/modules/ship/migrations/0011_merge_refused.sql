-- GitHub's last refusal of Ship's direct merge at the PR's current head (a missing App permission, a branch rule): the merge is
-- asked again hourly while the PR stays Ship's, and the fleet's settler hears of it (health.ts). A new head or hand-off clears it.
alter table adoptions add column refused text, add column refused_at timestamptz;

-- PRs held on such a refusal go back to work, carrying it: the next hourly ask finds out whether GitHub still refuses.
update adoptions set state = 'active', refused = substr(held_why, length('GitHub refused the merge: ') + 1), refused_at = now(), held_why = null, held_kind = null, held_for = null,
  merge_asks = 0, merge_asked_at = now()
-- A stack's refused queue entry stays a person's.
where state = 'held' and held_why like 'GitHub refused the merge: %' and stack_head is distinct from head;

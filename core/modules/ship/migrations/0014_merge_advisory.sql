-- GitHub's merge state is advisory (the merge is asked bound to the head and GitHub's answer decides), and a refused merge is
-- asked again on a backoff with no cap. PRs held on either old rule go back to work, due on the next pass ('epoch').
update adoptions set state = 'active', held_kind = null, held_why = null, held_for = null, merge_asks = 0, merge_asked_at = null, rounded_at = 'epoch'::timestamptz
where state = 'held' and held_kind = 'stall'
  and held_why in ('the code host won''t merge it: GitHub won''t merge it (blocked by a branch rule)', 'GitHub did not merge it after 3 asks at this head',
    -- The legacy import's words for the same BLOCKED read.
    'blocked by a branch rule ship doesn''t handle');

-- The base each adopted PR was last seen on: a change (a retarget by anyone) brings the new base in before the PR merges, so CI
-- runs against it (ci.yml no longer runs on a PR's `edited`). Null until the next round records it.
alter table adoptions add column base text;

-- Since when GitHub's merge state has read stale at the head with every gate green (a settle: nothing sent, so a ready read merges at
-- once); past a quarter of an hour it is said on the PR and to the fleet.
alter table adoptions add column settling_since timestamptz;

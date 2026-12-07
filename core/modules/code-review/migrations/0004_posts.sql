-- A recorded review's post as code rendered it (src/post.ts): sent as the module's own `github_pr_review`, and sent again
-- unchanged when its delivery is replayed.
alter table runs add column post jsonb;
-- A PR's review (an audit posts nothing) recorded under the old wiring and still waiting for its PR reviewer's post (that task and its tool are gone) runs
-- again as a check, so it is posted the new way.
update runs set status = 'queued', posted = null, check_id = null, check_hash = null, receipt = null, started_at = null
  where number > 0 and status = 'done' and posted = 'pending' and post is null;

-- A recorded review's post as code rendered it (src/post.ts): sent as the module's own `github_pr_review`, and sent again
-- unchanged when its delivery is replayed.
alter table runs add column post jsonb;

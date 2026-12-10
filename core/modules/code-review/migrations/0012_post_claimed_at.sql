-- When a review's post was handed to GitHub (the `post_position` claim). The confirmation timeout is measured from here, not
-- from the end of the review: a review recorded long before its post was claimed is not expired the moment the claim is made.
alter table runs add column post_claimed_at timestamptz;
-- Existing claims were timed from the end of the review: give them that instant so they stay expirable.
update runs set post_claimed_at = coalesce(ended_at, created_at) where post_position is not null;

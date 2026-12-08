-- The review ids of the GitHub App's own approvals (`pr_approve`), with the head each stood on: only an approval recorded here
-- is the App's (a session box's App token can post a review as the same bot), and a later approval at another head
-- dismisses the earlier ones. Recorded once GitHub confirmed the review.
create table app_approvals (
  repo text not null,
  number integer not null,
  review_id bigint not null,
  head text not null,
  at timestamptz not null default now(),
  primary key (repo, number, review_id)
);

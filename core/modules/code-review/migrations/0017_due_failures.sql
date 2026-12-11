-- How many times a PR's work pass failed since it last succeeded: the pass gives the PR up (an error status) after a few.
alter table due add column failures integer not null default 0;

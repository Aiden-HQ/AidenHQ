-- How many times a PR's work pass failed at one head since it last succeeded: the pass gives that head up (an error status) after a few.
alter table due add column failures integer not null default 0;
alter table due add column failed_head text;

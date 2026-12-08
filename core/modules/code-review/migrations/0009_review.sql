-- What a finished review reported, whole (its coverage, cost, withheld counts and each finding's own fields), so a run's detail
-- and a repo review's report read it back as the review said it. Runs recorded before this have none.
alter table runs add column review jsonb;

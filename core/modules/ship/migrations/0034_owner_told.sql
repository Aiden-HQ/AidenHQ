-- The head the owner was last told waits on a person's review.
alter table adoptions add column owner_told text;

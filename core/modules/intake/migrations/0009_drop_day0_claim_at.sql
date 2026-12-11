-- Contract phase of 0006: the release that still wrote `day0` and `items.claim_at` is gone (the Day 0 mark is an event field now).
drop table day0;
alter table items drop column claim_at;

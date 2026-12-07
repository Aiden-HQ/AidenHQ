-- The base a stored tier was read for: a retarget makes it stale like a new head or new rules. Rows read before this column
-- existed were read for the base they hold.
alter table prs add column tier_base text;
update prs set tier_base = base_ref where tier_head is not null;

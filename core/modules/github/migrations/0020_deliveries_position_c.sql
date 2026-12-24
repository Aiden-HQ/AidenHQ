-- The work pass reads and clears an event's stashed effects by position prefix; a bytewise index keeps that range on an
-- index whatever the database collation.
create index deliveries_position_c on deliveries (position collate "C");

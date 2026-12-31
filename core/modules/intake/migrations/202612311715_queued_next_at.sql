-- A queued item is always due: rows queued without `next_at` were hidden from the dispatcher's claim and from the
-- worklist (`next_at is not null`). Make them due now so the next judgment pass claims and decides them.
update items set next_at = now() where state = 'queued' and next_at is null;

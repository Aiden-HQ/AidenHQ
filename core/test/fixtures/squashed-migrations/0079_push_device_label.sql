-- A phone's name and its last good delivery, as the Board's devices card shows them.
alter table core.push_subscriptions add column label text not null default '';
alter table core.push_subscriptions add column last_ok timestamptz;
-- One row per browser subscription, so enrolling the same browser twice is one device.
create unique index push_subscriptions_endpoint on core.push_subscriptions (workspace_id, endpoint);

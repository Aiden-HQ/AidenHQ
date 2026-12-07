-- The status note Ship has sent and not yet heard delivered: `said` is set only when the kernel reports that very send delivered
-- (`saying_ref` names it), so a post that failed is sent again by the next round. `saying_at` bounds how long a note in flight holds
-- back a repeat of itself.
alter table adoptions add column saying text, add column saying_ref text, add column saying_at timestamptz;

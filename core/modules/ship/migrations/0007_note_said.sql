-- The status note Ship has sent and not yet heard delivered: `said` is set only when the kernel reports the post delivered, so a
-- post that failed is sent again by the next round. `saying_at` bounds how long a note in flight holds back a repeat.
alter table adoptions add column saying text, add column saying_at timestamptz;

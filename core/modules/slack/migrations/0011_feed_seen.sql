-- The scopes the live feed delivered into, and when last: what a gap in the feed may have hidden, stored or not.
create table feed_seen (
  scope text primary key,
  at timestamptz not null default now()
);
create index feed_seen_at on feed_seen (at);

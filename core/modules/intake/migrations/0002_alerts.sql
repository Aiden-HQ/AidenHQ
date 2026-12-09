-- The last alert sent for a conversation: one alert per conversation an hour, keyed by the source's own conversation.
create table alerts (conv text primary key, item text not null, at timestamptz not null default now());

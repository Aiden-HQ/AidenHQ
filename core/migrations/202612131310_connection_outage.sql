-- A vendor that stops answering is an outage, not a sign-out: `outage_since` is when this one began (kept across restarts
-- and republication, for the 24 h notice); `app_refused` marks a sign-in the vendor refused because of the sign-in app itself
-- (its client id or secret), whose fix is the app's settings rather than a plain reconnect.
alter table core.connections add column outage_since timestamptz, add column app_refused boolean not null default false;

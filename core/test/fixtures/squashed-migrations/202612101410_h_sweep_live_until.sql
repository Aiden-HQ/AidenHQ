-- A released claim leaves no expiry behind: `live_until` only means something beside a `live_run`.
update core.source_scopes set live_until = null where live_run is null and live_until is not null;
alter table core.source_scopes add constraint source_scopes_live_until_claim check (live_until is null or live_run is not null);

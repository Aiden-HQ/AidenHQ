-- A released claim leaves no expiry behind: `live_until` only means something beside a `live_run`.
update core.source_scopes set live_until = null where live_run is null and live_until is not null;

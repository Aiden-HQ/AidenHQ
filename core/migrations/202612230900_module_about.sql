-- What a module's manifest says about turning it on (title, note, access, requires), kept for when it is off.
alter table core.modules add column about jsonb;

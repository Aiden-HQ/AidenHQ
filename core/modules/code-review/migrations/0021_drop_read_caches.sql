-- Contract phase of 0019: `pass_cache` replaced these, and core-2026.12.12.4 (the required stop every host has run) no longer reads
-- or writes them.
drop table diff_cache, thread_cache, spec_cache;

-- The storage 0021_native_engines retired: no release since the core-2026.12.12.5 stop reads it (#4756).
drop table deepsec_records, setups;
alter table runs drop column audit, drop column focus;

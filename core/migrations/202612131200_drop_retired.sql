-- Contract phase for objects core-2026.12.12.4 (the required stop every host has run) no longer reads or writes: device pairing
-- codes, the cutover's imported spend (its day totals live in `core.spend_days`), the board's legacy-id write lookup and the
-- connections' copied account list (derived by `core.connection_account_list`).
drop table core.pair_codes;
drop table core.spend_imported;
drop index core.writes_legacy;
alter table core.connections drop column accounts;

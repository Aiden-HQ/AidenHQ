-- No release hands an earlier version's stored calls to the work pass any more: nothing writes or reads `owed_calls`.
drop table owed_calls;

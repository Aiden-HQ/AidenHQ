-- The carry of legacy's findings is over: nothing reads the seed gate, the verdicts staged for it or the republish marks.
drop table seeded;
drop table legacy_verdicts;
drop table republish;
alter table findings drop column republish_seq;
alter table zerowire drop column republish_seq;

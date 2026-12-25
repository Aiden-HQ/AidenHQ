-- The base tip a branch update was asked against: when the base moves, the update is asked again at the same head.
alter table asks add column base_sha text;

-- Intake learns no rules: the owner's ignore list is the only drop. Learned rules and what they were learned from go; owner rules stay.
delete from rules where origin = 'learned';
drop table decisions;
drop table proposals;

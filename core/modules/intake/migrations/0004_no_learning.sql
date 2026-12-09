-- Intake learns no rules: the owner's ignore list is the only drop. Learned rules and what they were learned from go; owner rules stay.
-- The two tables stay (empty, unused) for one release so a rollback finds them; a later migration drops them.
delete from rules where origin = 'learned';
delete from decisions;
delete from proposals;

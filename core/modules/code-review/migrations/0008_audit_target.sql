-- The target a repository audit run reviews (a lens, or a catalog option id), kept apart from `why`, which a failed run overwrites
-- with its reason (code_review_report reads the target and its lens from here).
alter table runs add column audit text;
update runs set audit = substr(why, 7) where number = 0 and why like 'audit:%';

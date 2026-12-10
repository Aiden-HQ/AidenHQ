-- Whether a needs-decision issue passed the escalation gate when it was asked (`github.decision_asked`) or was re-judged once by the
-- sweep after the gate began: the issues already waiting then are re-checked once, so the owner is not left holding what the gate refuses.
alter table decisions add column checked boolean not null default false;

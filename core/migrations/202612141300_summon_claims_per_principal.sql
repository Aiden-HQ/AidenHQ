-- Claims are keyed by person: two people's claims on one conversation and agent may both be open (and a representative's beside
-- the owner's), so the older one-claim-per-agent index goes; `summon_claims_open_principal` keeps one per person.
drop index core.summon_claims_open;

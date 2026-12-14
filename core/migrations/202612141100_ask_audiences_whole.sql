-- Whether an ask's member snapshot is everyone who can read the conversation (a direct message, a private conversation), as only
-- the identity source says: a public channel can be read by people who never joined it, so its list is never whole.
alter table core.ask_audiences add column whole boolean not null default false;

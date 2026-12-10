-- What an owner notice is about (`connection:<name>`), set by the core: the digest leaves out a held line whose subject an
-- alert already told the owner about.
alter table core.notices add column subject text;

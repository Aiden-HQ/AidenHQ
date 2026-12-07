-- The owner's name given at install (AIDENHQ_OWNER_NAME): the setup page's Name field starts with it, and the owner can change it.
alter table core.setup_tokens add column name text;

-- The vendor's own name for a connected account (a GitHub login), as the connection's module reported it with the credential the
-- account signs in with. A new sign-in clears it until the module reports again; removing the account removes it.
alter table core.connection_accounts add column identity text check (identity is null or char_length(identity) between 1 and 200);

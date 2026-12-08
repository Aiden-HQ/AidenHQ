-- The web addresses a connected account's vendor serves it under, each with the vendor's own id for it ({"acme.slack.com": "T012AB"}),
-- as the connection's module reported them with the account's credential. The board opens links to those hosts in the vendor's app.
-- The module reports them again on each reconcile of the account, so they follow a sign-in that moved to another workspace; removing
-- the account removes them.
alter table core.connection_accounts add column link_hosts jsonb check (link_hosts is null or jsonb_typeof(link_hosts) = 'object');

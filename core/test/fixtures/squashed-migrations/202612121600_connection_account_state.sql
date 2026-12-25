-- An account's state lives on its own row. `expired_at` is set when its sign-in lapsed and cleared by the next sign-in or refresh
-- that works. The account list a connection's status shows is derived at read time by `core.connection_account_list` (a borrowing
-- connection lists the accounts of the connection whose sign-in it uses), so no second copy is kept in step. The old
-- `core.connections.accounts` stays for the release before this one, which still reads it (a later release drops it).
alter table core.connection_accounts add column expired_at timestamp with time zone;
update core.connection_accounts a set expired_at = now()
 where exists (select 1 from core.connections c, jsonb_array_elements(c.accounts) e
                where c.workspace_id = a.workspace_id and c.name = a.connection and e ->> 'state' = 'expired' and a.account in (e ->> 'id', e ->> 'label'));
create view core.connection_account_list as
  select c.workspace_id, c.name,
         (select jsonb_agg(jsonb_build_object('id', a.account, 'label', a.account, 'state', case when a.expired_at is null then 'ok' else 'expired' end) order by a.account)
            from core.connection_accounts a
           where a.workspace_id = c.workspace_id and a.connection = coalesce(c.transport #>> '{auth,credential}', c.name)) as accounts
    from core.connections c;
grant select on core.connection_account_list to aidenhq_app;

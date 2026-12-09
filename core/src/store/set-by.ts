/**
 * SQL for who made a subject's current value and when, from its newest revision: `the owner`, `a member`, `agent <key>`,
 * `an import`, or `default` when no revision ever changed it. Agents read it beside the value, so they see an owner's
 * decision as the owner's. `ws` and `key` are SQL expressions (a column or a `$n`).
 */
export const setBySql = (ws: string, key: string): string =>
  `coalesce((select case when r.via = 'import' then 'an import' else case r.by->>'kind'
        when 'user' then case (select u.role from core.users u where u.workspace_id = r.workspace_id and u.id::text = r.by->>'user') when 'owner' then 'the owner' else 'a member' end
        when 'connector' then case when (r.by->>'attestedOwner')::boolean then 'the owner' else 'connector ' || (r.by->>'connection') end
        when 'agent' then 'agent ' || coalesce((select g.key from core.agents g where g.workspace_id = r.workspace_id and g.id::text = r.by->>'agent'), '?')
        else r.by->>'kind' end end
      || ' via ' || r.via || ' at ' || to_char(r.at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI"Z"')
    from core.revision_changes c join core.revisions r on r.workspace_id = c.workspace_id and r.id = c.revision_id
    where c.workspace_id = ${ws} and c.subject_key = ${key} order by c.rev desc limit 1), 'default')`;

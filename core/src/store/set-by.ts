/**
 * The actor label of a revision row `r` and when it was made: `the owner`, `a member`, `agent <key>`, `an import`, ...
 */
const setByLabel = (r: string): string =>
  `case when ${r}.via = 'import' then 'an import' else case ${r}.by->>'kind'
        when 'user' then case (select u.role from core.users u where u.workspace_id = ${r}.workspace_id and u.id::text = ${r}.by->>'user') when 'owner' then 'the owner' else 'a member' end
        when 'connector' then case when (${r}.by->>'attestedOwner')::boolean then 'the owner' else 'connector ' || (${r}.by->>'connection') end
        when 'agent' then 'agent ' || coalesce((select g.key from core.agents g where g.workspace_id = ${r}.workspace_id and g.id::text = ${r}.by->>'agent'), '?')
        else ${r}.by->>'kind' end end
      || ' via ' || ${r}.via || ' at ' || to_char(${r}.at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI"Z"')`;

/**
 * SQL for who made a subject's current value and when, from its newest revision: `the owner`, `a member`, `agent <key>`,
 * `an import`, or `default` when no revision ever changed it. Agents read it beside the value, so they see an owner's
 * decision as the owner's. `ws` and `key` are SQL expressions (a column or a `$n`).
 */
export const setBySql = (ws: string, key: string): string =>
  `coalesce((select ${setByLabel("r")}
    from core.revision_changes c join core.revisions r on r.workspace_id = c.workspace_id and r.id = c.revision_id
    where c.workspace_id = ${ws} and c.subject_key = ${key} order by c.rev desc limit 1), 'default')`;

/**
 * A module subject's revisions, newest first, each with the `before` of the revision that came next (`newer_before`): a
 * reset stores `after` null and leaves the value the next revision saw, or off when nothing came after (a module is
 * seeded off).
 */
export const onSwitchRevisions = (ws: string, key: string): string =>
  `select c.rev, c.revision_id, c.before, c.after, lag(c.before) over (order by c.rev desc) as newer_before
    from core.revision_changes c where c.workspace_id = ${ws} and c.subject_key = ${key}`;

/** Whether an `onSwitchRevisions` row `x` actually changed a module's `on` switch: source-only and no-op saves stay equal. */
export const onSwitchChanged = (x: string): string =>
  `coalesce((${x}.after->>'on')::boolean, (${x}.newer_before->>'on')::boolean, false) is distinct from coalesce((${x}.before->>'on')::boolean, false)`;

/**
 * SQL for who last changed a module's `on` switch: the newest revision where it actually changed, so a later
 * source-only save, a repeated value or a system repin does not take over who turned the module off; `default` when no
 * revision changed it.
 */
export const moduleOnSetBySql = (ws: string, key: string): string =>
  `coalesce((select ${setByLabel("r")}
    from (${onSwitchRevisions(ws, key)}) x join core.revisions r on r.workspace_id = ${ws} and r.id = x.revision_id
    where ${onSwitchChanged("x")} order by x.rev desc limit 1), 'default')`;

-- A fact ends with the task its words name (never its source: a durable lesson is often noted from some task's run). Facts noted before (the end column is only a few hours old) carry no end, so
-- those that name a task of this workspace now end with it: a closed one is over at once, an open one ends when it closes (a closed task
-- first, else the first named). A chat never closes, so it is never named. The pattern is src/memory's TASK_REF (`#12`, `T-12`, `WOR-12`,
-- not glued to a word, a path or an entity). Rows stay; a fact past its end is not memory (src/memory's live read) and is not forgotten.
with refs as (
  select m.workspace_id, m.id as mid, (r.x)[1]::bigint as n, r.ord
    from core.memory m,
         lateral regexp_matches(m.fact, '(?<![[:alnum:]_/&#-])(?:#|T-|WOR-)([0-9]{1,9})(?![0-9])', 'g') with ordinality as r(x, ord)
   where m.forgotten_at is null and m.ends_at is null and m.ends_task is null
), named as (
  select refs.workspace_id, refs.mid, t.id as task_id, t.status in ('done', 'cancelled') as closed, refs.ord
    from refs join core.tasks t on t.workspace_id = refs.workspace_id and t.number = refs.n and t.chat_agent is null
), pick as (
  select distinct on (workspace_id, mid) workspace_id, mid, task_id from named order by workspace_id, mid, closed desc, ord
)
update core.memory m set ends_task = p.task_id from pick p where m.workspace_id = p.workspace_id and m.id = p.mid;

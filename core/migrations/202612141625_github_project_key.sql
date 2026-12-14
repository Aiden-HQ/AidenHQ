-- A Projects (v2) board key is `org/number`; a GitHub org login ignores case, so the source now forms the key with a
-- lowercase owner. Older scopes wrote the configured casing and left a stale copy beside the current lowercase rows because
-- `project` and `project_item` are keyed by `project`. Reconcile every existing GitHub schema to one canonical key per board:
-- the canonical lowercase rows win (their state, baseline and seq stay as they are), stale mixed-case duplicates are removed,
-- a board that exists only in mixed case keeps its newest row under the canonical key, and project/project_item change rows
-- follow the canonical scope and entity id. The SQL is idempotent: a second run finds nothing to change.
DO $$
DECLARE
  s text;
  cp text := $e$CASE WHEN %1$s ~ '^[^/]+/[0-9]+(/|$)' THEN lower(split_part(%1$s, '/', 1)) || substr(%1$s, strpos(%1$s, '/')) ELSE %1$s END$e$;
BEGIN
  FOR s IN SELECT schema FROM core.source_schemas WHERE source = 'github' LOOP
    IF to_regclass(format('%I.project', s)) IS NULL OR to_regclass(format('%I.project_item', s)) IS NULL OR to_regclass(format('%I.change', s)) IS NULL THEN CONTINUE; END IF;
    -- project_item first. A mixed-case row for a board the canonical org scope has read whole (its `boards` state records the
    -- completed read, so even an empty canonical board is proven) is a stale duplicate and is removed. Otherwise only duplicate
    -- item ids are removed and the surviving rows are renamed, preserving state until a complete canonical read replaces it.
    EXECUTE format($q$
      DELETE FROM %1$I.project_item p
      WHERE p.project <> %2$s
        AND EXISTS (
          SELECT 1 FROM core.source_scopes sc
          WHERE sc.workspace_id = p.workspace_id
            AND sc.source = 'github'
            AND sc.scope = 'org:' || lower(split_part(p.project, '/', 1))
            AND jsonb_exists(sc.module_state -> 'boards', %2$s)
        )
    $q$, s, format(cp, 'p.project'));
    EXECUTE format($q$
      DELETE FROM %1$I.project_item p
      USING %1$I.project_item c
      WHERE p.workspace_id = c.workspace_id
        AND p.item_id = c.item_id
        AND p.project <> c.project
        AND p.project <> %2$s
        AND %2$s = %3$s
        AND (
          c.project = %3$s
          OR coalesce(c.source_updated_at, '-infinity'::timestamptz) > coalesce(p.source_updated_at, '-infinity'::timestamptz)
          OR (coalesce(c.source_updated_at, '-infinity'::timestamptz) = coalesce(p.source_updated_at, '-infinity'::timestamptz)
              AND (coalesce(c.ingested_at, '-infinity'::timestamptz) > coalesce(p.ingested_at, '-infinity'::timestamptz)
                   OR (coalesce(c.ingested_at, '-infinity'::timestamptz) = coalesce(p.ingested_at, '-infinity'::timestamptz) AND c.seq > p.seq)))
        )
    $q$, s, format(cp, 'p.project'), format(cp, 'c.project'));
    EXECUTE format('UPDATE %1$I.project_item p SET project = %2$s WHERE p.project <> %2$s', s, format(cp, 'p.project'));

    -- project: canonical rows win; without one, keep the newest row per board and rename it in place.
    EXECUTE format($q$
      DELETE FROM %1$I.project p
      USING %1$I.project c
      WHERE p.workspace_id = c.workspace_id
        AND p.project <> c.project
        AND p.project <> %2$s
        AND c.project = %2$s
    $q$, s, format(cp, 'p.project'));
    EXECUTE format($q$
      DELETE FROM %1$I.project p
      USING %1$I.project c
      WHERE p.workspace_id = c.workspace_id
        AND p.project <> c.project
        AND p.project <> %2$s
        AND %2$s = %3$s
        AND (
          coalesce(c.source_updated_at, '-infinity'::timestamptz) > coalesce(p.source_updated_at, '-infinity'::timestamptz)
          OR (coalesce(c.source_updated_at, '-infinity'::timestamptz) = coalesce(p.source_updated_at, '-infinity'::timestamptz)
              AND (coalesce(c.ingested_at, '-infinity'::timestamptz) > coalesce(p.ingested_at, '-infinity'::timestamptz)
                   OR (coalesce(c.ingested_at, '-infinity'::timestamptz) = coalesce(p.ingested_at, '-infinity'::timestamptz) AND c.seq > p.seq)))
        )
    $q$, s, format(cp, 'p.project'), format(cp, 'c.project'));
    EXECUTE format($q$
      UPDATE %1$I.project p
      SET project = %2$s, org = lower(p.org)
      WHERE p.project <> %2$s
    $q$, s, format(cp, 'p.project'));

    -- A board renamed from mixed case has no entry in the canonical scope's completed-read state: seed it with the surviving
    -- item ids at an old read time, so the next complete read still emits removed rows for items gone since the legacy read.
    EXECUTE format($q$
      WITH items AS (
        SELECT p.workspace_id, lower(split_part(p.project, '/', 1)) AS org, p.project,
               jsonb_agg(DISTINCT p.item_id ORDER BY p.item_id) AS ids
        FROM %1$I.project_item p
        WHERE p.project ~ '^[^/]+/[0-9]+$'
        GROUP BY p.workspace_id, lower(split_part(p.project, '/', 1)), p.project
      ),
      additions AS (
        SELECT sc.workspace_id, sc.account, sc.scope,
               jsonb_object_agg(i.project, jsonb_build_object('at', '1970-01-01T00:00:00.000Z', 'ids', i.ids)) AS entries
        FROM core.source_scopes sc
        JOIN items i ON i.workspace_id = sc.workspace_id AND i.org = lower(substr(sc.scope, 5))
        WHERE sc.source = 'github'
          AND left(sc.scope, 4) = 'org:'
          AND NOT jsonb_exists(coalesce(sc.module_state -> 'boards', '{}'::jsonb), i.project)
        GROUP BY sc.workspace_id, sc.account, sc.scope
      )
      UPDATE core.source_scopes sc
      SET module_state = jsonb_set(
        coalesce(sc.module_state, '{}'::jsonb),
        '{boards}',
        coalesce(sc.module_state -> 'boards', '{}'::jsonb)
          || additions.entries
      )
      FROM additions
      WHERE sc.workspace_id = additions.workspace_id
        AND sc.source = 'github'
        AND sc.account = additions.account
        AND sc.scope = additions.scope
    $q$, s);

    -- The change log follows the board's canonical identity; issue changes (scope = repo) are untouched.
    EXECUTE format($q$
      UPDATE %1$I.change c
      SET scope = %2$s, entity_id = %3$s
      WHERE c.entity IN ('project', 'project_item')
        AND (c.scope IS DISTINCT FROM %2$s OR c.entity_id IS DISTINCT FROM %3$s)
    $q$, s, format(cp, 'c.scope'), format(cp, 'c.entity_id'));
  END LOOP;
END $$;

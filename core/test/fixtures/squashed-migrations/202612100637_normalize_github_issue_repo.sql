-- The github source now names a repo in lowercase (modules/github/src/rows.ts), and src_github.issue's key is
-- (workspace_id, repo, number): left as it is, a row stored under the older spelling would stand beside the lowercase row
-- as a second copy of one issue, so a closed issue could stay visible as open. Move every existing key to its lowercase
-- spelling before the new code writes; where a spelling already made a twin, keep the newest row (ingested_at, then seq) and
-- drop the other. A schema that does not exist yet (a fresh install) is left alone, and the velocity tables' history merges
-- in lane F, so only `issue` is touched here.
DO $$
DECLARE s text;
BEGIN
  FOR s IN SELECT schema FROM core.source_schemas WHERE source = 'github' LOOP
    IF to_regclass(format('%I.issue', s)) IS NULL THEN CONTINUE; END IF;
    EXECUTE format($q$
      DELETE FROM %1$I.issue o USING %1$I.issue n
       WHERE o.workspace_id = n.workspace_id AND o.number = n.number AND lower(o.repo) = lower(n.repo)
         AND n.ingested_at > o.ingested_at
    $q$, s);
    EXECUTE format($q$
      DELETE FROM %1$I.issue o USING %1$I.issue n
       WHERE o.workspace_id = n.workspace_id AND o.number = n.number AND lower(o.repo) = lower(n.repo)
         AND n.ingested_at = o.ingested_at AND n.seq > o.seq
    $q$, s);
    EXECUTE format('UPDATE %I.issue SET repo = lower(repo) WHERE repo <> lower(repo)', s);
  END LOOP;
END $$;

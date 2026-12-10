-- Drive's documents are kept per account: two connected accounts can see one file, and each account's access to it comes and goes
-- on its own. `src_docs.doc`'s key gains the account (the kernel's account key, the same as the account on the events it
-- announces) and a `listed_at` stamp (when a listing last showed the row; the recovery walk checks what a complete listing
-- did not return). A key cannot be widened beside the old one, so this is the one rewrite that cannot expand first: the source
-- loader refuses a changed key, which is why it runs before the new declaration loads.
--
-- A schema that does not exist yet (a fresh install, or the source never loaded) is left alone. Existing rows go to the
-- workspace's first Drive account, in place; every other Drive account gets a baseline copy, a derived cache that its first
-- recovery walk verifies with Drive (a file it cannot read becomes a tombstone). The change history follows the first account.
DO $$
DECLARE
  s text;
  pk text;
BEGIN
  FOR s IN SELECT schema FROM core.source_schemas WHERE source = 'docs' LOOP
    IF to_regclass(format('%I.doc', s)) IS NULL THEN CONTINUE; END IF;
    -- Already keyed by account (this ran, or the table was created by the new declaration).
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = s AND table_name = 'doc' AND column_name = 'account') THEN CONTINUE; END IF;
    EXECUTE format('ALTER TABLE %I.doc ADD COLUMN account text, ADD COLUMN listed_at timestamptz', s);
    SELECT conname INTO pk FROM pg_constraint WHERE conrelid = format('%I.doc', s)::regclass AND contype = 'p';
    EXECUTE format('ALTER TABLE %I.doc DROP CONSTRAINT %I', s, pk);
    EXECUTE format($q$
      UPDATE %1$I.doc d SET account = coalesce((
        SELECT min(a.account) FROM core.source_scopes a WHERE a.workspace_id = d.workspace_id AND a.source = 'docs' AND a.scope = 'drive'), '')
    $q$, s);
    EXECUTE format($q$
      INSERT INTO %1$I.doc (workspace_id, source, account, doc_id, title, mime_type, url, container, owner_email, owner_name, last_modified_by,
                            created_at_src, source_updated_at, revision, trashed, summary, summary_rev, summary_model, summary_prompt,
                            summarized_at, summary_error, baseline, first_seen_at, ingested_at)
      SELECT d.workspace_id, d.source, a.account, d.doc_id, d.title, d.mime_type, d.url, d.container, d.owner_email, d.owner_name, d.last_modified_by,
             d.created_at_src, d.source_updated_at, d.revision, d.trashed, d.summary, d.summary_rev, d.summary_model, d.summary_prompt,
             d.summarized_at, d.summary_error, true, d.first_seen_at, d.ingested_at
        FROM %1$I.doc d
        JOIN core.source_scopes a ON a.workspace_id = d.workspace_id AND a.source = 'docs' AND a.scope = 'drive' AND a.account <> d.account
    $q$, s);
    -- With several Drive accounts the migrated rows are only a guess at whose access they record: every Drive account owes its
    -- window from activation (as Day 0 does), and its first recovery walk asks Drive about every row it did not list, so the
    -- first account's rows are verified too. One account's rows are its own and owe nothing.
    UPDATE core.source_scopes sc SET owed_from = least(coalesce(sc.owed_from, now()), coalesce(sc.live_since, now())), next_at = CASE WHEN sc.state = 'retired' THEN sc.next_at ELSE now() END
     WHERE sc.source = 'docs' AND sc.scope = 'drive'
       AND (SELECT count(*) FROM core.source_scopes m WHERE m.workspace_id = sc.workspace_id AND m.source = 'docs' AND m.scope = 'drive') > 1;
    EXECUTE format($q$
      UPDATE %1$I.change c SET entity_id = 'drive/' || m.account || '/' || substr(c.entity_id, 7)
        FROM (SELECT workspace_id, min(account) AS account FROM core.source_scopes WHERE source = 'docs' AND scope = 'drive' GROUP BY workspace_id) m
       WHERE c.workspace_id = m.workspace_id AND c.entity = 'doc' AND c.entity_id LIKE 'drive/%%'
    $q$, s);
    EXECUTE format('ALTER TABLE %I.doc ALTER COLUMN account SET NOT NULL', s);
    EXECUTE format('ALTER TABLE %I.doc ADD PRIMARY KEY (workspace_id, source, account, doc_id)', s);
  END LOOP;
END $$;

-- The announcement receipts of retained Drive events, as the global key `drive/<file>/<revision>` (C2): the key was
-- `<account>/drive:<mailbox>:<file>:<revision>/<revision>`. A re-read across the switch is a duplicate, not news. Only the Google
-- connection's keys are read, so another vendor's `drive:` ids are left alone.
INSERT INTO events.keys (workspace_id, source, source_id, at)
SELECT k.workspace_id, k.source,
       'drive/' || split_part(split_part(k.source_id, '/', 2), ':', 3) || '/' || split_part(k.source_id, '/', 3),
       k.at
  FROM events.keys k
 WHERE k.source = 'google_workspace' AND split_part(k.source_id, '/', 2) LIKE 'drive:%:%:%'
ON CONFLICT DO NOTHING;

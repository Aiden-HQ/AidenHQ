-- Task search stops carrying the embedding model in its hash. `doc_hash` is what an embedding is made from, whatever model made
-- it (sha256 of the first 8000 characters of the document), and `embedded_hash` the `doc_hash` the stored vector was made from:
-- a row is stale when they differ or the vector's `model` is not the install's. `embed_model` is the model a backoff was earned
-- under, so a switch is never held back by another model's failures; null (every backoff before this) holds whichever model
-- is current. The old `content_hash` and `embed_hash` stay for the release before this one, which still reads them (a later
-- release drops them); a row that was embedded keeps its vector, so nothing is embedded or billed again.
alter table core.task_search add column doc_hash text, add column embedded_hash text, add column embed_model text;
alter table core.task_search alter column content_hash drop not null;
update core.task_search set
  doc_hash = encode(sha256(convert_to(left(doc, 8000), 'UTF8')), 'hex'),
  embedded_hash = case when embed_hash = content_hash then encode(sha256(convert_to(left(doc, 8000), 'UTF8')), 'hex') end;
create index task_search_stale_doc on core.task_search (workspace_id) where embedded_hash is distinct from doc_hash;
create index task_search_model on core.task_search (workspace_id, model);

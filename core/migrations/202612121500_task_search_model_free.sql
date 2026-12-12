-- Task search's `content_hash` no longer carries the embedding model: a row is stale when its text moved (`embed_hash`) or its
-- vector is another model's (`model`). `embed_model` is the model a backoff was earned under, so a switch is never held back by
-- another model's failures. Every hash is recomputed here exactly as the code does (sha256 of the first 8000 characters of the
-- document), and a row that was embedded keeps its vector, so nothing is embedded or billed again.
alter table core.task_search add column embed_model text;
update core.task_search set
  content_hash = encode(sha256(convert_to(left(doc, 8000), 'UTF8')), 'hex'),
  embed_hash = case when embed_hash = content_hash then encode(sha256(convert_to(left(doc, 8000), 'UTF8')), 'hex') else embed_hash end;

-- Keyword search over what was said (`task_search` with `messages`, `src/search/messages.ts`, which repeats this expression).
create index comments_words on core.comments using gin (to_tsvector('simple', left(regexp_replace(body, '<!--.*?-->', '', 'g'), 100000)));

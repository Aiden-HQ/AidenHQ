# Task search (hybrid keyword + meaning)

Search over every task, instead of a substring filter in the board.

## Why

The owner searches by what a task was about ("review module" for the code-review work), by a file it touched, or for
something finished weeks ago, and a substring filter over open tasks and the last 48 hours of Done finds none of those.

## Shape

One `core.task_search` row per task, kept by an indexer in the kernel (`core/src/search/search.ts`, `startSearchIndexer`) that
follows the event log, and one query that fuses Postgres full text with cosine similarity over embeddings by reciprocal rank.

- **Row** (`core.task_search`; the indexer is the one writer). Key: the task id. The composed document `doc`, a `tsv` written with
  the row from its parts (`simple` config: the head line at weight A, the fields without their markers, and the keyword-only terms),
  the optional `summary` and `tags`, `doc_hash` (what the embedding is made from, whatever model makes it; a row is stale when `embedded_hash` differs or its `model` is not the install's), `embedded_hash`, `model` and `embedding`
  (pgvector, exact scan, no ANN index).
- **Document.** `buildDoc()`: identifier and title; labels, project, agent; the summary and tags when present; the description
  (4 KB), the outcome (the last attempt's final answer, 2 KB), the comments (4 KB, newest kept); then the links and changed paths
  that the task's delivered writes name (the SDK's `searchable`; at most 20 links and 60 paths). The embedding input is the
  document cut to 8,000 characters, so the links and paths are dropped before the task's own words. The status, each path's
  segments and the identifier's bare number are keyword-only terms (so `blocked` finds blocked tasks, and `jobs.ts` and `kernel`
  match a path), never embedded: a status change never asks for a new vector.
- **Embedding model:** `openai/text-embedding-3-large` (3072 dimensions), cosine ≥ 0.30, through the kernel's model gateway like
  every other call, so spend lands in the ledger under the install's limits. Without an embedding provider every row stays
  keyword-only.

## Indexing

The indexer reads the event log from its own position (`core.task_search_cursor`). A task is rebuilt from its current state when
an event that changes its document names it (`task.*`, `comment.added`, `write.delivered`, an attempt's end), when a
`settings.changed` renames its agent, and once per process for any task with no row (imported history). After a gap in the log
every task is rebuilt. A rebuild that finds nothing changed writes nothing, and an unchanged, already embedded text keeps its
stored vector without a model call.

Embedding is its own worker beside the event reader, so a slow provider never holds up keyword indexing. It reserves the spend
under a key per task and text before the provider is called, and the vector lands with the settlement. A failed call leaves the
row keyword-only and retries after a backoff (a minute, doubling, to an hour); a spend refusal leaves it stale and the pass tries
again after a cooldown. A row embedded by another model is re-embedded once the model changes. A routine's feed task (Intake's,
for one), which every run rewrites, is never summarised or embedded: keywords find it.

## Query

`GET /api/search?q=&limit=&offset=` (the owner's session), `searchTasks`:

1. Embed `q` (timeout 2.5 s, billed under its own request id). A failure, timeout or spend refusal sets `semantic: false` and the
   query goes on keyword only. Without an embedding provider no call is made.
2. One SQL statement over every row: the typed terms ANDed, each term's words as a phrase (`task_wait` is `task` then `wait`, not
   both anywhere in the task; a term matches as typed or with its compounds' words spaced, so `code-review` also finds "code
   review") and the last term's as prefixes (so `T-12`, `dispat` and `src/jo` match as typed), OR
   `1 − (embedding <=> v) ≥ 0.30`.
3. **Each side brings at most its best 250** (`PER_SIDE`): the keyword matches by `ts_rank_cd`, the meaning matches by cosine,
   ties by task id. When a task's identifier is the query (`T-10`), it ranks first and meaning brings nothing: an identifier's
   meaning is noise.
4. Rank by reciprocal-rank fusion (k 60) of the keyword rank and the cosine rank, each over the returned rows (a keyword match
   below the cosine floor still gets its cosine rank: meaning orders the keyword matches).
5. Answer `{rows, semantic, more}`: a page of ranked matches (id, identifier, title, status), `more` while more remain.

## Board

- The Tasks text box sends the query (`core/web/src/search.ts`) 250 ms after the last keystroke. The last answer stays in force
  while the next is on its way, so the lists never flash empty; the field shows a small working mark meanwhile.
- A card matches the text when the search hit it. Chips AND with it. Lanes keep their order and counts. Matches the board
  doesn't hold (closed a while ago) come from the returned rows, and "Show more" reads the next page.
- An open search asks again 2 s after tasks change, so a task created or renamed meanwhile joins the hits.
- `semantic: false`: a quiet note in the filter row, "Meaning search unavailable; showing keyword matches." The search
  route failing: "Search unavailable right now; showing every task." Never an empty error.

## Message search (`task_search` with `messages: true`)

An agent finds something said earlier by its words, past what its context and `task_get`'s page show (`src/search/messages.ts`).

- Postgres full text over `core.comments` (comments and notices), on the `comments_words` index; a message is indexed up to
  its first 100,000 characters, HTML comments left out. The words are read as the task query reads them: all of them, in one message. No embeddings.
- Scope: the calling agent's own chats, and every task that is no chat, except one serving a conversation
  with someone other than the owner (a `service` or `represent` policy) that another agent holds. Another agent's chats are
  never searched.
- The newest matches first, 10 unless `limit` says (at most 25): a ready link to the chat or task that holds the message (what
  a reply to the owner cites), date, who wrote it, a short snippet, and the `task_get` `task` and `comment` that open it.

## Summaries (optional)

Setting `search_summaries` (`on` or `off`, default `off`). On, a row whose task's own words changed asks the default model
(through the gateway, the task text fenced as data) for a 2–3 sentence summary and 5–8 tags. Only tasks still open (or waiting
on the owner) and tasks closed in the last 30 days are summarised. A summary is used only while it was written for the task's
current text: a row rebuilt after its words changed drops an older one. A failed call backs off like a failed embed. Turning the
setting off drops stored summaries as the pass rebuilds the rows that hold them. They join the document, so both keyword and
meaning search use them. A summarised row is embedded again with its summary.

## New installs

Search works from the first task: the row appears within moments of a task changing. Summaries are off. Embedding spend counts against the
install's limit.

## Why one capped pool per side

The cosines of an embedding model sit in a narrow band that moves per query, so a fixed floor alone matched thousands of tasks
for a broad query, and a relative cut can't fire on a corpus under about ten tasks (a new install). The cap is size-independent,
one number, and keeps the fused ranking's top intact. A term is matched as a phrase, not as its words anywhere, and an
identifier query returns its own task first with no meaning hits.

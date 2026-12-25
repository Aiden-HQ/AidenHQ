// Task search (docs/design/task-search.md): the index of every task, kept from the event log, and the query over it. The
// kernel starts the indexer, so the agents' index exists without the Board; the Board's search route and the loop read it.
export { searchMessages } from "./messages.ts";
export { indexTask, search, searchTasks, startSearchIndexer, SUMMARY_TIMEOUT_MS, SUMMARY_TOKENS, type SearchPorts } from "./search.ts";

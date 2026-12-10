-- An imported write opens by the legacy record's id (the Board's `GET /api/writes/:id`): one index for that lookup.
create index writes_legacy on core.writes (workspace_id, (origin->>'legacy')) where origin->>'legacy' is not null;

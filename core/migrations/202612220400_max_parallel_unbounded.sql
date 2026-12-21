-- An agent's parallel jobs have no ceiling of 10: admission is bounded by computers_max and the spend limits.
alter table core.agents drop constraint agents_max_parallel_check, add constraint agents_max_parallel_check check (max_parallel >= 1);

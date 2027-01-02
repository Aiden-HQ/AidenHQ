-- Only the Flow page's removed search read this index; the `tsv` column goes in a later release.
drop index core.dispositions_tsv;

-- A start only writes the built-in tools there are: a removed one goes here, with its grants.
delete from core.grants where connection = 'core' and tool = 'task_merge';
delete from core.tools where connection = 'core' and tool = 'task_merge';

-- The module revision (digest) a worker connection's saved tool list belongs to; null until a worker list is read.
alter table core.connections add column if not exists tools_revision text;

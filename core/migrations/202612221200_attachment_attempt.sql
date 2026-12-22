-- The run that attached a file, so a chat shows it in that run's reply.
alter table core.attachments add column attempt_id text;

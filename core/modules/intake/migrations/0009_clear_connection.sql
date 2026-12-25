-- A clear names the connection whose source declared how to make it (`intake.sources` `clear`): rows owed before were Gmail's.
alter table label_clears add column connection text;
update label_clears set connection = 'google_workspace';
alter table label_clears alter column connection set not null;

-- Tables nothing reads or writes since the bot rebuild: channel bindings, channel notes and DM peers.
drop table bindings;
drop table channel_memory;
drop table dm_peers;

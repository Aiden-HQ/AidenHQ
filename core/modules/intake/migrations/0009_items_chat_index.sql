-- intake_items reads a direct or group chat's recent lines by the chat (`earlier`): this finds them without a scan.
create index items_chat on items (((ev->>'connection') || '|' || (ev->>'resource')), at);

-- A `nothing` on an item addressed to the owner (a DM or mention) is no evidence for a learned drop: set the earlier ones apart, as intake_decide now records them.
update decisions d set outcome = 'nothing:addressed'
  from items i
 where i.id = d.item and d.outcome = 'nothing'
   and (i.ev #>> '{data,catch_up}' = 'true' or coalesce(i.ev->'labels', '[]'::jsonb) ?| array['dm', 'mentions_me', 'replies_to_me']);

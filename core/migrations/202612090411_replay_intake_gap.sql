-- Intake's subscriber lost its checkpoint while its module was refused at load after the 2026-12-08 cutover: the subscription was
-- made again at the head, so the human messages logged since 19:00 UTC that day were never judged. Rewind it to there: the
-- consumer replays the log from that position, and Intake's own item keys settle each message once, so one already judged
-- is a no-op. Never moves a checkpoint forward; with no event since, or no Intake subscription, it changes nothing.
update core.subscriptions s
   set position = least(s.position, (select min(l.position) - 1 from events.log l where l.workspace_id = s.workspace_id and l.at >= '2026-12-08 19:00:00+00')),
       tries = 0
 where s.owner_kind = 'module' and s.module = 'intake' and s.handler = 'batch';

-- Intake's subscriber lost its checkpoint while its module was refused at load after the 2026-12-08 cutover: the subscription was
-- made again at the head, so the human messages logged from about 19:00 UTC that day were never judged. Rewind it to an hour before: the
-- consumer replays the log from that position, and Intake's own item keys settle each message once, so one already judged
-- is a no-op. Positions follow commit order, so the cut is the newest event logged before 18:00 (the legacy events imported at the
-- bottom of the log keep their own older times and sit below it; the hour's margin covers a timestamp that arrived late). Never moves a checkpoint forward; with no Intake subscription,
-- or no event logged before the cut, it changes nothing.
update core.subscriptions s
   set position = least(s.position, coalesce((select max(l.position) from events.log l where l.workspace_id = s.workspace_id and l.at < '2026-12-08 18:00:00+00'), s.position)),
       tries = 0
 where s.owner_kind = 'module' and s.module = 'intake' and s.handler = 'batch';

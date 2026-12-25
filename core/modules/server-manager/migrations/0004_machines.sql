-- One row per machine: its last readout (what the Servers page and the status tool show), the host key that check saw, when the
-- schedule first listed it (quiet start: a pass from before it was listed is never read as missed) and a pending reboot, which one
-- patch or a shut window leaves, offered once in the quiet window within 12 hours. It replaces `status`, `seen` and `reboots`; the
-- plan, the reboot answer and the check's time were written and never read.
create table machines (
  machine text primary key,
  row jsonb,
  fingerprint text,
  seen_at timestamptz,
  pending text,
  pending_fingerprint text,
  noted_at timestamptz,
  offered_at timestamptz
);
insert into machines (machine, row, fingerprint, seen_at, pending, pending_fingerprint, noted_at, offered_at)
  select m.machine, st.row, st.fingerprint, se.at, r.pending, r.fingerprint, r.noted_at, r.offered_at
  from (select machine from status union select machine from seen union select machine from reboots) m
  left join status st using (machine)
  left join seen se using (machine)
  left join reboots r using (machine);
drop table status;
drop table seen;
drop table reboots;
-- The due subscriber keeps no record: the kernel keys each returned effect by its event's position.
drop table deliveries;

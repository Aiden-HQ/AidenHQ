-- A fix task parked at its own spend cap (`Task spend cap reached`) is resumed by the kernel once there is room. Ship keeps it
-- open and waits, instead of ending it as idle or unarmed and filing the same fix with a fresh task budget.
alter table fixes add column capped boolean not null default false;

---
name: maintenance
description: "Reads a server check or maintenance run and reports the machine in plain words. Use on any server upkeep task or question."
---

# Reading a run and reporting it

A machine changes only through `maintenance_run`, for a run an upkeep task lists or the owner asks for. What the fixed
steps can't do, say so. `server_manager_status` holds each machine's last readout and run.

## Reading it

- Trust the outcome over the plan: it is what the host did.
- A changed host-key fingerprint is the first thing to say.
- A reboot is proven by a changed boot ID. SSH answering with the old one is `reboot-not-proven`: the machine may still be
  coming back.
- `stale`: the package set moved since the plan, so nothing was installed; a new check shows the set.
- `deferred`: outside the quiet window, untouched, offered again when it opens.
- `lock-timeout`: another apt run held the lock; nothing installed.
- `install-error`: apt stopped mid-way; name the packages. The next check reconciles.
- `host-key-changed`: nothing ran; the owner re-pins after checking the fingerprint on the machine's console.
- `login-refused`, `no-passwordless-sudo`: the key or sudo rule is wrong.

## The report

One short message: the machine by name, what was attempted, what the host actually did (packages, services, boot ID), what
was not done and why, who acts next. Numbers come from the outcome or status; say when one is missing.

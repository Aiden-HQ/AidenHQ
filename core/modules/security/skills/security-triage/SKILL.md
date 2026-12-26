---
name: security-triage
description: "Judging what the vulnerability scan found, and seeing a security fix through. Use on the Security scan triage routine, a Security fix task, and any report of a vulnerability."
tools: [ security.finding_next, security.finding_verdict, core.task_create, core.notify, core.remind_at ]
---

# Security triage

`finding_next` gives the next group with its evidence, `finding_verdict` takes your judgment and files the fix. A high finding
waits for you only once a release fixes it. Stop when nothing waits or your run is getting long; what is left comes back next run.

Three questions for each group:

- **Is it reachable here?** A build-only dependency, a function we never call or a service that takes no input is
  `not-affected`; one only our own apps and agents reach is still reachable. So is a scanner misreading an image's internal package version, when the release we run already has the fix.
  Unknown is not `not-affected`. When targets differ, judge them apart.
- **Is it worth fixing?** Then it is `confirmed`, with the exact change: the one bump, rebuild or upgrade that clears the most.
  Any newer tag in the image's registry counts, not only `latest`. When nothing released fixes it, the change is to wait, and for what.
- **Whose call is it?** Almost always ours. It is the owner's when it costs money, needs their credential, weakens protection or
  takes away something people use; then the change is the decision you need, with your recommendation.

One thing can't wait for a task: a critical one that is exploited in the wild and reachable here. Send the owner an `alert`.

## A "Security fix" task

- Hand the change to whoever makes it as a task of its own, and keep this one: your holding it is what keeps the fix private
  where it must be. The scan closes it.
- A repository that holds new versions back for a week lets a security fix through with its line in
  `.github/supply-chain-exceptions.yaml`, in the same pull request.
- Host packages install themselves, and the host reboots itself when idle. A fix still missing a day after its release means that
  broke: a product bug.
- A command someone must run on the host once goes to the Fleet Steward as a task, with the command and what shows it worked: only it can put
  one to the owner.
- Nothing released yet: `remind_at` within a week, and look again.
- A target that left the scan proves nothing by itself. Find out whether it is really gone, then close the task or keep going.

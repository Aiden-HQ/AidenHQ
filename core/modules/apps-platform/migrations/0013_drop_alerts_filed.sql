-- Contract phase of 0011: `alerts_filed` is no longer read or written (app escalations are the kernel's incidents).
drop table alerts_filed;

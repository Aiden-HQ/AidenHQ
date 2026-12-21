-- The work item whose run armed a fact wait: a Stop of that item detaches its waits (null for rows armed before this column).
alter table core.fact_waits add column item text;

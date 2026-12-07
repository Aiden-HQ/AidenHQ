-- deepsec's setup PR, one per repository (legacy `setups`): when it was last asked for and how that came out ('asking', the code
-- host's refusal, or 'delivered'). A refusal or a lost answer waits a day; an open setup PR on the repo blocks a second one.
create table setups (
  repo text primary key,
  asked_at timestamptz not null default now(),
  answer text not null
);

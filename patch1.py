p='src/work/tasks.ts'
s=open(p).read()
def rep(a,b):
    global s
    assert a in s, a[:60]
    s=s.replace(a,b,1)
rep("""const task = await createTask(w, { title: `Chat with ${z.string().parse(rows[0].name)}`, assignee: { agent }, by, authority: await authorityFor(w, by), hold: true });""","""const task = await createTask(w, { title: `Chat with ${z.string().parse(rows[0].name)}`, assignee: { agent }, by, authority: await authorityFor(w, by), hold: true, chat: agent });""")
rep("""    // Its first input is owed but runs with the next input that spawns (a routine's standing task waits for events).
    hold?: boolean;
  },""","""    // Its first input is owed but runs with the next input that spawns (a routine's standing task waits for events).
    hold?: boolean;
    // A chat with this agent (an owner chat: never a task), and the task a side chat is about (work/chats.ts).
    chat?: AgentId;
    asideOf?: TaskId;
  },""")
rep("""created_authority, status, waiting_on, tools)
     values ($1, (select coalesce(max(number), 0) + 1 from core.tasks where workspace_id = $1), $2, $3,
             (select id from core.projects where workspace_id = $1 and name = $4), $5, $6, $7, $8, $9, $10, $11, $12)
     returning id, number`,""","""created_authority, status, waiting_on, tools, chat_agent, aside_of)
     values ($1, (select coalesce(max(number), 0) + 1 from core.tasks where workspace_id = $1), $2, $3,
             (select id from core.projects where workspace_id = $1 and name = $4), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     returning id, number`,""")
rep("""      b.waiting ? JSON.stringify(b.waiting) : null,
      tools,
    ],
  );
  const id = TaskId.parse(rows[0]?.id);
  for (const m of new Set(b.markers""","""      b.waiting ? JSON.stringify(b.waiting) : null,
      tools,
      b.chat ?? null,
      b.asideOf ?? null,
    ],
  );
  const id = TaskId.parse(rows[0]?.id);
  for (const m of new Set(b.markers""")
rep("""  const id = z.string().parse(rows[0]?.id);
  await emit(w, "comment.added", { actor: b.by, task, body: { comment: id }, sourceId: `comment:${id}` });""","""  const id = z.string().parse(rows[0]?.id);
  // Anything said on a settled chat brings it back to the active list.
  await w.tx.query("update core.tasks set settled_at = null where workspace_id = $1 and id = $2 and settled_at is not null", [w.ws, task]);
  await emit(w, "comment.added", { actor: b.by, task, body: { comment: id }, sourceId: `comment:${id}` });""")
open(p,'w').write(s)

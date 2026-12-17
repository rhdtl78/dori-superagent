# Hub task API (read-only)

The hub (`dori-app/hub`, `dori-hub.service`) serves the lane registry to the app. It reads `<stateDir>/lanes/<key>.json` and `<stateDir>/lanes/<key>/reports.jsonl`; it never writes them. Same device-key auth as the other app endpoints.

`GET /tasks` -> `{ "tasks": [Task] }`, newest `updatedAt` first. `GET /tasks/<key>` -> `Task` plus `steps`; an unknown key is 404.

```
Task = {
  key: string,                 // lane key
  title: string,
  state: "running" | "question" | "blocked" | "halted" | "done" | "waiting",
  myTurn: boolean,             // the owner has an open ask, or the last report is a question or blocker
  summary: string,             // last report text, at most 300 characters (never the brief)
  model: string | null,
  device: string | null,       // registry `device` (the hc machine); null on records older than it
  thread: string,              // registry `thread` as launched ("slack:C../ts", "app:<id>", "none")
  appThread: number | null,    // <id> when thread is "app:<id>"
  project: string | null,      // repository name of the lane's cwd
  openedAt: string, updatedAt: string, closedAt: string | null,
  reports: number,             // count of milestone reports
  step: { index: number, total: number } | null   // the last report that carried --step
}
steps = [{ at, kind: "milestone"|"question"|"blocker"|"halted"|"done", text, step: {index,total} | null }]
```

`state`: a closed lane, a `closedAt` record, a `closed`/`verified-done` registry status or a last report of kind `done` is `done`. Otherwise the last report decides: `halted` is `halted`, `blocker` is `blocked`, `question` is `question`; a later activity record never changes those. With no such report (none yet, or the last is a `milestone`), the lane is `waiting` when the newest journal event is a `stalled` activity record (any later report clears it) or its registry status is `paused`, else `running`. Events whose `key` is another lane's are ignored. There is no `scheduled` state: the registry holds no schedule.

Report text is free text, so the hub masks well-known token shapes (Slack, GitHub, `sk-`, AWS key ids, JWTs) and values after `token=`/`secret=`/`password=`/`api_key=` (bare, single- or double-quoted) and `Bearer` in `summary` and `steps[].text` before serving them. This is a safety net: lanes must still not report secrets.

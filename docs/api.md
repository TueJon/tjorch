# The bodies of the API

Every route that writes, below `/api/v1`, with what it takes. Made from the schemas in
[packages/client/src/requests.ts](../packages/client/src/requests.ts), which the server checks every request with; after
a change there: `pnpm vitest run packages/client/test/doc.test.ts -u`. A `?` marks what may be left out. Whatever else
is in a body is refused with 400 and the name of the field.

What the fields mean, and what every route returns, stands in
[packages/client/src/requests.ts](../packages/client/src/requests.ts) and
[packages/client/src/api.ts](../packages/client/src/api.ts). Every write needs an `Idempotency-Key` header.

What stands below `/turn` is for the agent of a running turn. The runner answers it, at the address the agent finds in
`TJORCH_RUNNER`; the server does not.

### POST /accounts/release

```
{
  account: name
  runner?: name
}
```

### POST /login

```
{
  person: text
  password: text
}
```

### POST /login/invitation

```
{
  token: name
  password?: text
  name?: name
}
```

### POST /login/password

```
{
  old?: text
  new: text
}
```

### POST /login/device

```
{
  name: name
  token: name
}
```

### POST /login/device/confirm

```
{
  code: name
}
```

### POST /logins/end

```
{
  login: name
}
```

### POST /logout

```
{
  everywhere?: true or false
}
```

### POST /people/invite

```
{
  id: name
  name?: name
  operator?: true or false
}
```

### POST /people/name

```
{
  name: text
}
```

### POST /people/remove

```
{
  id: name
}
```

### POST /runners/invite

```
{
  name?: name
  replaces?: name
}
```

### POST /runners/revoke

```
{
  runner: name
}
```

### POST /runners/lost

```
{
  runner: name
}
```

### POST /runners/default

```
{
  runner: name
}
```

### POST /runner/pair

```
{
  code: text
  machine?: { id: name; key: name; name: name or null; host: name; rev: whole number; boots: [[name, whole number], …] }
}
```

### POST /push/settings

```
{
  waiting?: true or false
  finished?: true or false
  content?: true or false
}
```

### POST /push/subscribe

```
{
  endpoint: text
  label?: name
  replaces?: text
  keys: { p256dh: text; auth: text }
}
```

### POST /push/remove

```
{
  device: whole number
}
```

### POST /push/test

```
{
  device: whole number
}
```

### POST /plugins/add

```
{
  source: text
}
```

### POST /plugins/remove

```
{
  id: name
  data?: true or false
}
```

### POST /plugins/check

```
{
  id?: name
}
```

### POST /plugins/inspect

```
{
  source: text
}
```

### POST /pause

```
{
  reason: text
}
```

### POST /unpause

```
{
  of?: name
}
```

### POST /stop

```
{
  minutes: number
}
```

### POST /spaces

```
{
  id?: name
  title: name
  runner?: name
  members?: [name, …]
  dock: name
  docks?: [{ id: name; attach?: "always" or "on_request" }, …]
  agent?: name or null
  model?: name or null
  language?: name or null
  worktree?: true or false
}
```

### POST /spaces/:name/update

```
{
  title?: name
  runner?: name
  members?: [name, …]
  dock?: name
  docks?: [{ id: name; attach?: "always" or "on_request" }, …]
  agent?: name or null
  model?: name or null
  language?: name or null
  worktree?: true or false
  revision: whole number
}
```

### POST /instructions/:name

```
{
  space?: name
  text: text
  revision: whole number
}
```

### POST /instructions/:name/restore

```
{
  space?: name
  version: whole number
  revision: whole number
}
```

### POST /tasks

```
{
  goal: text
  agent?: name
  space?: name
  docks?: [name, …]
  writes?: [{ directory: text; worktree?: true or false; base?: name or null }, …]
  runner?: name
  title?: text
  parentId?: whole number
  urgent?: true or false
  budget?: { turns?: whole number or null; tokens?: whole number or null }
  model?: name or null
  project?: name or null
  person?: name
  attachments?: [whole number, …]
}
```

### POST /tasks/:id/resume

```
{}
```

### POST /tasks/:id/stop

```
{}
```

### POST /tasks/:id/restart

```
{}
```

### POST /tasks/:id/close

```
{
  reason?: text or null
  children?: "close" or "keep"
}
```

### POST /tasks/:id/move

```
{
  space: name
  docks?: [name, …]
}
```

### POST /tasks/:id/reopen

```
{
  instructions: text
}
```

### POST /tasks/:id/urgent

```
{
  urgent: true or false
}
```

### POST /tasks/:id/assign

```
{
  agent?: name
  model?: name or null
}
```

### POST /tasks/:id/messages

```
{
  text: text
  holdSeconds?: number
  attachments?: [whole number, …]
  wake?: true or false
}
```

### DELETE /messages/:id

```
{}
```

### POST /attachments

```
the file itself, at most 25 MB; its name is in the address, `?name=plan.pdf`, and its type in `Content-Type`
```

### POST /tasks/:id/attachments

```
the file itself, at most 25 MB; its name is in the address, `?name=plan.pdf`, and its type in `Content-Type`
```

### POST /tasks/:id/references

```
{
  kind: name
  id: name
  url?: text or null
  title?: text or null
  state?: name or null
  details?: { checks?: "ok" or "failed" or "running"; review?: "waiting" or "approved" or "changes_requested"; draft?: true or false } or null
}
```

### DELETE /tasks/:id/references

```
{
  kind: name
  id: name
}
```

### POST /references

```
{
  kind: name
  id: name
  url?: text or null
  title?: text or null
  state?: name or null
  details?: { checks?: "ok" or "failed" or "running"; review?: "waiting" or "approved" or "changes_requested"; draft?: true or false } or null
}
```

### POST /decisions/answers

```
{
  answers: [{ decision: whole number; revision: whole number; option?: name; text?: text; reject?: true or false; children?: "close" or "keep" }, …]
  holdSeconds?: number
}
```

### POST /decisions/answers/take-back

```
{
  answers: [{ decision: whole number; revision: whole number }, …]
}
```

### POST /decisions/snooze

```
{
  until?: name
  forTask?: whole number
  check?: { name: name; args?: object }
  reason?: text
  decisions: [whole number, …]
}
```

### POST /decisions/unsnooze

```
{
  decisions: [whole number, …]
}
```

### POST /decisions/:id/revise

```
{
  title?: text
  background?: text
  details?: text or null
  options?: [{ id?: name; label: text; effect: text; recommended?: true or false }, …]
  evidence?: { reasoning?: text or null; checks?: [{ name: text; state: "ok" or "failed" or "running" or "unknown"; note?: text or null }, …]; comparison?: { title: text; columns: [text or number, …]; rows: [[text or number, …], …] } or null; files?: [{ path: text; added?: number; removed?: number; diff?: text or null }, …]; attachments?: [whole number, …] } or null
  premise?: { name: name; args?: object } or null
  until?: name
  person?: name
}
```

### POST /sessions/:id/takeover

```
{
  when?: "now" or "after_turn"
  from?: name
}
```

### POST /sessions/:id/takeover/cancel

```
{}
```

### POST /sessions/:id/handback

```
{
  note: text
}
```

### POST /automations

```
{
  trigger?: "manual" or "schedule" or "event"
  schedule?: name or null
  event?: name or null
  goal: text
  agent?: name
  space?: name
  docks?: [name, …]
  writes?: [{ directory: text; worktree?: true or false; base?: name or null }, …]
  runner?: name
  timezone?: name or null
  title?: text
  probe?: [text, …] or null
  purpose?: text or null
  scope?: text or null
  remindAfterHours?: number
  catchUpMinutes?: number
  project?: name or null
  person?: name
}
```

### POST /automations/:id/update

```
{
  trigger?: "manual" or "schedule" or "event"
  schedule?: name or null
  event?: name or null
  goal?: text
  agent?: name
  space?: name
  docks?: [name, …]
  writes?: [{ directory: text; worktree?: true or false; base?: name or null }, …]
  runner?: name
  timezone?: name or null
  title?: text
  probe?: [text, …] or null
  purpose?: text or null
  scope?: text or null
  remindAfterHours?: number
  catchUpMinutes?: number
  project?: name or null
  person?: name
  revision: whole number
}
```

### POST /automations/:id/duplicate

```
{}
```

### POST /automations/:id/secret

```
{}
```

### POST /automations/:id/remove

```
{}
```

### POST /automations/:id/enable

```
{}
```

### POST /automations/:id/disable

```
{}
```

### POST /automations/:id/run

```
{}
```

### POST /turn/end

```
{
  ending: { kind: "fresh"; notes?: text } or { kind: "ask"; decision: { title: text; background: text; details?: text or null; options?: [{ id?: name; label: text; effect: text; recommended?: true or false }, …]; evidence?: { reasoning?: text or null; checks?: [{ name: text; state: "ok" or "failed" or "running" or "unknown"; note?: text or null }, …]; comparison?: { title: text; columns: [text or number, …]; rows: [[text or number, …], …] } or null; files?: [{ path: text; added?: number; removed?: number; diff?: text or null }, …]; attachments?: [whole number, …] } or null; premise?: { name: name; args?: object } or null; until?: name }; notes?: text } or { kind: "wait"; reason: text; until?: name; forTask?: whole number; forChildren?: true or false; check?: { name: name; args?: object }; notes?: text } or { kind: "stuck"; reason: text; notes?: text } or { kind: "done"; result: text; childrenGoOn?: text; notes?: text }
}
```

### POST /turn/checkpoint

```
{
  notes: text
}
```

### POST /turn/tell

```
{
  task: whole number
  text: text
}
```

### POST /turn/tasks

```
{
  task: { goal: text; title?: text; agent?: name; model?: name or null; space?: name; docks?: [name, …]; writes?: [{ directory: text; worktree?: true or false; base?: name or null }, …]; urgent?: true or false }
}
```

### POST /turn/references

```
{
  reference: { kind: name; id: name; url?: text or null; title?: text or null; state?: name or null; details?: { checks?: "ok" or "failed" or "running"; review?: "waiting" or "approved" or "changes_requested"; draft?: true or false } or null }
}
```

### POST /turn/attachments

```
the file itself, at most 25 MB; its name is in the address, `?name=plan.pdf`, and its type in `Content-Type`
```

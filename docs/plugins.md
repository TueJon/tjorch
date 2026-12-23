# Plugins

A plugin teaches TJorch what only your surroundings know: when a build is through, whom to tell about a question, what
should start work. It is a folder with a manifest and one module that runs inside the server. TJorch itself knows no
chat app, no code host and no company; all of that is a plugin.

This guide goes from an empty folder to a running plugin, then through every part of the contract, then to a private
plugin for one company. Its code is that of [examples/first-plugin](../examples/first-plugin) and
[examples/company-plugin](../examples/company-plugin), which the tests of TJorch run.

Ask first whether you need one. A program of your own can do a lot from outside with the
[API](../README.md#api), an automation can start work for a webhook, and a probe is any program that prints lines. A plugin
is for what has to happen inside: a condition tasks wait for, every event without a gap, the login, the choice of accounts.

## Your first plugin

A folder with two files. `tjorch-plugin.json` is the manifest:

```json
{
  "id": "website",
  "version": "1.0.0",
  "title": "Waits for a text on a web page",
  "apiVersion": 2,
  "main": "index.ts",
  "provides": ["checks"]
}
```

`index.ts` is the module:

```ts
import type { TjorchPlugin } from "@tjorch/plugin-api";

export default {
  name: "website",
  apiVersion: 2,
  register(api) {
    // tjorch turn wait "the release" --check website:shows --arg url=https://example.com --arg text="Version 2" --until +1h
    api.checks.register("shows", {
      spaces: "*",
      validate({ url, text }) {
        if (!URL.canParse(String(url)) || !text) throw new Error("it needs url, the address of a page, and text, what has to be on it");
      },
      async poll({ url, text }) {
        const page = await fetch(String(url), { signal: AbortSignal.timeout(10_000) });
        const found = (await page.text()).includes(String(text));
        return { done: page.ok && found, evidence: { status: page.status, found } };
      },
    });
  },
} satisfies TjorchPlugin;
```

Node.js runs TypeScript as it is, so there is nothing to build. It leaves the types out without checking them, and cannot
do that with `enum`, `namespace` and parameter properties. A plugin in JavaScript, `index.mjs`, works the same way.

Look at it, add it, and see it run:

```sh
tjorch plugin check ./website   # reads the manifest and says what is missing; runs nothing
tjorch plugin add ./website
tjorch plugin list
tjorch status                   # its check is there: website:shows
```

Agents can now wait for a text on a page. Tell them when to in the instructions of your space
(`tjorch instructions edit space`); they do not look for checks by themselves.

## The manifest

| Field | Meaning |
|---|---|
| `id` | Small letters, digits and hyphens, at most 40. It is also the `name` in the module, the table `[plugin.<id>]` in `config.toml`, and the first part of its checks and events. |
| `version` | A new one with every change, so that `tjorch plugin list` tells you which one runs. |
| `title` | One line for people. |
| `apiVersion` | The version of the contract, now 2. |
| `main` | The module, inside the folder. |
| `provides` | The parts it uses: `events`, `checks`, `automations`, `accounts`, `agents`, `login`, `http`. It gets no others. |
| `needs` | `programs` that have to be on the server's PATH, and `settings` that have to be in its table. Without them it does not start, and says what is missing. |

A field TJorch does not know is refused.

## What a plugin can do

`register(api)` is called once, when the plugin starts. Everything a plugin adds, it adds there. The code below is from the
plugin of Larkfield Bikes, an invented company; `ask` is its own small helper that fetches JSON from the company's
service. `@tjorch/plugin-api` describes every type.

### Who may know it

What a plugin brings in from outside, it brings for everybody in a space, and only the plugin knows who may see it there.
So three calls take `spaces`, a list of ids or `"*"` for all: a check, an event for automations, and what has become of a
thing outside. There is no default; without `spaces` the call is refused.

Let the operator say it in the settings, and begin with nobody. Whoever may use a check learns what the plugin can see with its own
token, however little they could see themselves.

### Checks: what a task can wait for

```ts
api.checks.register("release", {
  spaces,
  intervalSeconds: 60,
  validate({ version }) {
    if (!/^\d+\.\d+$/.test(String(version))) throw new Error("it needs version, two numbers such as 2.4");
  },
  async poll({ version }) {
    const release = await ask<Release>(`/releases/${version}`);
    return { done: release.live || release.error !== null, evidence: release };
  },
});
```

TJorch asks once per interval (30 seconds unless you say otherwise), however many tasks wait with the same arguments. `done: true` wakes
them. The `evidence` goes into the brief of the agent, so put into it what the agent needs to go on, and keep it small.
A `poll` that throws means "not yet". Think of the end that is not the good one: a release that failed is over as
well, and the agent should hear of it now and not at its deadline.

- **`spaces`** says whose tasks may ask, as a list or as a function of the arguments. A poll is
  shared by all spaces that ask the same, and its answer reaches only those that may have it. TJorch looks again with
  every answer, so a right that was taken away is gone at once.
- **`validate`** throws if the arguments can never be right. The agent is refused at once and reads the message,
  instead of waiting for something that cannot come. What may still become right, such as a release nobody has
  announced yet, is for `poll`.

Neither waits for anything: they are asked while the agent ends its turn.

If you learn of a change by yourself, say so, and TJorch asks at once instead of at the next interval:

```ts
for (const version of news.released) api.checks.signal("release", { version });
```

### Events: what has happened

```ts
api.onEvent(async (event) => {
  if (event.kind !== "decision.asked") return;
  const { title, person } = event.payload.decision as Decision;
  if (muted.has(person)) return;
  const link = api.publicUrl && `${api.publicUrl}/#/task/${event.taskId}`;
  const res = await fetch(chat, { method: "POST", body: JSON.stringify({ to: person, text: title, link, key: event.id }) });
  if (!res.ok) throw new Error(`the chat answered ${res.status}`);
});
```

A plugin hears every event of every space, one after the other in the order they happened, from the moment it was added.
TJorch remembers how far it has come, also while the server is down. An event counts as handled when the
handler returns. If it throws or takes longer than a minute, the same event comes again after 15 seconds; after five
tries it is set aside, and `plugin.failed` says so. That the database could not be written to for a moment is not one
of these tries. So throw when something did not work, and expect an event twice: the
`event.id` stays the same.

`api.publicUrl` is the first of `publicUrls` in `config.toml`, the address people reach the server at, or null if there is
none. The page of a task is `/#/task/<id>` below it.

`tjorch events --follow` shows what there is. The ones used most:

| Kind | When | `payload` |
|---|---|---|
| `decision.asked` | an agent has a question | `decision` |
| `decision.answered` | an answer has taken effect | `decisionId`, `answer` |
| `task.waiting` | a task waits; with the kinds `person`, `decision` and `takeover` for a person | `kind`, `reason` |
| `task.done`, `task.closed` | it is over; the result is in `api.tasks.get(event.taskId)` | for `closed` `cause`, `reason` |
| `wait.overdue` | somebody has not answered for a week | `person`, `since` |
| `automation.error` | an automation fails | `title`, `text` |
| `turn.ended` | a turn is over; how, says `exit`: `ok`, `failed`, `stopped`, … | `exit`, `diagnostic`, `failure`, `usage` |
| `account.held`, `account.released` | no turn starts on an account, or they do again. With `trouble` it needs a person: its login or bill was refused, or its provider is down. Without, its quota is used up | `account`; for `held` `until`, `trouble` |
| `record.mended` | something stored could not be read and was emptied | `table`, `id`, `column`, `was` |
| `plugin.off` | a plugin was switched off | `plugin`, `reason` |
| `server.storage_high`, `server.memory_high` | storage, disk or memory of the server gets tight; `server.storage_ok` and `server.memory_ok` when that is over | `of`, `text`; `bytes` and `limit`, or `usedMb` and `limitMb` |
| `server.memory_exceeded` | the server was ended for lack of memory and runs again | `text`, `at`, `limitMb` |
| `server.disk_low`, `server.backup_failed` | see [operation.md](operation.md#what-tells-you-before-something-is-full) | |

### Tasks: the same commands people have

```ts
api.onEvent((event) => {
  if (event.kind !== "task.done") return;
  const { id, title, project, person, space } = api.tasks.get(event.taskId!);
  if (project !== "website") return;
  api.once(`translate-${event.id}`, () => {
    const task = api.tasks.create({ goal: `Task ${id}, "${title}", has changed the website. Bring the German pages up to date.`, person, space, writes: [] });
    api.tasks.link(task.id, { kind: "larkfield_change", id: String(id), title });
  });
});
```

What `api.tasks` does is recorded as done by the plugin, a service. A service cannot answer questions.
While another program writes to the database, a command throws an error with the code `busy` and has changed nothing. In a
handler let that pass, and the event comes again; elsewhere try again later.

| Command | |
|---|---|
| `create`, `get`, `list`, `wait`, `decision` | make a task, look at tasks, at what one waits for, at a question |
| `message` | tell the agent something |
| `assign`, `restart` | give a task to another agent; let it begin anew with its notes |
| `resume`, `stop`, `reopen`, `close`, `setUrgent` | as `tjorch task` does |
| `reviseDecision` | change an open question because what it is about has moved on |
| `link`, `updateReference` | say what outside of TJorch a task is about, and what has become of that; see below |

`api.once(key, …)` makes sure that commands happen once, all or none of them, however often the event comes. Take the key
from the event. Only TJorch's own commands belong inside; it cannot take back what you have sent somewhere else. The function
waits for nothing: one that is `async` or returns a promise is refused, and nothing of it has happened.

Watch out for circles: this handler would answer its own tasks for ever if they had the project it looks for.

TJorch itself never gives a task to another agent. A plugin may, after a turn that failed:

```ts
api.onEvent((event) => {
  if (event.kind !== "turn.ended" || event.payload.exit !== "failed") return;
  const { id, agent } = api.tasks.get(event.taskId!);
  // Not if TJorch goes on by itself, a person was faster, or this agent has failed, too.
  if (api.tasks.wait(id)?.kind !== "person" || agent === "larkfield") return;
  api.once(`other-agent-${event.id}`, () => {
    api.tasks.assign(id, { agent: "larkfield" });
    api.tasks.restart(id);
  });
});
```

The new agent starts with an empty context and the saved notes, and in this order there is one new turn and not two. A plugin
can restart a task that waits for a person only if its turn has failed; what a person has stopped, only a person starts again.

### What tasks are about

A reference is a thing outside, such as a pull request: `kind`, `id`, `url`, `title`, `state` in the words of where it
comes from, and `details` for what stands between it and its end:

| `details` | |
|---|---|
| `checks` | `ok`, `failed` or `running`: those that run by themselves, all together |
| `review` | `waiting`, `approved` or `changes_requested`: what people have said, all together |
| `draft` | `true`: its author is not done |

What does not apply is left out. TJorch shows it and draws no conclusion from it.

```ts
for (const { space, reference } of api.references.list("larkfield_release")) {
  if (!spaces.includes(space)) continue;
  const { live, error } = await ask<Release>(`/releases/${encodeURIComponent(reference.id)}`);
  api.tasks.updateReference({ ...reference, state: live ? "live" : "planned", details: { checks: error ? "failed" : "ok" } }, [space]);
}
```

`api.references.list(kind)` has the things that unfinished tasks are about, with these tasks, one entry for each space: agents and people
link them, so there is no need to write down which they are. With `{ state: "open", finished: true }` there are also those whose
tasks are finished, as far as they are in that state. What is known about one is known in its space, so
`updateReference` takes the spaces that may know it. What you do not give stays as it was; `details` are replaced as a whole, so `{}` empties them. It
throws if no task there is about it any more.

### Acting for a person

```ts
// The chat service has verified who wrote. Only then may a plugin act as a person.
for (const { person, decision, revision, text } of news.replies) api.as(person).answer([{ decision, revision, text }]);
for (const { person, decision, revision } of news.regretted) api.as(person).takeBack([{ decision, revision }]);
for (const { id, person, task, text, urgent } of news.messages) api.once(`message-${id}`, () => api.as(person).message(task, text, { wake: urgent }));
for (const { person, task, reason } of news.cancelled) if (!api.tasks.get(task).finishedAt) api.as(person).close(task, reason, "close");
```

`api.as(person)` has the commands of `api.tasks`, `answer`, `takeBack`, and `releaseAccount` for an account that works again. It sees
what that person sees, and what it does counts as done by them.

- An answer takes effect a few seconds after it was given, at `answer.effectiveAt`; until then `takeBack` makes it undone, and
  the question is open again with a new `revision`. Each result says whether it was in time.

- A message of a person ends what the task waits for, unless that is a question. With `wake: false` it is a note that is
  read with the next turn. What a plugin writes in its own name never wakes a task.
- Closing a task that has created others is refused until somebody says what becomes of the unfinished ones: `"close"` or
  `"keep"`. A rejection, `answer([{ decision, revision, reject: true, children: "close" }])`, asks the same.

Never take the name from a text that somebody could have written. Pass on the `revision` that was shown,
or an answer could land on a question that has changed since.

### Automations: what starts work

```ts
if (api.automations.listeners().some(({ name }) => name === "alert")) {
  for (const { id, site, text } of await ask<Alert[]>("/alerts")) api.automations.event("alert", { key: id, payload: { site, text }, spaces });
}
```

Every automation in one of these `spaces` that listens to `larkfield:alert` starts once per `key`. People make them after the plugin was added:
`tjorch automation new "Look at the alert" --event larkfield:alert`. The payload, a JSON object of up to 16 kB, goes
into the brief as data from outside. `listeners()` says which events automations listen to and in which space, so
that you look for nothing nobody wants to hear of. It changes whenever somebody edits an automation; ask it each time.

### Pages and webhooks

What a plugin answers lies below `/plugins/<id>/` of the server (`page` in `GET /plugins` says for a web UI that there is something):

```ts
api.http.register(({ method, by }) => {
  if (method === "POST") {
    if (!muted.delete(by.id)) muted.add(by.id);
    writeFileSync(file, JSON.stringify([...muted]));
  }
  const [now, change] = muted.has(by.id) ? ["do not come", "Send them"] : ["come", "Stop that"];
  return {
    headers: { "content-type": "text/html; charset=utf-8" },
    body: `<!doctype html><title>Chat</title><p>Your questions ${now} to the chat.</p><form method="post"><button>${change}</button></form>`,
  };
});
```

- Only people who are logged in get here; `by` is who that is, and an operator has `by.operator`. Everybody else is sent to
  the login. The operator token of `tjorch open` is no login of the browser: a program sends it as `Authorization: Bearer …`, and
  whoever wants to open the page invites themself (`tjorch person invite`).
- No page of another site can send anything but a GET. So never change anything for a GET.
- The answer is plain text unless you say `text/html`, and then you escape what others have written. A page runs no scripts and
  is shown in no frame, because it would act with the login of whoever looks at it. Forms and links are enough for most things; a
  `content-security-policy` of your own replaces that.
- On a phone the web UI may run as an app, where no button leads back: give a page a link to `/`.

A service that calls you has no login. It gets a path of its own:

```ts
api.http.webhook("news", ({ headers, body }) => {
  if (!signed(body, token, headers["x-larkfield-signature"])) return { status: 401, body: "the signature is wrong" };
  tryToLook();
  return { status: 202 };
});
```

**Anybody who reaches the server can send a POST there**, so verify every one, with a signature of `body`, which is what was sent, byte
for byte. Give it an answer at once and do the work afterwards.

Both get at most 1 MB and have 10 seconds to answer. If your code throws, the caller reads that it did not work and the log says why; the
message of a refused command, such as "task 12 does not exist", reaches a person, but no webhook. While the plugin is off, there is nothing at
these addresses (404). They answer only under the names of the server, as everything else: for a service on the internet
the server needs an address in `publicUrls`.

### Timers and connections

```ts
const timer = setInterval(tryToLook, 60_000);
api.onStop(() => clearInterval(timer));
```

What you start, end in `api.onStop`: when the plugin is removed, replaced or switched off, and when the server stops. After that
the API answers it no more. An error in a timer that nobody catches switches the plugin off, so catch it:

```ts
const tryToLook = () => void look().catch((err: Error) => api.log(`no news: ${err.message}`));
```

`api.log` writes a line into the log of the server.

### Settings

```ts
const { url, token, chat, spaces, proxySecret } = api.config as unknown as Settings;
```

`api.config` is the table of the plugin in `config.toml`, which only the server's user can read. That is the place for
secrets, too. It is read when the server starts.

```toml
[plugin.larkfield]
url = "https://intranet.larkfield.example"
token = "…"
chat = "https://chat.larkfield.example/hook"
spaces = ["workshop"]      # whose tasks may know what the intranet says
```

### What it keeps

```ts
const file = join(api.dataDir, "muted.json");
const muted = new Set<string>(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);
```

`api.dataDir` is a directory of the plugin's own, there before `register` is called, and readable only for the server's user. A
new version of the plugin finds what the old one has left. Removing the plugin leaves it; `tjorch plugin remove <id> --data`
removes it as well, also later.

**It is not in the daily copies of the database.** Your backup program can take it along, as `plugin-data/` in the data directory. After
a restore the database may be older than what you have kept, or the other way round, so be able to live without
it: ask TJorch what is so now, and use `api.once` for what must not happen twice.

### Agents

```ts
api.agents.register("larkfield", { command: "larkfield-agent", args: ["--headless"], login: "larkfield-agent login", loginCheck: ["whoami"] });
```

The same settings as `[agents.<name>]` in `config.toml`. One of that name in `config.toml` stays: the operator
decides which programs run.

### The choice of accounts

```ts
api.accounts.register(({ task, candidates }) => (task.space === "workshop" && candidates.includes("workshop") ? { account: "workshop" } : null));
```

Asked before every turn. `null` leaves the choice to TJorch; `{ refuse: "…", until }` lets the task wait with that reason. Only
one plugin can choose.

### Login

If `login = "larkfield"` stands in `config.toml`, this plugin says who people are. `api.identity` looks at every
request, for a proxy that has logged people in already:

```ts
api.identity.register(({ headers }) => {
  const user = String(headers["x-larkfield-user"] ?? "");
  return signed(user, proxySecret, headers["x-larkfield-signature"]) ? { kind: "person", id: user } : null;
});
```

```ts
function signed(content: string | Buffer, secret: string, signature: unknown): boolean {
  const given = Buffer.from(String(signature ?? ""), "hex");
  const right = createHmac("sha256", secret).update(content).digest();
  return given.length === right.length && timingSafeEqual(given, right);
}
```

It has to verify. Agents on the same machine can send any header, so a name alone proves nothing.

`api.login` sends the browser to a login service and takes it back;
[examples/oidc-login](../examples/oidc-login/index.mjs) is a complete one. [login.md](login.md) has the rest.

## Try it and test it

Test the module without a server. Give `register` an object with what the plugin uses, and call what it has added:

```ts
test("waits until the page shows the text", async () => {
  // Only what the plugin uses has to be there.
  const checks = new Map<string, CheckProvider>();
  plugin.register({ checks: { register: (name: string, check: CheckProvider) => checks.set(name, check) } } as unknown as PluginApi);
```

[index.test.ts](../examples/first-plugin/index.test.ts) is the whole test; `node --test` runs it.

Then try it in a second server with a directory of its own, so that nothing happens to your tasks:

```sh
export TJORCH_HOME=$(mktemp -d)
cat > $TJORCH_HOME/config.toml <<END
port = 4590
plugins = ["$PWD/website"]
[agents.none]
command = "true"
END
tjorch serve                     # in another terminal, with the same TJORCH_HOME: tjorch status
```

A plugin that `config.toml` names runs from where it lies, is loaded when the server starts and may be a single module
without a manifest. That is for writing one; add it when it is done.

If your editor or `tsc` should know the types: `@tjorch/plugin-api` is not on npm yet. Point to a checkout of TJorch that has been built:

```json5
// tsconfig.json
{
  "compilerOptions": {
    "module": "NodeNext", "target": "ES2024", "strict": true, "noEmit": true, "types": ["node"],
    "allowImportingTsExtensions": true, "erasableSyntaxOnly": true,
    "paths": { "@tjorch/plugin-api": ["../tjorch/packages/plugin-api/dist/index.d.ts"] }
  }
}
```

```sh
npm install --save-dev typescript @types/node && npx tsc
```

Import only types from it. At run time a plugin has Node.js and what lies in its folder; the internals of TJorch are
not there for it, and change without notice.

## Adding, updating, removing

Only an operator can do this. A plugin runs inside the server and can do whatever the server can: read its database,
its files and the operator token, and act as anybody. The manifest catches mistakes; it does not lock anything in. So
read what you add as you would read a change to TJorch itself, dependencies included.

What runs is what you added: TJorch copies the folder into `plugins/` of the data directory and compares the copy before every start. A
change in your folder is another version, which you add again with the same command; the old one runs until then. The folder has to hold
everything the plugin needs, `node_modules` included, and no links.

```sh
tjorch plugin add ./website     # also the name of a package in node_modules of the data directory
tjorch plugin check             # tries again what is switched off
tjorch plugin remove website    # and what it has kept: --data
tjorch check                    # looks at all of them without a server and without running them
```

A dock can bring plugins along, in `tjorch-plugins/<name>/` of its directory. They appear in `tjorch plugin list` and
run when you have added them.

## What a plugin may read

- Every event and every task, question and result of **every space**, whoever is a member. If it passes something on,
  it has to decide by itself who may see it; the person a question is addressed to is in the question.
- Its own table of settings. Others are not kept from it, but none of its business.
- With `api.as(person)`, what that person sees.

What agents write is text from outside. A goal, a question or a result may hold anything, so never run it, and escape
it where you show it.

## When one breaks

A plugin that cannot be loaded, takes longer than 20 seconds to start, uses what its manifest does not list, lacks what it needs, or
throws where nobody can catch it is switched off, with the reason in `tjorch plugin list`, in the log and as the event `plugin.off`.
Everything it had added is taken back. A task that waits for one of its checks keeps its deadline. The server, the tasks and the
other plugins go on.

"Where nobody can catch it" is a timer, a promise nobody waits for, a socket or a child process without a listener for `error`:
whatever began in the plugin's own code is counted as its own, also when the error has no trace of it. A plugin shares
the process with the server, so this does not cover everything:

- A loop that never ends stops the server, and so does `process.exit` or a crash in a native module.
- An error that comes from work somebody else began, such as a connection pool that another plugin shares with yours, counts as theirs.
- An error for which nobody can be found ends the server, as any mistake of its own does. The service manager starts it again,
  and turns that were cut off go on. A plugin that keeps causing that is removed with `tjorch plugin remove <id>`.

## A private plugin for one company

What only your company needs, its hosts, names and rules, belongs into a private repository of your own and not into a
fork of TJorch. One plugin for the whole company is usually enough: it can use every part, and there is one thing
to review and to update. That of Larkfield Bikes would look like this:

```
larkfield-tjorch/            private
  README.md                  what it does, its settings, how to add it
  tsconfig.json              as above
  plugin/                    this folder is added, and nothing else
    tjorch-plugin.json
    index.ts
    index.test.ts
```

```sh
cd larkfield-tjorch && git pull && node --test && npx tsc
tjorch plugin add ./plugin
```

- Settings and secrets stay in `config.toml` of the server; the repository names them in `needs` and in its README.
- If the company has a dock, the plugin can live there as `tjorch-plugins/larkfield/`, and every server with that dock offers it.
- Let it do little: pass on, ask, compare. Work that needs judgement is a task for an agent.
- Before an update of TJorch, `tjorch check` says whether it still fits; a new `apiVersion` is the only thing that can break it.

## For an agent that writes a plugin

Read `packages/plugin-api/src/index.ts` for the contract, then the example that is nearest. Write the test first,
run it with `node --test`, then `tjorch plugin check <folder>` and the second server from above. `tjorch plugin add`
is for the operator: finish with the folder and the command, and say what the plugin reads, what it sends, and where.

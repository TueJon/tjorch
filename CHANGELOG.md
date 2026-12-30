# Changelog

## 0.1.1 — 2026-12-30

- Agents are told to ask for the decision, permission or step they need, and to say that they are stuck only if nothing a person could do would help.
- A task without a checkout is told that none is reserved for it. Until now it was told that it only reads, and did not build or record anything.
- A turn whose agent has chosen its ending and reported completion counts, also when a background process it started keeps its CLI alive. Such a process is stopped after ten seconds.
- The web UI has a page "Answers" beside the tasks: every answer that was given, the latest first, with a search.

## 0.1.0 — 2026-12-26

The first release. It is installed from source; nothing is on npm yet. It works and is tested, but until 1.0 commands, settings,
the API and the plugin contract may change without a transition, and this file says how. The database is carried along: its schema is
updated at the start, after a copy was made, and from this release on no migration is ever edited. Before it that has happened, so
a database of a commit from in between may lack something. One exception: a database of the first published source (4 December 2026) has
nothing in common with today's and is not read. `tjorch check` and the start say so; keep the file and start with a new data
directory.

What is there:

- Tasks that run in turns, each with an explicit ending; questions to people; waits for a time, a task or a condition.
- Agents: Claude Code, Codex, OpenCode, everything that speaks the Agent Client Protocol, and any other CLI. Several accounts for one agent.
- Spaces with members, docks, instructions with their history, automations with schedules, events, webhooks and probes.
- Agents on another machine than the server: `tjorch runner` works there and opens the one connection, so that machine needs no
  open port. It is let in with a code (`tjorch runner invite` and `pair`), has its own settings for what may run there, keeps
  what has happened until the server has it, and its agents go on while the connection is gone. A laptop does not fall asleep
  for lack of input while an agent works on mains power, and starts none below 20 percent of its battery; no machine does with too
  little room on its disk. Files you give a task are sent to the agent when it asks for them. One machine for everything stays the
  default. [docs/setup.md](docs/setup.md) leads through each way to set it up, and a test types its commands. The design is in
  [docs/design/runner.md](docs/design/runner.md).
- Several such machines: a space is on one of them, and as soon as there are two, lists name them. If one is not connected, one line
  says what waits for it; what people do counts at once and takes effect when it is back. One that was revoked is named as such, for it
  does not come back. A task that is typed in a repository is
  refused if its space works on another machine, instead of writing at the same path there.
- A space can go to another machine: `tjorch space update <id> --runner <runner>` says what stays behind there because it was not
  pushed, asks, and takes tasks, notes, questions and automations along. The agents go on from the notes, and their briefs say what was
  left. This works too when the old machine is gone. `tjorch task move` does the same for one task.
- `tjorch setup` writes the configuration for a server with agents or without, makes it a service of systemd or launchd with
  `--service`, and says what comes next, down to the command for the machine with the agents. `tjorch check` says whether all of it
  works. Both ask nothing without a terminal, and `--json` prints what an agent that sets a machine up has to know. The web UI shows the
  command that lets the first machine in as long as there is none.
- A server that moves to another machine with all it has, in one file (`tjorch server export` and `import`, `--undo` as long as
  it goes on nowhere else). The agents stay where they are, with their worktrees and sessions.
- An image for a server without agents (`contrib/Dockerfile`, 340 MB), and Docker Compose around it. The image that was there before had
  room for agents beside the server; install tjorch on the machine itself for that.
- A command line, an HTTP API with a client for TypeScript, a small web UI, a terminal to take a session over. The terminal needs
  `make` and a C++ compiler at the installation; without them everything else works.
- People with passwords or a login of your own. `tjorch login` lets a command line on another machine in, with a code that is typed in
  the browser; "Logins" lists where you are logged in and ends what should not be.
- Push to the devices of a person when a question waits for them or a task of theirs is done, without the content if they want it
  so ([docs/push.md](docs/push.md)). It needs a public https address; the web UI that comes along does not offer it yet.
- Plugins: checks, events, automations, agents, accounts, logins, pages and webhooks, each with a directory of its own. What one brings
  in from outside names the spaces that may know it.
- What goes wrong stays where it belongs: an account whose login, bill or quota is refused holds its tasks and needs one word
  from you (`tjorch release`), and a record that cannot be read stops no other task. While another program writes to the
  database, a request can simply be repeated, and nothing the server has to write itself is lost.
- Checkouts that are locked for one task, or git worktrees that start from what is new at `origin`, are there again when a
  task is reopened, and go afterwards unless something in them is nowhere else (`tjorch locks`, `tjorch worktrees`).
- Turns and probes that end with everything they started, whose output is limited, and whose time stands still while the
  machine sleeps.
- Every write of the API is checked against one schema, from which the types of the client and [docs/api.md](docs/api.md) follow.
- Copies of the database, compressed, one a day and four weekly ones; a health address, a planned stop, and limits for
  how long files are kept, on each machine its own.
- A limit for everything the server stores (`maxStorageGb`), a warning on every way there is long before it or the disk
  is full, and `tjorch storage` and a page that say what takes the room, also on the machines with the agents, and what would
  make some.
- Attachments go to the disk as they arrive and are stored once if they are equal, so the server needs little memory
  however large they are. An example for Docker Compose with a hard limit of 1 GB; a warning before it is reached, and a
  word about it when the server was ended by it.
- Numbers for Prometheus (`/metrics`), with a token of their own.

What is missing or untested: a package on npm, daily work on macOS (the tests pass on the Macs of GitHub, which
run without System Integrity Protection; [why that matters](CONTRIBUTING.md#on-a-mac)), Windows.

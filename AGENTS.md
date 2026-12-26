# TJorch

An orchestrator for coding agents: one server process, one SQLite file, any agent CLI. TypeScript, Node.js 24, `node:sqlite`,
pnpm, vitest. TJorch in prose; `tjorch` as package, command and repository.

## Read first

- `DESIGN.md`: the model, the principles, and the decisions that could have gone the other way. It is the authority.
- `CONTRIBUTING.md`: what a change should look like.
- `docs/guide.md`: what people can do with it, command by command.
- Writing a plugin: `docs/plugins.md`, with `examples/first-plugin` and `examples/company-plugin`.
- `docs/requirements.md` names tests by their titles; rename both together.

## Layout

| Where | What |
|---|---|
| `packages/client` | types of all records and routes, a small HTTP client; no dependencies |
| `packages/plugin-api` | the plugin contract, types only |
| `packages/core` | engine, database, dispatcher, checks, automations; starts no program |
| `packages/runner` | what starts agents and probes: adapters, output, worktrees, docks, terminals; gets orders and questions by the messages of `packages/core/src/protocol.ts` |
| `packages/server` | HTTP API, login, plugins, terminal, web UI (`ui/`), `serve()` |
| `packages/cli` | the `tjorch` command and `config.toml` |
| `packages/agentdock` | a pinned, unchanged copy of agentdock; do not edit it |
| `contrib`, `examples`, `scripts` | a container, plugins and a probe, the load test |

## Commands

```sh
pnpm install && pnpm build    # tests run against the compiled packages: build after a change
pnpm typecheck
pnpm test
pnpm vitest run packages/server/test/operation.test.ts
```

Run a server for trying things with its own `TJORCH_HOME=$(mktemp -d)` and `port` in its `config.toml`, never with the
data directory of a server somebody uses. End only processes you have started.

## Principles

1. Every turn ends with exactly one explicit ending; nothing else decides what comes next.
2. No guessing: a failure is recorded and handed to a person, unless it is provably not the task's fault.
3. Waiting costs no agent, and every wait ends. One broken task, record, account or plugin stops no other.
4. Only a person decides. Agents and programs answer no question.
5. One way to do each thing. No compatibility layers, no dead code, no option nobody asked for.
6. The core knows no company, no host and no chat app. That is what plugins are for.

Also: every change of state is a command of the `Engine`, one transaction that leaves events. What is not understood is
refused, not ignored. A migration is never edited once a release has it; what is wrong with it is put right by the next one. No secrets, names of customers or private paths in code, tests or docs.

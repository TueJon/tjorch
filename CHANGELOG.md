# Changelog

## Unreleased

There is no release yet, and nothing is on npm. What is in the repository works and is tested, but commands, settings,
the API and the plugin contract still change without a transition. The database is carried along: its schema is
updated at the start, after a copy was made.

What is there:

- Tasks that run in turns, each with an explicit ending; questions to people; waits for a time, a task or a condition.
- Agents: Claude Code, Codex, OpenCode, everything that speaks the Agent Client Protocol, and any other CLI. Several accounts for one agent.
- Spaces with members, docks, instructions with their history, automations with schedules, events, webhooks and probes.
- A command line, an HTTP API with a client for TypeScript, a small web UI, a terminal to take a session over.
- People with passwords or a login of your own, and plugins.
- Copies of the database, a health address, a planned stop, limits for disk and memory.

What is missing or untested: a release, macOS (there is code for it, but nobody runs the tests there), Windows.

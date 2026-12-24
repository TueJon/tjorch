import { TjorchError, type TaskEvent } from "@tjorch/client";
import { stringify } from "smol-toml";
import { describeActor } from "@tjorch/core";
import { describeMachine, machineNames } from "./away.js";
import { describeLock } from "./print.js";
import { storageCommand } from "./storage.js";
import { quotasCommand, usageCommand } from "./usage.js";
import { AGENT_ONLY, client, inTurn, needCount, needId, needText, out, readOptions, standing, UsageError } from "./context.js";

export const OVERVIEW = ["agents", "waits", "locks", "worktrees", "docks", "status", "storage", "usage", "quotas", "events", "release", "pause", "unpause", "search", "references"];

/** Commands of one word: what is going on, all in all. */
export async function overviewCommand(command: string, args: string[]): Promise<number> {
  if (inTurn()) throw new UsageError(`${AGENT_ONLY}; "${command}" is for a person`);
  if (command === "storage") return storageCommand(args);
  if (command === "usage") return usageCommand(args);
  if (command === "quotas") return quotasCommand(args);
  const { values, positionals } = readOptions(
    "tjorch",
    command,
    args,
    { finished: { type: "boolean" }, follow: { type: "boolean" }, after: { type: "string" }, task: { type: "string" }, runner: { type: "string" } },
    { waits: [0], locks: [0], worktrees: [0], docks: [0], status: [0], references: [0], agents: [1, "runner"], pause: [1], unpause: [1], release: [1, "runner"], search: [Infinity, "finished"], events: [0, "follow", "after", "task"] },
  );
  const [first] = positionals;
  const api = client();
  switch (command) {
    case "waits": {
      const items = [];
      for await (const group of api.all((q) => api.waits(q))) items.push(group);
      items.sort((x, y) => (x.since < y.since ? -1 : 1));
      if (!items.length) out("nothing is waiting");
      for (const w of items) out(`task${w.tasks.length > 1 ? "s" : ""} ${w.tasks.join(", ")}: ${w.sentence} (since ${w.since})`);
      return 0;
    }
    case "locks": {
      const { locks } = await api.locks();
      if (!locks.length) out("no checkout is locked");
      for (const l of locks) out(`task ${l.task.id} (${l.task.state}) "${l.task.title}" keeps ${describeLock(l)}`);
      return 0;
    }
    case "worktrees": {
      const { worktrees } = await api.worktrees();
      if (!worktrees.length) out("no finished task has left a worktree");
      for (const w of worktrees) out(`task ${w.task.id} "${w.task.title}" left ${w.path} on ${w.branch}: ${w.why ?? "it goes with the next look"}`);
      return 0;
    }
    case "docks": {
      const on = machineNames((await api.status()).runners);
      for (const d of (await api.docks()).docks) out(`${d.id.padEnd(16)}  ${d.title.padEnd(24)}  ${d.directory}${d.attachable ? "" : "  (cannot be attached to others)"}${on(d.runner)}`);
      return 0;
    }
    case "status": {
      const s = await api.status();
      out(`tjorch ${s.build} (API v${s.apiVersion}), running since ${s.startedAt}, ${s.activeTurns} turns running`);
      if (s.pause) out(`PAUSED by ${describeActor(s.pause.by)} since ${s.pause.at}: ${s.pause.reason}`);
      if (s.blocked) out(`NO TURN STARTS: ${s.blocked}`);
      const on = machineNames(s.runners);
      const at = machineNames(s.runners, " --runner ");
      for (const { text, since } of s.warnings) out(`WARNING since ${since}: ${text}`);
      if (s.runners.length > 1 || s.runners.some(({ connected }) => !connected)) for (const r of s.runners) out(`machine:   ${describeMachine(r)}`);
      for (const a of s.accounts) out(`account:   ${a.name}${on(a.runner)}: ${a.running}${a.parallel === null ? "" : ` of ${a.parallel}`} turns running${a.quotas.map((q) => `, ${Math.round(q.used * 100)} % of ${q.window} used${q.resetAt ? ` until ${q.resetAt}` : ""}`).join("")}${a.reserve ? `, ${Math.round(a.reserve * 100)} % kept for you` : ""}${a.heldUntil && !a.trouble ? `, used up until ${a.heldUntil}` : ""}`);
      for (const { name, runner, trouble, heldUntil } of s.accounts) if (trouble) out(`           ${name}${on(runner)} NEEDS YOU since ${trouble.since}: ${trouble.text}\n           ${heldUntil ? `one turn tries it again at ${heldUntil}` : "one turn tries it now"}; once it works again: tjorch release ${name}${at(runner)}`);
      out(`agents:    ${s.agents.map((a) => `${a.name}${on(a.runner)} (${a.adapter}${a.takeOver ? ", terminal" : ""})`).join(", ") || "(none)"}`);
      out(`backup:    ${s.lastBackup ?? "none yet"}`);
      out(`agentdock: ${s.agentdock}`);
      out(`checks:    ${s.checks.join(", ") || "(none)"}`);
      out(`plugins:   ${s.plugins.join(", ") || "(none)"}`);
      return 0;
    }
    case "agents": {
      if (first) {
        const { models } = await api.agentModels(first, values.runner);
        for (const model of models) out(model);
        return 0;
      }
      const { agents, offered } = await api.agents(true, values.runner);
      for (const a of agents) out(`${a.name}: ${a.usable ? "ready" : a.problem}${a.usable && a.accounts.every((c) => c.loggedIn === null) ? " (whether somebody is logged in cannot be asked)" : ""}\n    ${a.title ?? a.command}, adapter ${a.adapter}, account${a.accounts.length > 1 ? "s" : ""} ${a.accounts.map((c) => (a.usable && c.problem ? `${c.name} (${c.problem})` : c.name)).join(", ")}${a.user ? `, runs as ${a.user}` : ""}${a.model ? `, model ${a.model}` : ""}${a.listsModels && a.usable ? `; models: tjorch agents ${a.name}` : ""}`);
      for (const { name, title, config, login, installed, problem, docs } of offered) {
        out(problem ? `\n${title} is installed, but ${problem}` : installed ? `\n${title} is installed. To use it, log in with \`${login}\` and add to config.toml:\n${stringify({ agents: { [name]: config } }).replace(/^/gm, "    ")}` : `\n${title} is not installed: ${docs}`);
      }
      return 0;
    }
    case "search": {
      const { items } = await api.search(needText(positionals.join(" "), "what to search for"), { finished: values.finished });
      if (!items.length) out("nothing found");
      for (const hit of items) out(`${hit.kind} ${hit.id}${hit.state ? ` (${hit.state})` : ""}: ${hit.title}\n    ${hit.excerpt.replaceAll("\n", " ")}`);
      return 0;
    }
    case "references": {
      const { items } = await api.references({ limit: 200 });
      if (!items.length) out("no unfinished task is about anything");
      for (const { reference: r, tasks } of items) out(`${r.kind} ${r.id}${standing(r)}${r.title ? ` ${r.title}` : ""}: ${tasks.map((t) => `task ${t.id} (${t.state})`).join(", ")}`);
      return 0;
    }
    case "pause":
      await api.pause(needText(first, "the reason"));
      out("paused: running turns go on, no new one starts until `tjorch unpause`");
      return 0;
    case "release": {
      const { account } = await api.releaseAccount(needText(first, "the name of an account"), values.runner);
      out(`turns start on the account ${account.name} again`);
      return 0;
    }
    case "unpause":
      await api.unpause(first);
      out("turns start again");
      return 0;
    case "events": {
      const after = needCount(values.after, "after");
      const task = values.task === undefined ? undefined : needId(values.task);
      if (values.follow) return followEvents(after, task);
      for (const event of (await api.events({ after, task })).events) print(event);
      return 0;
    }
    default:
      return 2;
  }
}

const print = (e: TaskEvent) => out(`${e.id}  ${e.at}  ${e.taskId === null ? "-" : "task " + e.taskId}  ${e.kind}  ${describeActor(e.actor)}  ${JSON.stringify(e.payload)}`);

/** Prints events until it is interrupted, also across a restart of the server. */
async function followEvents(after: number | undefined, task: number | undefined): Promise<never> {
  for (;;) {
    try {
      for await (const event of client().followEvents(after)) if (task === undefined || event.taskId === task) print(event);
    } catch (err) {
      if (!(err instanceof TjorchError && err.code === "cursor_ahead")) throw err;
      process.stderr.write(`${err.message}\nfrom here on: what happens now\n`);
      after = undefined;
    }
  }
}

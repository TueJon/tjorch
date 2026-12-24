import { describeActor } from "@tjorch/core";
import { childTask } from "./agent.js";
import { describeMachine, machineNames, sayIfAway } from "./away.js";
import { AGENT_ONLY, CHILDREN_OPTIONS, client, endWithChildren, inTurn, needCount, needId, needText, openFile, out, readOptions, standing, UsageError } from "./context.js";
import { PLACE_NAMES, PLACE_OPTIONS, placeHere, readPlace } from "./place.js";
import { describeLock, describeState, describeTurn, describeWrites, entryText, printDecision } from "./print.js";

export async function taskCommand(command: string, args: string[]): Promise<number> {
  const { values, positionals } = readOptions(
    "task",
    command,
    args,
    {
      agent: { type: "string" },
      model: { type: "string" },
      ...PLACE_OPTIONS,
      title: { type: "string" },
      parent: { type: "string" },
      project: { type: "string" },
      urgent: { type: "boolean" },
      off: { type: "boolean" },
      "no-wake": { type: "boolean" },
      ...CHILDREN_OPTIONS,
      turns: { type: "string" },
      tokens: { type: "string" },
      state: { type: "string" },
      turn: { type: "string" },
      follow: { type: "boolean" },
      all: { type: "boolean" },
      limit: { type: "string" },
      url: { type: "string" },
      to: { type: "string" },
    },
    {
      new: [1, "agent", "model", ...PLACE_NAMES, "title", "parent", "project", "urgent", "turns", "tokens"],
      list: [0, "state", "space", "project", "all", "limit"],
      show: [1],
      log: [1, "turn", "follow"],
      message: [2, "no-wake"],
      attach: [2],
      link: [3, "url", "title", "state"],
      unsend: [1],
      resume: [1],
      stop: [1],
      restart: [1],
      assign: [1, "agent", "model"],
      urgent: [1, "off"],
      move: [1, "to", "dock"],
      close: [2, "with-children", "keep-children"],
      reopen: [2],
    },
  );
  const [first, second] = positionals;
  if (inTurn()) {
    if (command === "new" && values.runner !== undefined) throw new UsageError("a child task works on the machine of its parent; --runner is for a person");
    if (command === "new") return childTask(first, { agent: values.agent, model: values.model, title: values.title, urgent: values.urgent, ...readPlace(values) });
    throw new UsageError(`${AGENT_ONLY}; "task ${command}" is for a person`);
  }
  const api = client();
  switch (command) {
    case "new": {
      const { task } = await api.createTask({
        goal: needText(first, "a goal"),
        agent: values.agent,
        model: values.model,
        ...(await placeHere(api, values, true)),
        title: values.title,
        project: values.project,
        parentId: values.parent ? needId(values.parent) : undefined,
        urgent: values.urgent,
        budget: values.turns || values.tokens ? { turns: needCount(values.turns, "turns"), tokens: needCount(values.tokens, "tokens") } : undefined,
      });
      out(`task ${task.id} created: ${task.title}`);
      await sayIfAway(api, [task]);
      return 0;
    }
    case "list": {
      const { items, next } = await api.tasks({ state: values.state, space: values.space, project: values.project, person: values.all ? "*" : undefined, limit: needCount(values.limit, "limit") });
      if (!items.length) out("no tasks");
      const on = machineNames((await api.status()).runners, "on ");
      for (const t of items) out(`${String(t.id).padStart(4)}  ${describeState(t, t.wait).padEnd(22)}  ${t.title}${[on(t.space), t.blocked].filter(Boolean).map((note) => `  (${note})`).join("")}`);
      if (next) out(`… and more; use --limit, --project or \`tjorch search\``);
      return 0;
    }
    case "show": {
      const { task, wait, decision, checkouts, locks, references, attachments, turns, children, messages, session, usage } = await api.task(needId(first));
      out(`task ${task.id}: ${task.title}`);
      out(`state:     ${describeState(task, wait)}`);
      const { runners } = await api.status();
      const machine = runners.find(({ spaces }) => spaces.includes(task.space));
      if (machine && (runners.length > 1 || !machine.connected)) out(`machine:   ${describeMachine(machine)}`);
      out(`agent:     ${task.agent}${task.model ? ` (${task.model})` : ""}   space: ${task.space}   docks: ${[task.dock, ...task.docks].join(", ")}   writes: ${describeWrites(task.writes)}`);
      if (task.blocked) out(`waits to start: ${task.blocked}`);
      if (task.parentId) out(`parent:    task ${task.parentId}`);
      if (wait) out(`waits for: ${wait.sentence} (since ${wait.createdAt})`);
      out(`used:      ${usage.turns} turns, ${usage.tokens} tokens${task.budget.turns || task.budget.tokens ? ` of ${[task.budget.turns && `${task.budget.turns} turns`, task.budget.tokens && `${task.budget.tokens} tokens`].filter(Boolean).join(", ")}` : ""}`);
      if (session) out(`session:   ${session.id} (${session.adapter}${session.nativeId ? " " + session.nativeId : ", not named yet"}), ${session.heldBy ? `held by ${session.heldBy}` : "the agent's"}, context ${session.contextTokens ?? "unknown"}`);
      if (task.notes) out(`notes:     ${task.notes}`);
      if (task.result) out(`result:    ${task.result}`);
      if (task.closed) out(`${(task.closed.cause + ":").padEnd(11)}by ${describeActor(task.closed.by)}${task.closed.reason ? `: ${task.closed.reason}` : ""}`);
      out(`\ngoal:\n${task.goal}`);
      if (decision) (out(""), printDecision(decision, task));
      for (const c of checkouts.filter((c) => c.branch)) out(`worktree:  ${c.path} on ${c.branch}${c.outdated ? ` (made without what is new at origin: ${c.outdated})` : ""}`);
      for (const l of locks) out(`keeps:     ${describeLock(l)}`);
      for (const r of references) out(`about:     ${r.kind} ${r.id}${standing(r)}${r.title ? ` ${r.title}` : ""}${r.url ? `  ${r.url}` : ""}`);
      for (const a of attachments) out(`file:      ${a.id}  ${a.name} (${a.size} bytes)`);
      const queued = messages.items.filter((m) => m.state === "queued");
      if (queued.length) out(`\nmessages not yet delivered:\n${queued.map((m) => `  ${m.id}  ${m.text}`).join("\n")}`);
      if (children.items.length) out(`\nchildren:\n${children.items.map((c) => `  ${c.id}  ${c.state}  ${c.title}`).join("\n")}`);
      if (turns.items.length) out(`\nturns, latest first:\n${turns.items.map(describeTurn).join("\n")}`);
      return 0;
    }
    case "log": {
      const id = needId(first);
      const [turn] = (await api.turns(id, values.turn ? { limit: 200 } : { limit: 1 })).items.filter((t) => !values.turn || t.seq === needCount(values.turn, "turn"));
      if (!turn) throw new UsageError("this task has no such turn");
      if (values.follow) for await (const entry of api.followOutput(turn.id)) out(entryText(entry));
      else {
        for (let after = 0, more = true; more; ) {
          const part = await api.output(turn.id, after);
          for (const entry of part.entries) out(entryText(entry));
          after = part.entries.at(-1)?.seq ?? after;
          more = part.more;
        }
      }
      if (turn.raw) out(`\nIt failed: ${turn.diagnostic}. What it printed about that:\n${turn.raw}`);
      return 0;
    }
    case "message": {
      const id = needId(first);
      const { message, effect } = await api.message(id, needText(second, "a message"), { wake: !values["no-wake"] });
      out(`message ${message.id}: ${effect}${message.state === "queued" ? ` (take it back with: tjorch task unsend ${message.id})` : ""}`);
      await sayIfAway(api, [(await api.task(id)).task]);
      return 0;
    }
    case "attach": {
      const { attachment } = await api.attach(needId(first), await openFile(needText(second, "a file")));
      out(`attached as ${attachment.id}: ${attachment.name}`);
      return 0;
    }
    case "link": {
      const { reference } = await api.link(needId(first), { kind: needText(second, "a kind, such as pull_request"), id: needText(positionals[2], "an id, such as acme/web#12"), url: values.url, title: values.title, state: values.state });
      out(`task ${first} is about ${reference.kind} ${reference.id}`);
      return 0;
    }
    case "unsend":
      await api.cancelMessage(needId(first, "a message id"));
      out("message cancelled");
      return 0;
    case "resume":
    case "stop":
    case "restart": {
      const { task } = await api.taskCommand(needId(first), { command });
      out({ stop: "stop requested", resume: "task queued", restart: "the task starts again with an empty context and its notes" }[command]);
      if (command !== "stop" || task.state === "running") await sayIfAway(api, [task]);
      return 0;
    }
    case "assign": {
      const { task } = await api.taskCommand(needId(first), { command: "assign", agent: values.agent, model: values.model });
      out(`from its next turn on the task runs with ${task.agent}${task.model ? ` (${task.model})` : ""}`);
      return 0;
    }
    case "urgent":
      await api.taskCommand(needId(first), { command: "urgent", urgent: !values.off });
      out(values.off ? "task is no longer urgent" : "task is urgent: it starts before all others");
      return 0;
    case "move": {
      const { task } = await api.taskCommand(needId(first), { command: "move", space: needText(values.to, "--to <space>"), docks: values.dock });
      out(`task ${task.id} is in the space ${task.space} now and starts anew in ${task.dock}`);
      return 0;
    }
    case "close":
      await endWithChildren(values, (children) => api.taskCommand(needId(first), { command: "close", reason: second, children }));
      out("task closed without a result");
      return 0;
    case "reopen": {
      const { task } = await api.taskCommand(needId(first), { command: "reopen", instructions: needText(second, "instructions") });
      out("task reopened");
      await sayIfAway(api, [task]);
      return 0;
    }
    default:
      process.stderr.write(`tjorch: unknown command "task ${command}"\n`);
      return 2;
  }
}

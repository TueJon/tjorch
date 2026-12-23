import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { AnswerInput, AutomationRun, Entry, Task, TaskSummary, Turn, Wait } from "@tjorch/client";
import { childTask } from "./agent.js";
import { loadConfig } from "./config.js";
import { client, inTurn, needId, needText, out, UsageError } from "./context.js";

const AGENT_ONLY = "inside a turn you can save checkpoints (tjorch turn checkpoint), create child tasks (tjorch task new) and end the turn (tjorch turn …)";

function describeState(task: Task, wait: Wait | null): string {
  if (task.state !== "waiting" || !wait) return task.state + (task.urgent && task.state === "queued" ? " (urgent)" : "");
  return { decision: "needs your decision", human: "needs you", takeover: "taken over", time: "waiting (time)", task: `waiting (task ${wait.forTask})`, children: "waiting (children)", check: `waiting (${wait.check?.name})` }[wait.kind];
}

const describeTurn = (t: Turn) =>
  `${String(t.seq).padStart(3)}  ${t.mode.padEnd(6)}  ${t.exit ?? "running"}${t.disposition ? " → " + t.disposition.kind : ""}${t.autoResumed ? " (resumed by itself)" : ""}${t.diagnostic ? "  (" + t.diagnostic + ")" : ""}  ${t.usage.inputTokens + t.usage.outputTokens} tokens`;

/** One entry of a turn's output as text. */
export function entryText(e: Entry): string {
  switch (e.type) {
    case "text":
      return e.text;
    case "error":
      return `error: ${e.text}`;
    case "tool":
      return e.output === undefined ? `$ ${e.name} ${typeof e.input === "string" ? e.input : JSON.stringify(e.input ?? "")}` : `  ${e.ok === false ? "failed: " : ""}${e.output}`;
    case "patch":
      return e.files.map((f) => `~ ${f.change} ${f.path}`).join("\n");
    case "usage":
      return `tokens: ${e.usage.inputTokens} in (${e.usage.cachedTokens} cached), ${e.usage.outputTokens} out`;
  }
}

function printDecision(wait: Wait, task: Task): void {
  const d = wait.decision!;
  out(`decision ${wait.id} (revision ${d.revision}) · task ${task.id}: ${task.title}${d.group ? ` · group ${d.group}` : ""}`);
  out(`  ${d.question}`);
  if (d.done) out(`  done so far:  ${d.done}`);
  if (d.effect) out(`  it starts:    ${d.effect}`);
  if (d.risk) out(`  risk (${d.risk.level}): ${d.risk.text}`);
  if (d.rule) out(`  proposed rule: ${d.rule}`);
  for (const o of d.options) out(`    ${o.id}) ${o.label}${o.recommended ? "  (recommended)" : ""}`);
}

export async function taskCommand(command: string, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      agent: { type: "string" },
      workspace: { type: "string" },
      provider: { type: "string" },
      worktree: { type: "boolean" },
      title: { type: "string" },
      parent: { type: "string" },
      urgent: { type: "boolean" },
      off: { type: "boolean" },
      turns: { type: "string" },
      tokens: { type: "string" },
      state: { type: "string" },
      turn: { type: "string" },
      follow: { type: "boolean" },
    },
  });
  const [first, second] = positionals;
  if (inTurn()) {
    if (command === "new") return childTask(first, values);
    throw new UsageError(`${AGENT_ONLY}; "task ${command}" is for a person`);
  }
  const api = client();
  switch (command) {
    case "new": {
      const provider = values.provider ?? "directory";
      const { task } = await api.createTask({
        goal: needText(first, "a goal"),
        agent: values.agent ?? loadConfig().defaultAgent,
        provider,
        workspace: provider === "directory" ? resolve(values.workspace ?? process.cwd()) : needText(values.workspace, `--workspace with the name the provider "${provider}" knows`),
        workspaceOptions: values.worktree ? { worktree: true } : undefined,
        title: values.title,
        parentId: values.parent ? needId(values.parent) : undefined,
        urgent: values.urgent,
        budget: values.turns || values.tokens ? { turns: values.turns ? Number(values.turns) : undefined, tokens: values.tokens ? Number(values.tokens) : undefined } : undefined,
      });
      out(`task ${task.id} created: ${task.title}`);
      return 0;
    }
    case "list": {
      const { tasks } = await api.listTasks({ state: values.state as TaskSummary["state"] | undefined });
      if (!tasks.length) out("no tasks");
      for (const t of tasks) out(`${String(t.id).padStart(4)}  ${describeState(t, t.wait).padEnd(22)}  ${t.title}`);
      return 0;
    }
    case "show": {
      const { task, wait, turns, children, messages, session, usage } = await api.task(needId(first));
      out(`task ${task.id}: ${task.title}`);
      out(`state:     ${describeState(task, wait)}`);
      out(`agent:     ${task.agent}   workspace: ${task.provider === "directory" ? "" : task.provider + ":"}${task.workspace}`);
      if (task.parentId) out(`parent:    task ${task.parentId}`);
      if (wait) out(`waits for: ${wait.sentence} (since ${wait.createdAt})`);
      out(`used:      ${usage.turns} turns, ${usage.tokens} tokens${task.budget.turns || task.budget.tokens ? ` of ${[task.budget.turns && `${task.budget.turns} turns`, task.budget.tokens && `${task.budget.tokens} tokens`].filter(Boolean).join(", ")}` : ""}`);
      if (session) out(`session:   ${session.id} (${session.adapter}${session.nativeId ? " " + session.nativeId : ", not named yet"}), owner ${session.owner}, context ${session.contextTokens ?? "unknown"}`);
      if (task.handover) out(`notes:     ${task.handover}`);
      if (task.result) out(`result:    ${task.result}`);
      out(`\ngoal:\n${task.goal}`);
      if (wait?.kind === "decision") (out(""), printDecision(wait, task));
      const queued = messages.filter((m) => m.state === "queued");
      if (queued.length) out(`\nmessages not yet delivered:\n${queued.map((m) => `  ${m.id}  ${m.text}`).join("\n")}`);
      if (children.length) out(`\nchildren:\n${children.map((c) => `  ${c.id}  ${c.state}  ${c.title}`).join("\n")}`);
      if (turns.length) out(`\nturns:\n${turns.map(describeTurn).join("\n")}`);
      return 0;
    }
    case "log": {
      const { turns } = await api.task(needId(first));
      const turn = values.turn ? turns.find((t) => t.seq === Number(values.turn)) : turns.at(-1);
      if (!turn) throw new UsageError("this task has no such turn");
      if (values.follow) for await (const entry of api.followOutput(turn.id)) out(entryText(entry));
      else for (const entry of (await api.output(turn.id)).entries) out(entryText(entry));
      return 0;
    }
    case "message": {
      const { message } = await api.message(needId(first), needText(second, "a message"));
      out(`message ${message.id} queued; it goes into the next turn's brief (take it back with: tjorch task unsend ${message.id})`);
      return 0;
    }
    case "unsend":
      await api.cancelMessage(needId(first, "a message id"));
      out("message cancelled");
      return 0;
    case "answer": {
      const { wait } = await api.task(needId(first));
      if (wait?.kind !== "decision") throw new UsageError("this task has no open decision");
      return answer([`${wait.id}=${needText(second, "an answer")}`]);
    }
    case "resume":
    case "stop":
      await api.taskCommand(needId(first), { command });
      out(command === "stop" ? "stop requested" : "task queued");
      return 0;
    case "urgent":
      await api.taskCommand(needId(first), { command: "urgent", urgent: !values.off });
      out(values.off ? "task is no longer urgent" : "task is urgent: it starts before all others");
      return 0;
    case "reopen":
      await api.taskCommand(needId(first), { command: "reopen", instructions: needText(second, "instructions") });
      out("task reopened");
      return 0;
    default:
      process.stderr.write(`tjorch: unknown command "task ${command}"\n`);
      return 2;
  }
}

/** Answers decisions given as `<id>=<answer>` or `<id>@<revision>=<answer>`. An answer that names an option chooses it; anything else is free text. */
async function answer(pairs: string[]): Promise<number> {
  const api = client();
  const { decisions } = await api.decisions();
  const answers = pairs.map((pair): AnswerInput => {
    const match = /^(\d+)(?:@(\d+))?=([\s\S]+)$/.exec(pair);
    if (!match) throw new UsageError(`cannot read "${pair}"; write <decision id>=<option or text>`);
    const open = decisions.find((d) => d.wait.id === Number(match[1]))?.wait.decision;
    const option = open?.options.find((o) => o.id === match[3] || o.label.toLowerCase() === match[3]!.toLowerCase());
    // Without an explicit revision the answer goes to the decision as it is now.
    return { decision: Number(match[1]), revision: match[2] ? Number(match[2]) : (open?.revision ?? 1), ...(option ? { option: option.id } : { text: match[3]! }) };
  });
  const { results } = await api.answer(answers);
  for (const r of results) {
    out(`decision ${r.decision}: ${{ answered: "answered", already_answered: "was already answered; nothing changed", changed: r.open ? `changed since revision ${answers.find((a) => a.decision === r.decision)!.revision}; look again (tjorch decision list)` : "is no longer open" }[r.result]}`);
  }
  return results.every((r) => r.result === "answered") ? 0 : 1;
}

export async function decisionCommand(command: string, args: string[]): Promise<number> {
  if (inTurn()) throw new UsageError(`${AGENT_ONLY}; decisions are answered by a person`);
  switch (command) {
    case "list": {
      const { decisions } = await client().decisions();
      if (!decisions.length) out("no open decisions");
      decisions.forEach(({ wait, task }, i) => (i && out(""), printDecision(wait, task)));
      return 0;
    }
    case "answer":
      if (!args.length) throw new UsageError("expected one or more <decision id>=<option or text>");
      return answer(args);
    default:
      process.stderr.write(`tjorch: unknown command "decision ${command}"\n`);
      return 2;
  }
}

const describeRun = (r: AutomationRun) =>
  `  ${r.at}  ${r.outcome.padEnd(8)}${r.taskId ? `  task ${r.taskId} (${r.task?.state}), ${r.cost.turns} turns, ${r.cost.tokens} tokens` : ""}${r.outcome === "error" || r.outcome === "skipped" ? `  ${r.output?.split("\n")[0] ?? ""}` : ""}`;

export async function automationCommand(command: string, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      schedule: { type: "string" },
      timezone: { type: "string" },
      agent: { type: "string" },
      workspace: { type: "string" },
      provider: { type: "string" },
      title: { type: "string" },
      goal: { type: "string" },
      probe: { type: "string", multiple: true },
      "no-probe": { type: "boolean" },
      purpose: { type: "string" },
      scope: { type: "string" },
      questions: { type: "string" },
    },
  });
  if (inTurn()) throw new UsageError("automations are managed by a person, not from inside a turn");
  const api = client();
  const id = () => needId(positionals[0], "an automation id");
  // What the options say about an automation; only what was given, so `update` changes nothing else.
  const fields = {
    schedule: values.schedule,
    timezone: values.timezone,
    agent: values.agent,
    provider: values.provider,
    workspace: values.workspace === undefined ? undefined : (values.provider ?? "directory") === "directory" ? resolve(values.workspace) : values.workspace,
    title: values.title,
    probe: values["no-probe"] ? null : values.probe,
    purpose: values.purpose,
    scope: values.scope,
    questionsPerMonth: values.questions === undefined ? undefined : Number(values.questions),
  };
  switch (command) {
    case "new": {
      const { automation } = await api.createAutomation({
        ...fields,
        goal: needText(positionals[0], "a goal"),
        schedule: needText(values.schedule, 'a --schedule such as "0 8 * * 1-5"'),
        agent: values.agent ?? loadConfig().defaultAgent,
        workspace: fields.workspace ?? process.cwd(),
      });
      out(`automation ${automation.id} created: ${automation.title} (${automation.schedule})`);
      return 0;
    }
    case "update": {
      const current = (await api.automation(id())).automation;
      const { automation } = await api.updateAutomation(current.id, { ...fields, goal: values.goal, revision: current.revision });
      out(`automation ${automation.id} updated`);
      return 0;
    }
    case "list": {
      const { automations } = await api.automations();
      if (!automations.length) out("no automations");
      for (const a of automations) out(`${String(a.id).padStart(4)}  ${(a.error ? "broken" : a.enabled ? "on" : "off").padEnd(6)}  ${a.schedule.padEnd(16)}  ${a.title}`);
      return 0;
    }
    case "show": {
      const { automation: a, runs, questionsThisMonth } = await api.automation(id());
      out(`automation ${a.id}: ${a.title}`);
      out(`schedule:  ${a.schedule}${a.timezone ? ` (${a.timezone})` : " (server time)"}, ${a.enabled ? "on" : "off"}`);
      out(`runs in:   ${a.provider === "directory" ? "" : a.provider + ":"}${a.workspace} with ${a.agent}`);
      if (a.purpose) out(`purpose:   ${a.purpose}`);
      out(`probe:     ${a.probe ? a.probe.join(" ") : "none; every run starts an agent"}`);
      out(`may alone: ${a.scope ?? "nothing stated"}`);
      out(`questions: ${questionsThisMonth} this month${a.questionsPerMonth === null ? "" : ` of ${a.questionsPerMonth}; beyond that they are grouped into one per day`}`);
      if (a.error) out(`BROKEN since ${a.error.since}: ${a.error.text}`);
      out(`\ngoal:\n${a.goal}`);
      if (runs.length) out(`\nruns, newest first:\n${runs.map(describeRun).join("\n")}`);
      return 0;
    }
    case "enable":
    case "disable":
      await api.setAutomationEnabled(id(), command === "enable");
      out(`automation ${positionals[0]} ${command}d`);
      return 0;
    case "remove":
      await api.removeAutomation(id());
      out(`automation ${positionals[0]} removed`);
      return 0;
    case "run": {
      const { run } = await api.runAutomation(id());
      out(run.taskId ? `task ${run.taskId} created (${run.outcome})` : `${run.outcome}${run.output ? `: ${run.output}` : ": the probe found nothing, no task was created"}`);
      return run.outcome === "error" ? 1 : 0;
    }
    default:
      process.stderr.write(`tjorch: unknown command "automation ${command}"\n`);
      return 2;
  }
}

/** `tjorch waits`, `tjorch workspaces`, `tjorch status`, `tjorch events`. */
export async function overviewCommand(command: string, args: string[]): Promise<number> {
  if (inTurn()) throw new UsageError(`${AGENT_ONLY}; "${command}" is for a person`);
  const api = client();
  switch (command) {
    case "waits": {
      const { waits } = await api.waits();
      if (!waits.length) out("nothing is waiting");
      for (const w of waits) out(`task${w.tasks.length > 1 ? "s" : ""} ${w.tasks.join(", ")}: ${w.sentence} (since ${w.since})`);
      return 0;
    }
    case "workspaces": {
      const { workspaces, errors } = await api.workspaces();
      for (const w of workspaces) out(`${w.provider.padEnd(10)}  ${w.ref.padEnd(24)}  ${w.title}${w.path && w.path !== w.ref ? `  (${w.path})` : ""}`);
      for (const e of errors) out(`${e.provider}: cannot list — ${e.error}`);
      if (!workspaces.length && !errors.length) out('no workspaces listed; any existing directory works (add `directories = ["/path"]` to config.toml to list some)');
      return 0;
    }
    case "status": {
      const s = await api.status();
      out(`tjorch ${s.version} (API v${s.apiVersion}), running since ${s.startedAt}, ${s.activeTurns} turns running`);
      out(`agents:    ${s.agents.map((a) => `${a.name} (${a.adapter}${a.takeOver ? ", terminal" : ""})`).join(", ") || "(none)"}`);
      out(`providers: ${s.providers.join(", ")}`);
      out(`checks:    ${s.checks.join(", ") || "(none)"}`);
      out(`plugins:   ${s.plugins.join(", ") || "(none)"}`);
      return 0;
    }
    case "events": {
      const { values } = parseArgs({ args, options: { follow: { type: "boolean" }, after: { type: "string" }, task: { type: "string" } } });
      const print = (e: { id: number; at: string; taskId: number | null; kind: string; actor: string; payload: unknown }) => out(`${e.id}  ${e.at}  ${e.taskId === null ? "-" : "task " + e.taskId}  ${e.kind}  ${e.actor}  ${JSON.stringify(e.payload)}`);
      const after = Number(values.after ?? 0);
      if (values.follow) for await (const event of api.followEvents(after)) print(event);
      else for (const event of (await api.events({ after, task: values.task ? Number(values.task) : undefined })).events) print(event);
      return 0;
    }
    default:
      return 2;
  }
}

import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Actor, AnswerInput, AutomationRun, Condition, ContextRef, Decision, Entry, NewTask, RuleResponse, Task, TaskSummary, Turn, Wait, Write } from "@tjorch/client";
import { describeActor } from "@tjorch/core";
import { childTask } from "./agent.js";
import { loadConfig } from "./config.js";
import { client, inTurn, needId, needText, out, parseTime, readArgs, UsageError } from "./context.js";

const AGENT_ONLY = "inside a turn you can save checkpoints (tjorch turn checkpoint), create child tasks (tjorch task new) and end the turn (tjorch turn …)";

/** Options that say where a task's instructions come from and what it writes. */
const PLACE_OPTIONS = {
  context: { type: "string" },
  provider: { type: "string" },
  writes: { type: "string", multiple: true },
  worktree: { type: "boolean" },
  base: { type: "string" },
  "read-only": { type: "boolean" },
} as const;

/** What the place options say; only what was given. */
function readPlace(v: { context?: string; provider?: string; writes?: string[]; worktree?: boolean; base?: string; "read-only"?: boolean }): Pick<Partial<NewTask>, "context" | "writes"> {
  if (v["read-only"] && (v.writes || v.worktree)) throw new UsageError("--read-only does not go together with --writes or --worktree");
  if (v.provider && !v.context) throw new UsageError(`--provider needs --context with a name "${v.provider}" knows`);
  const writes = v["read-only"] ? [] : v.writes || v.worktree || v.base ? (v.writes ?? ["."]).map((directory) => ({ directory: directory === "." ? "." : resolve(directory), worktree: v.worktree, base: v.base })) : undefined;
  return { ...(v.context ? { context: { provider: v.provider, ref: v.provider ? v.context : resolve(v.context) } } : {}), ...(writes ? { writes } : {}) };
}

const describeContext = (c: ContextRef) => (c.provider === "directory" ? c.ref : `${c.provider}:${c.ref}`);
const describeWrites = (writes: Write[]) => writes.map((w) => `${w.directory}${w.worktree ? " (own worktree)" : ""}`).join(", ") || "nothing";

function describeState(task: Task, wait: Wait | null): string {
  if (task.state !== "waiting" || !wait) return task.state + (task.urgent && task.state === "queued" ? " (urgent)" : "");
  return { decision: "needs your decision", person: "needs you", takeover: "taken over", time: "waiting (time)", task: `waiting (task ${wait.forTask})`, children: "waiting (children)", check: `waiting (${wait.check?.name})` }[wait.kind];
}

const describeTurn = (t: Turn) =>
  `${String(t.seq).padStart(3)}  ${t.mode.padEnd(6)}  ${t.exit ?? "running"}${t.ending ? " → " + t.ending.kind : ""}${t.autoResumed ? " (resumed by itself)" : ""}${t.diagnostic ? "  (" + t.diagnostic + ")" : ""}  ${t.usage ? `${t.usage.inputTokens + t.usage.outputTokens} tokens` : "tokens unknown"}`;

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

function printDecision(d: Decision, task: Task): void {
  out(`decision ${d.id} (revision ${d.revision}) · task ${task.id}: ${task.title}${d.group ? ` · group ${d.group}` : ""}${d.state === "open" ? "" : ` · ${d.state}`}`);
  if (d.changed) out(`  CHANGED since it was answered at ${d.changed.answer.at}: ${JSON.stringify(d.changed.evidence)}`);
  if (d.snooze) out(`  put off ${d.snooze.reason}, at the latest until ${d.snooze.until}`);
  out(`  ${d.question}`);
  if (d.done) out(`  done so far:  ${d.done}`);
  if (d.effect) out(`  it starts:    ${d.effect}`);
  if (d.risk) out(`  risk (${d.risk.level}): ${d.risk.text}`);
  if (d.action) out(`  action:       ${d.action.class} ${d.action.targets.join(", ")} (${Object.entries(d.action.facts).map(([k, v]) => `${k}=${v}`).join(", ") || "no facts"})`);
  if (d.ruleNote) out(`  no rule:      ${d.ruleNote}`);
  if (d.rule) out(`  proposed rule: ${d.rule}`);
  for (const o of d.options) out(`    ${o.id}) ${o.label}${o.recommended ? "  (recommended)" : ""}`);
  if (d.answer) out(`  answered by ${describeActor(d.answer.by)}; takes effect at ${d.answer.effectiveAt} (take it back with: tjorch decision take-back ${d.id})`);
}

export async function taskCommand(command: string, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      agent: { type: "string" },
      model: { type: "string" },
      ...PLACE_OPTIONS,
      title: { type: "string" },
      parent: { type: "string" },
      project: { type: "string" },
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
    if (command === "new") return childTask(first, { agent: values.agent, model: values.model, title: values.title, urgent: values.urgent, ...readPlace(values) });
    throw new UsageError(`${AGENT_ONLY}; "task ${command}" is for a person`);
  }
  const api = client();
  switch (command) {
    case "new": {
      const { task } = await api.createTask({
        goal: needText(first, "a goal"),
        agent: values.agent ?? loadConfig().defaultAgent,
        model: values.model,
        context: { ref: process.cwd() },
        ...readPlace(values),
        title: values.title,
        project: values.project,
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
      const { task, wait, decision, turns, children, messages, session, usage } = await api.task(needId(first));
      out(`task ${task.id}: ${task.title}`);
      out(`state:     ${describeState(task, wait)}`);
      out(`agent:     ${task.agent}${task.model ? ` (${task.model})` : ""}   context: ${describeContext(task.context)}   writes: ${describeWrites(task.writes)}`);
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
    case "resume":
    case "stop":
    case "restart":
      await api.taskCommand(needId(first), { command });
      out({ stop: "stop requested", resume: "task queued", restart: "the task starts again with an empty context and its notes" }[command]);
      return 0;
    case "assign": {
      const { task } = await api.taskCommand(needId(first), { command: "assign", agent: values.agent, model: values.model });
      out(`from its next turn on the task runs with ${task.agent}${task.model ? ` (${task.model})` : ""}`);
      return 0;
    }
    case "urgent":
      await api.taskCommand(needId(first), { command: "urgent", urgent: !values.off });
      out(values.off ? "task is no longer urgent" : "task is urgent: it starts before all others");
      return 0;
    case "close":
      await api.taskCommand(needId(first), { command: "close", reason: second });
      out("task closed without a result");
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

/** `<id>@<revision>`, as `decision list` shows it, and what follows after `=`. */
function readRef(text: string, example: string): { decision: number; revision: number; rest: string } {
  const match = /^(\d+)@(\d+)(?:=([\s\S]+))?$/.exec(text);
  if (!match) throw new UsageError(`cannot read "${text}"; write ${example}, with the revision that \`tjorch decision list\` showed`);
  return { decision: Number(match[1]), revision: Number(match[2]), rest: match[3] ?? "" };
}

const RESULTS = { answered: "answered", already_answered: "was already answered; nothing changed" };

/**
 * Sends answers. The revision is the one `decision list` showed: if the question has changed since,
 * the answer is not applied.
 */
async function send(answers: AnswerInput[]): Promise<number> {
  const { results } = await client().answer(answers);
  for (const { decision, result, current } of results) {
    const changed = current.closedAt === null ? `has changed (it is at revision ${current.revision} now); look again with \`tjorch decision list\`` : "is no longer open";
    out(`decision ${decision}: ${result === "changed" ? changed : RESULTS[result]}`);
  }
  const held = results.filter((r) => r.result === "answered" && r.current.state === "held");
  if (held.length) out(`takes effect at ${held[0]!.current.answer!.effectiveAt}; until then: tjorch decision take-back ${held.map((r) => r.decision).join(" ")}`);
  return results.every((r) => r.result === "answered") ? 0 : 1;
}

export async function decisionCommand(command: string, args: string[]): Promise<number> {
  if (inTurn()) throw new UsageError(`${AGENT_ONLY}; decisions are answered by a person`);
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { until: { type: "string" }, "for-task": { type: "string" }, check: { type: "string" }, arg: { type: "string", multiple: true }, reason: { type: "string" } } });
  const api = client();
  const ids = () => (positionals.length ? positionals.map((p) => needId(p, "a decision id")) : [needId(undefined, "one or more decision ids")]);
  switch (command) {
    case "list": {
      const { decisions } = await api.decisions();
      if (!decisions.length) out("no open decisions");
      decisions.forEach(({ decision, task }, i) => (i && out(""), printDecision(decision, task)));
      return 0;
    }
    case "answer": {
      if (!positionals.length) throw new UsageError("expected one or more <decision id>@<revision>=<option or text>");
      const { decisions } = await api.decisions();
      return send(
        positionals.map((pair) => {
          const { decision, revision, rest } = readRef(pair, "<decision id>@<revision>=<option or text>");
          if (!rest) throw new UsageError(`"${pair}" has no answer; write <decision id>@<revision>=<option or text>`);
          // An answer that names an option chooses it; anything else is free text.
          const option = decisions.find((d) => d.decision.id === decision)?.decision.options.find((o) => o.id === rest || o.label.toLowerCase() === rest.toLowerCase());
          return { decision, revision, ...(option ? { option: option.id } : { text: rest }) };
        }),
      );
    }
    case "reject": {
      const { decision, revision } = readRef(positionals[0] ?? "", "<decision id>@<revision>");
      return send([{ decision, revision, reject: true, text: positionals[1] }]);
    }
    case "take-back": {
      const { results } = await api.takeBack(ids());
      for (const r of results) out(`decision ${r.decision}: ${{ taken_back: "answer taken back; the question is open again", not_answered: "has no answer", too_late: "too late, the answer has taken effect" }[r.result]}`);
      return results.every((r) => r.result === "taken_back") ? 0 : 1;
    }
    case "later": {
      const { decisions } = await api.snooze(ids(), {
        until: values.until && parseTime(values.until),
        forTask: values["for-task"] ? needId(values["for-task"]) : undefined,
        check: values.check ? { name: values.check, args: readArgs(values.arg) } : undefined,
        reason: values.reason,
      });
      for (const d of decisions) out(`decision ${d.id}: put off ${d.snooze!.reason}`);
      return 0;
    }
    case "now":
      await api.unsnooze(ids());
      out("back in the list");
      return 0;
    default:
      process.stderr.write(`tjorch: unknown command "decision ${command}"\n`);
      return 2;
  }
}

/** `ci=green`, `files<=10`, `score>=0.9`, `branch=main|next`. */
function readCondition(text: string): [string, Condition] {
  const match = /^([\w.-]+)(<=|>=|=)(.+)$/.exec(text);
  if (!match) throw new UsageError(`cannot read the condition "${text}"; write fact=value, fact=one|other, fact<=number or fact>=number`);
  const [, fact, operator, rest] = match as unknown as [string, string, string, string];
  const values = rest.split("|").map((value) => readArgs([`v=${value}`]).v as string | number);
  return [fact, operator === "<=" ? { atMost: Number(rest) } : operator === ">=" ? { atLeast: Number(rest) } : values.length > 1 ? { oneOf: values } : values[0]!];
}

const describeCondition = ([fact, c]: [string, Condition]) => (typeof c !== "object" ? `${fact}=${c}` : [c.oneOf && `${fact}=${c.oneOf.join("|")}`, c.atLeast !== undefined && `${fact}>=${c.atLeast}`, c.atMost !== undefined && `${fact}<=${c.atMost}`].filter(Boolean).join(" "));

export async function ruleCommand(command: string, args: string[]): Promise<number> {
  if (inTurn()) throw new UsageError("rules are given by a person, not from inside a turn");
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { from: { type: "string" }, class: { type: "string" }, target: { type: "string", multiple: true }, if: { type: "string", multiple: true }, automation: { type: "string" }, project: { type: "string" }, task: { type: "string" }, everywhere: { type: "boolean" }, until: { type: "string" }, uses: { type: "string" }, title: { type: "string" } },
  });
  const api = client();
  const id = () => needId(positionals[0], "a rule id");
  const scoped = values.automation || values.project || values.task || values.everywhere;
  const fields = {
    title: values.title,
    class: values.class,
    targets: values.target,
    conditions: values.if ? Object.fromEntries(values.if.map(readCondition)) : undefined,
    for: scoped ? { automation: values.automation ? needId(values.automation) : null, project: values.project ?? null, task: values.task ? needId(values.task) : null } : undefined,
    expiresAt: values.until ? parseTime(values.until) : undefined,
    maxUses: values.uses ? Number(values.uses) : undefined,
  };
  const print = ({ rule: r, uses }: RuleResponse) => {
    const scope = [r.for.automation !== null && `automation ${r.for.automation}`, r.for.project !== null && `project ${r.for.project}`, r.for.task !== null && `task ${r.for.task} and what is created from it`].filter(Boolean).join(", ") || "everything";
    out(`rule ${r.id} (revision ${r.revision}, ${r.state.replace("_", " ")}): ${r.title}`);
    out(`  allows:  ${r.class} on ${r.targets.join(", ")}${Object.keys(r.conditions).length ? ` if ${Object.entries(r.conditions).map(describeCondition).join(" and ")}` : ""}`);
    out(`  for:     ${scope}, in the name of ${r.person}`);
    out(`  used:    ${r.uses}${r.maxUses ? ` of ${r.maxUses}` : ""} times${r.lastUsedAt ? `, last ${r.lastUsedAt}` : ""}${r.expiresAt ? `; ends ${r.expiresAt}` : ""}`);
    for (const u of uses) out(`    ${u.at}  task ${u.taskId}: ${u.action.targets.join(", ")} (${Object.entries(u.action.facts).map(([k, v]) => `${k}=${v}`).join(", ")})`);
  };
  switch (command) {
    case "new":
      print(await api.createRule({ ...fields, fromDecision: values.from ? needId(values.from, "a decision id") : undefined }));
      return 0;
    case "show":
      print(await api.rule(id()));
      return 0;
    case "update":
      print(await api.updateRule(id(), { ...fields, revision: (await api.rule(id())).rule.revision }));
      return 0;
    case "pause":
    case "activate":
    case "revoke":
      print(await api.ruleCommand(id(), command));
      return 0;
    default:
      process.stderr.write(`tjorch: unknown command "rule ${command}"\n`);
      return 2;
  }
}

const describeRun = (r: AutomationRun) =>
  `  ${r.at}  ${r.outcome.padEnd(8)}${r.reported === null ? "" : `  ${r.reported} reported`}${r.tasks.map((t) => `  task ${t.id} (${t.state})`).join("")}${r.tasks.length ? `  ${r.cost.turns} turns, ${r.cost.tokens} tokens` : ""}${r.output ? `  ${r.output.split("\n")[0]}` : ""}`;

export async function automationCommand(command: string, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      schedule: { type: "string" },
      timezone: { type: "string" },
      agent: { type: "string" },
      ...PLACE_OPTIONS,
      title: { type: "string" },
      project: { type: "string" },
      goal: { type: "string" },
      probe: { type: "string", multiple: true },
      "no-probe": { type: "boolean" },
      purpose: { type: "string" },
      scope: { type: "string" },
      questions: { type: "string" },
      "remind-after": { type: "string" },
      "catch-up": { type: "string" },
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
    ...readPlace(values),
    title: values.title,
    project: values.project,
    probe: values["no-probe"] ? null : values.probe,
    purpose: values.purpose,
    scope: values.scope,
    questionsPerMonth: values.questions === undefined ? undefined : Number(values.questions),
    remindAfterHours: values["remind-after"] === undefined ? undefined : Number(values["remind-after"]),
    catchUpMinutes: values["catch-up"] === undefined ? undefined : Number(values["catch-up"]),
  };
  switch (command) {
    case "new": {
      const { automation } = await api.createAutomation({
        ...fields,
        goal: needText(positionals[0], "a goal"),
        schedule: needText(values.schedule, 'a --schedule such as "0 8 * * 1-5"'),
        agent: values.agent ?? loadConfig().defaultAgent,
        context: fields.context ?? { ref: process.cwd() },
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
      const { automation: a, runs, findings, questionsThisMonth } = await api.automation(id());
      out(`automation ${a.id}: ${a.title}`);
      out(`schedule:  ${a.schedule}${a.timezone ? ` (${a.timezone})` : " (server time)"}, ${a.enabled ? "on" : "off"}`);
      out(`runs in:   ${describeContext(a.context)} with ${a.agent}, writes ${describeWrites(a.writes)}`);
      if (a.purpose) out(`purpose:   ${a.purpose}`);
      out(`probe:     ${a.probe ? a.probe.join(" ") : "none; every run starts an agent"}`);
      out(`may alone: ${a.scope ?? "nothing stated"}`);
      out(`questions: ${questionsThisMonth} this month${a.questionsPerMonth === null ? "" : ` of ${a.questionsPerMonth}; beyond that they are grouped into one per day`}`);
      if (a.error) out(`BROKEN since ${a.error.since}: ${a.error.text}`);
      out(`\ngoal:\n${a.goal}`);
      if (findings.length) out(`\nfindings:\n${findings.map((f) => `  ${f.state.padEnd(8)}${f.key}: ${f.title}${f.taskId ? `  (task ${f.taskId})` : ""}`).join("\n")}`);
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
      out(run.tasks.length ? `created ${run.tasks.map((t) => `task ${t.id}`).join(", ")} (${run.outcome})` : `${run.outcome}: ${run.output ?? `${run.reported} findings reported, none needs a new task`}`);
      if (run.tasks.length && run.output) out(run.output);
      return run.outcome === "error" ? 1 : 0;
    }
    default:
      process.stderr.write(`tjorch: unknown command "automation ${command}"\n`);
      return 2;
  }
}

/** `tjorch waits`, `tjorch contexts`, `tjorch status`, `tjorch events`. */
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
    case "contexts": {
      const { contexts, errors } = await api.contexts();
      for (const c of contexts) out(`${c.provider.padEnd(10)}  ${c.ref.padEnd(24)}  ${c.title}`);
      for (const e of errors) out(`${e.provider}: cannot list — ${e.error}`);
      if (!contexts.length && !errors.length) out('no contexts listed; any existing directory works (add `directories = ["/path"]` to config.toml to list some)');
      return 0;
    }
    case "status": {
      const s = await api.status();
      out(`tjorch ${s.version} (API v${s.apiVersion}), running since ${s.startedAt}, ${s.activeTurns} turns running`);
      if (s.pause) out(`PAUSED by ${describeActor(s.pause.by)} since ${s.pause.at}: ${s.pause.reason}`);
      for (const a of s.accounts) out(`account:   ${a.name}: ${a.running}${a.parallel === null ? "" : ` of ${a.parallel}`} turns running${a.quota ? `, ${Math.round(a.quota.used * 100)} % of the quota used${a.quota.resetAt ? ` until ${a.quota.resetAt}` : ""}` : ""}${a.reserve ? `, ${Math.round(a.reserve * 100)} % kept for you` : ""}`);
      out(`agents:    ${s.agents.map((a) => `${a.name} (${a.adapter}${a.takeOver ? ", terminal" : ""})`).join(", ") || "(none)"}`);
      out(`contexts:  ${s.contexts.join(", ")}`);
      out(`checks:    ${s.checks.join(", ") || "(none)"}`);
      out(`plugins:   ${s.plugins.join(", ") || "(none)"}`);
      return 0;
    }
    case "pause":
      await api.pause(needText(args[0], "the reason"));
      out("paused: running turns go on, no new one starts until `tjorch unpause`");
      return 0;
    case "unpause":
      await api.unpause(args[0]);
      out("turns start again");
      return 0;
    case "events": {
      const { values } = parseArgs({ args, options: { follow: { type: "boolean" }, after: { type: "string" }, task: { type: "string" } } });
      const print = (e: { id: number; at: string; taskId: number | null; kind: string; actor: Actor; payload: unknown }) => out(`${e.id}  ${e.at}  ${e.taskId === null ? "-" : "task " + e.taskId}  ${e.kind}  ${describeActor(e.actor)}  ${JSON.stringify(e.payload)}`);
      const after = values.after === undefined ? undefined : Number(values.after);
      if (values.follow) for await (const event of api.followEvents(after)) print(event);
      else for (const event of (await api.events({ after, task: values.task ? Number(values.task) : undefined })).events) print(event);
      return 0;
    }
    default:
      return 2;
  }
}

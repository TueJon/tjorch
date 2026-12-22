import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Automation, Disposition, Task, Turn, Wait } from "@tjorch/core";
import { operatorToken, serve } from "@tjorch/server";
import { api, ApiError, serverUrl } from "./client.js";
import { dataDir, loadConfig } from "./config.js";

const HELP = `tjorch — run coding agents on tasks

  tjorch serve                                   start the server (API, dispatcher, web UI)
  tjorch open                                    print the link to the web UI

  tjorch task new "<goal>" [--agent <name>] [--workspace <dir>] [--title <text>] [--parent <id>]
  tjorch task list [--state queued|running|waiting|done]
  tjorch task show <id>
  tjorch task log <id> [--turn <seq>]            output of the latest (or given) turn
  tjorch task message <id> "<text>"              tell the agent something; resumes a task waiting for you
  tjorch task answer <id> "<answer>"             answer the open decision
  tjorch task resume <id>                        put a waiting task back in the queue
  tjorch task stop <id>                          stop the running turn
  tjorch task reopen <id> "<instructions>"       continue a finished task

  tjorch automation new "<goal>" --schedule "<cron>" [--agent <name>] [--workspace <dir>] [--title <text>]
  tjorch automation list
  tjorch automation enable|disable|run|remove <id>

Inside a turn (used by the agent):
  tjorch turn next "<handover>"
  tjorch turn ask "<question>" [--option <a> --option <b>]
  tjorch turn wait "<reason>" --until <ISO time> | --for-task <id> | --for-children
  tjorch turn handback "<reason>"
  tjorch turn done "<result>"
`;

export async function main(argv: string[]): Promise<number> {
  try {
    const [group, command, ...rest] = argv;
    if (group === "serve") return await serveCommand();
    if (group === "open") {
      process.stdout.write(`${serverUrl()}/#token=${operatorToken(dataDir())}\n`);
      return 0;
    }
    if (group === "task" && command) return await taskCommand(command, rest);
    if (group === "automation" && command) return await automationCommand(command, rest);
    if (group === "turn" && command) return await turnCommand(command, rest);
    process.stdout.write(HELP);
    return group === undefined || group === "help" || group === "--help" ? 0 : 2;
  } catch (err) {
    if (err instanceof ApiError || (err instanceof Error && "code" in err && String(err.code).startsWith("ERR_PARSE_ARGS"))) {
      process.stderr.write(`tjorch: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
}

async function serveCommand(): Promise<number> {
  const dir = dataDir();
  const config = loadConfig(dir);
  const binDir = resolve(dirname(fileURLToPath(import.meta.url)), "../bin");
  const running = await serve({ dataDir: dir, binDir, ...config });
  process.stdout.write(
    `tjorch is running at ${running.url}\n  data: ${dir}\n  agents: ${Object.keys(config.agents).join(", ") || "(none configured)"}\n  plugins: ${running.plugins.names.join(", ") || "(none)"}\n  web UI: ${running.url}/#token=${running.operatorToken}\n`,
  );
  await new Promise<void>((done) => {
    const shutdown = () => {
      process.stdout.write("stopping running turns…\n");
      running.close().then(done);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  return 0;
}

const needId = (value: string | undefined): number => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new ApiError("expected a task id");
  return id;
};
const needText = (value: string | undefined, what: string): string => {
  if (!value?.trim()) throw new ApiError(`expected ${what}`);
  return value;
};

/** Inside a turn the CLI acts as the agent: it may create child tasks and end its turn, nothing else. */
const inTurn = () => (process.env.TJORCH_TURN && process.env.TJORCH_TOKEN ? { turn: Number(process.env.TJORCH_TURN), token: process.env.TJORCH_TOKEN } : null);

async function taskCommand(command: string, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { agent: { type: "string" }, workspace: { type: "string" }, title: { type: "string" }, parent: { type: "string" }, state: { type: "string" }, turn: { type: "string" } },
  });
  const [first, second] = positionals;
  const out = (text: string) => process.stdout.write(text + "\n");
  const turn = inTurn();
  if (turn && command !== "new") throw new ApiError(`inside a turn you can create child tasks (tjorch task new) and end the turn (tjorch turn …); "task ${command}" is for the human`);
  switch (command) {
    case "new": {
      if (turn) {
        const child = { goal: needText(first, "a goal"), agent: values.agent, workspace: values.workspace ? resolve(values.workspace) : undefined, title: values.title };
        const { task } = await api<{ task: Task }>("POST", "/api/turn/tasks", { ...turn, task: child });
        out(`task ${task.id} created as a child of task ${task.parentId}: ${task.title}`);
        return 0;
      }
      const body = {
        goal: needText(first, "a goal"),
        agent: values.agent ?? loadConfig().defaultAgent,
        workspace: resolve(values.workspace ?? process.cwd()),
        title: values.title,
        parentId: values.parent ? needId(values.parent) : undefined,
      };
      const { task } = await api<{ task: Task }>("POST", "/api/tasks", body);
      out(`task ${task.id} created: ${task.title}`);
      return 0;
    }
    case "list": {
      const { tasks } = await api<{ tasks: Array<Task & { wait: Wait | null }> }>("GET", `/api/tasks${values.state ? `?state=${values.state}` : ""}`);
      if (!tasks.length) out("no tasks");
      for (const t of tasks) out(`${String(t.id).padStart(4)}  ${describeState(t, t.wait).padEnd(22)}  ${t.title}`);
      return 0;
    }
    case "show": {
      const { task, wait, turns, children } = await api<{ task: Task; wait: Wait | null; turns: Turn[]; children: Task[] }>("GET", `/api/tasks/${needId(first)}`);
      out(`task ${task.id}: ${task.title}`);
      out(`state:     ${describeState(task, wait)}`);
      out(`agent:     ${task.agent}   workspace: ${task.workspace}`);
      if (task.parentId) out(`parent:    task ${task.parentId}`);
      if (wait) out(`waiting:   ${wait.kind === "decision" ? `decision — ${wait.decision?.question}${wait.decision?.options.length ? ` [${wait.decision.options.map((o) => o.label).join(" | ")}]` : ""}` : wait.reason}`);
      if (task.handover) out(`handover:  ${task.handover}`);
      if (task.result) out(`result:    ${task.result}`);
      out(`\ngoal:\n${task.goal}`);
      if (children.length) out(`\nchildren:\n${children.map((c) => `  ${c.id}  ${c.state}  ${c.title}`).join("\n")}`);
      if (turns.length) out(`\nturns:\n${turns.map((t) => `  ${t.seq}  ${t.exit ?? "running"}${t.disposition ? " → " + t.disposition.kind : ""}${t.diagnostic ? "  (" + t.diagnostic + ")" : ""}`).join("\n")}`);
      return 0;
    }
    case "log": {
      const { turns } = await api<{ turns: Turn[] }>("GET", `/api/tasks/${needId(first)}`);
      const turn = values.turn ? turns.find((t) => t.seq === Number(values.turn)) : turns.at(-1);
      if (!turn) throw new ApiError("this task has no such turn");
      process.stdout.write(await api<string>("GET", `/api/turns/${turn.id}/log`, undefined, true));
      return 0;
    }
    case "message":
      await api("POST", `/api/tasks/${needId(first)}/message`, { text: needText(second, "a message") });
      out("message recorded");
      return 0;
    case "answer": {
      const id = needId(first);
      const { wait } = await api<{ wait: Wait | null }>("GET", `/api/tasks/${id}`);
      if (wait?.kind !== "decision") throw new ApiError("this task has no open decision");
      await api("POST", `/api/tasks/${id}/answer`, { waitId: wait.id, answer: needText(second, "an answer") });
      out("answer recorded");
      return 0;
    }
    case "resume":
    case "stop":
      await api("POST", `/api/tasks/${needId(first)}/${command}`, {});
      out(command === "stop" ? "stop requested" : "task queued");
      return 0;
    case "reopen":
      await api("POST", `/api/tasks/${needId(first)}/reopen`, { instructions: needText(second, "instructions") });
      out("task reopened");
      return 0;
    default:
      process.stderr.write(`tjorch: unknown command "task ${command}"\n`);
      return 2;
  }
}

async function automationCommand(command: string, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { schedule: { type: "string" }, agent: { type: "string" }, workspace: { type: "string" }, title: { type: "string" } },
  });
  const out = (text: string) => process.stdout.write(text + "\n");
  if (inTurn()) throw new ApiError("automations are managed by the human, not from inside a turn");
  switch (command) {
    case "new": {
      const body = {
        goal: needText(positionals[0], "a goal"),
        schedule: needText(values.schedule, 'a --schedule such as "0 8 * * 1-5"'),
        agent: values.agent ?? loadConfig().defaultAgent,
        workspace: resolve(values.workspace ?? process.cwd()),
        title: values.title,
      };
      const { automation } = await api<{ automation: Automation }>("POST", "/api/automations", body);
      out(`automation ${automation.id} created: ${automation.title} (${automation.schedule})`);
      return 0;
    }
    case "list": {
      const { automations } = await api<{ automations: Automation[] }>("GET", "/api/automations");
      if (!automations.length) out("no automations");
      for (const a of automations) out(`${String(a.id).padStart(4)}  ${(a.enabled ? "on" : "off").padEnd(3)}  ${a.schedule.padEnd(16)}  ${a.title}`);
      return 0;
    }
    case "enable":
    case "disable":
    case "remove":
      await api("POST", `/api/automations/${needId(positionals[0])}/${command}`, {});
      out(`automation ${positionals[0]} ${command}d`);
      return 0;
    case "run": {
      const { task } = await api<{ task: Task }>("POST", `/api/automations/${needId(positionals[0])}/run`, {});
      out(`task ${task.id} created: ${task.title}`);
      return 0;
    }
    default:
      process.stderr.write(`tjorch: unknown command "automation ${command}"\n`);
      return 2;
  }
}

function describeState(task: Task, wait: Wait | null): string {
  if (task.state !== "waiting" || !wait) return task.state;
  return { decision: "needs your decision", human: "needs you", takeover: "taken over", time: "waiting (time)", task: `waiting (task ${wait.forTask})`, children: "waiting (children)", check: `waiting (${wait.check?.name})` }[wait.kind];
}

async function turnCommand(command: string, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { option: { type: "string", multiple: true }, recommend: { type: "string" }, until: { type: "string" }, "for-task": { type: "string" }, "for-children": { type: "boolean" } },
  });
  const scope = inTurn();
  if (!scope) throw new ApiError("`tjorch turn …` only works inside a turn started by tjorch");
  const text = needText(positionals[0], "a text argument");
  let disposition: Disposition;
  switch (command) {
    case "next":
      disposition = { kind: "next", handover: text };
      break;
    case "ask":
      disposition = {
        kind: "ask",
        decision: { question: text, options: [...(values.recommend ? [{ label: values.recommend, recommended: true }] : []), ...(values.option ?? []).map((label) => ({ label }))] },
      };
      break;
    case "wait":
      disposition = {
        kind: "wait",
        reason: text,
        until: values.until ? new Date(values.until).toISOString() : undefined,
        forTask: values["for-task"] ? needId(values["for-task"]) : undefined,
        forChildren: values["for-children"] || undefined,
      };
      break;
    case "handback":
      disposition = { kind: "handback", reason: text };
      break;
    case "done":
      disposition = { kind: "done", result: text };
      break;
    default:
      process.stderr.write(`tjorch: unknown command "turn ${command}"\n`);
      return 2;
  }
  await api("POST", "/api/turn/disposition", { ...scope, disposition });
  process.stdout.write(`recorded: ${command}. End your turn now.\n`);
  return 0;
}

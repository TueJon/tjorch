import { parseArgs } from "node:util";
import type { AutomationRun } from "@tjorch/client";
import { loadConfig } from "./config.js";
import { client, inTurn, needId, needText, out, UsageError } from "./context.js";
import { PLACE_OPTIONS, readPlace } from "./place.js";
import { describeContext, describeWrites } from "./print.js";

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
      const { items } = await api.automations({ limit: 200 });
      if (!items.length) out("no automations");
      for (const a of items) out(`${String(a.id).padStart(4)}  ${(a.error ? "broken" : a.enabled ? "on" : "off").padEnd(6)}  ${a.schedule.padEnd(16)}  ${a.title}`);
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
      if (runs.items.length) out(`\nruns, newest first:\n${runs.items.map(describeRun).join("\n")}`);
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

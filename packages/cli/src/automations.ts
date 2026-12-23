import type { Automation, AutomationDetail, AutomationRun } from "@tjorch/client";
import { client, serverUrl, inTurn, needCount, needId, needText, out, readOptions, UsageError } from "./context.js";
import { PLACE_NAMES, PLACE_OPTIONS, readPlace } from "./place.js";
import { describeWrites } from "./print.js";

const describeRun = (r: AutomationRun) =>
  `  ${r.at}  ${r.outcome.padEnd(8)}${r.missedBefore ? `  ${r.missedBefore} missed before` : ""}${r.reported === null ? "" : `  ${r.reported} reported`}${r.tasks.map((t) => `  task ${t.id} (${t.state})`).join("")}${r.tasks.length ? `  ${r.cost.turns} turns, ${r.cost.tokens} tokens` : ""}${r.output ? `  ${r.output.split("\n")[0]}` : ""}`;

/** The event of a plugin, or a word for its own webhook. */
const describeTrigger = (a: Automation) => ({ manual: "by hand", schedule: `${a.schedule}${a.timezone ? ` (${a.timezone})` : ""}`, event: a.event ? `event ${a.event}` : "webhook" })[a.trigger];

/** Said once, when a webhook is made. */
function showWebhook({ automation: a, secret }: AutomationDetail): void {
  if (!secret) return;
  out(`webhook:   POST ${new URL(a.webhook!, serverUrl()).href}`);
  out(`secret:    ${secret}`);
  out("           shown only now; send it as `Authorization: Bearer <secret>`, or sign the body with it as GitHub does (X-Hub-Signature-256).");
  out("           Every event needs a key of its own in Idempotency-Key, Webhook-Id or X-GitHub-Delivery.");
}

const FIELDS = ["schedule", "event", "webhook", "manual", "timezone", "agent", ...PLACE_NAMES, "title", "project", "probe", "purpose", "scope", "remind-after", "catch-up"] as const;

export async function automationCommand(command: string, args: string[]): Promise<number> {
  const { values, positionals } = readOptions(
    "automation",
    command,
    args,
    {
      schedule: { type: "string" },
      event: { type: "string" },
      webhook: { type: "boolean" },
      manual: { type: "boolean" },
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

      "remind-after": { type: "string" },
      "catch-up": { type: "string" },
    },
    { new: [1, ...FIELDS], update: [1, "goal", "no-probe", ...FIELDS], list: [0], show: [1], enable: [1], disable: [1], run: [1], duplicate: [1], secret: [1], remove: [1] },
  );
  if (inTurn()) throw new UsageError("automations are managed by a person, not from inside a turn");
  const api = client();
  const id = () => needId(positionals[0], "an automation id");
  if ([values.schedule, values.event, values.webhook, values.manual].filter(Boolean).length > 1) throw new UsageError("an automation is started by one of --schedule, --event, --webhook or --manual");
  // What the options say about an automation; only what was given, so `update` changes nothing else.
  const fields = {
    trigger: values.webhook ? ("event" as const) : values.manual ? ("manual" as const) : undefined,
    schedule: values.schedule,
    event: values.event,
    timezone: values.timezone,
    agent: values.agent,
    ...readPlace(values),
    title: values.title,
    project: values.project,
    probe: values["no-probe"] ? null : values.probe,
    purpose: values.purpose,
    scope: values.scope,

    remindAfterHours: needCount(values["remind-after"], "remind-after"),
    catchUpMinutes: needCount(values["catch-up"], "catch-up"),
  };
  switch (command) {
    case "new": {
      const made = await api.createAutomation({
        ...fields,
        goal: needText(positionals[0], "a goal"),

        writes: fields.writes ?? [{ directory: process.cwd() }],
      });
      out(`automation ${made.automation.id} created: ${made.automation.title} (${describeTrigger(made.automation)})`);
      showWebhook(made);
      return 0;
    }
    case "update": {
      const current = (await api.automation(id())).automation;
      const updated = await api.updateAutomation(current.id, { ...fields, goal: values.goal, revision: current.revision });
      out(`automation ${updated.automation.id} updated`);
      showWebhook(updated);
      return 0;
    }
    case "duplicate": {
      const copy = await api.duplicateAutomation(id());
      out(`automation ${copy.automation.id} created, switched off: ${copy.automation.title}; change it with \`automation update\` and switch it on with \`automation enable\``);
      showWebhook(copy);
      return 0;
    }
    case "secret":
      showWebhook(await api.renewSecret(id()));
      return 0;
    case "list": {
      const { items } = await api.automations({ limit: 200 });
      if (!items.length) out("no automations");
      for (const a of items) out(`${String(a.id).padStart(4)}  ${(a.error ? "broken" : a.enabled ? "on" : "off").padEnd(6)}  ${describeTrigger(a).padEnd(16)}  ${a.title}`);
      return 0;
    }
    case "show": {
      const { automation: a, runs, findings, questionsThisMonth } = await api.automation(id());
      out(`automation ${a.id}: ${a.title}`);
      out(`started:   ${describeTrigger(a)}${a.webhook ? ` at ${a.webhook}` : ""}, ${a.removedAt ? `deleted on ${a.removedAt}` : a.enabled ? "on" : "off"}`);
      out(`runs in:   the space ${a.space}${a.docks.length ? ` with the docks ${a.docks.join(", ")}` : ""}, with ${a.agent}, writes ${describeWrites(a.writes)}`);
      if (a.purpose) out(`purpose:   ${a.purpose}`);
      out(`probe:     ${a.probe ? a.probe.join(" ") : "none; every run starts an agent"}`);
      out(`may alone: ${a.scope ?? "nothing stated"}`);
      out(`questions: ${questionsThisMonth} this month`);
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
      out(`automation ${positionals[0]} deleted; its runs and tasks can still be read`);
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

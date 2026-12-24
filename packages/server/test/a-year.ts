import type { EndTurn } from "@tjorch/client";
import { person, type Automations, type Engine } from "@tjorch/core";
import { endWith } from "../../core/test/helpers.js";

export const DONE = 5000;
export const OPEN = 100;
export const TURNS = 500_000;

/**
 * Fills an empty server with a year of work of `jo`: 5,000 finished tasks, 100 open ones, half of them with a
 * question and half of them queued, 500,000 turns and a million events.
 */
export function fillWithAYear(engine: Engine, automations: Automations, agent: string, cwd: string): void {
  const jo = person("jo");
  const automation = automations.create({ schedule: "0 0 1 1 *", goal: "watch the sites", agent, writes: [] }, jo);
  const ask: EndTurn = { kind: "ask", notes: "n", decision: { title: "Deploy version 2 of the shop?", background: "Why now.", options: [{ label: "Yes", effect: "It happens.", recommended: true }, { label: "No", effect: "It happens." }], evidence: { reasoning: "r".repeat(5000) } } };
  engine.tx(() => {
    for (let i = 1; i <= DONE + OPEN; i++) {
      const task = engine.createTask({ goal: `Task ${i}: repair the ${["invoice", "login", "backup", "search"][i % 4]} of site ${i}\n${"Details of the work. ".repeat(40)}`, agent, writes: [], project: `p${i % 12}`, automationId: i % 3 ? undefined : automation.id }, jo);
      engine.references.link(task.id, { kind: "pull_request", id: `acme/web#${i >> 1}`, state: "open" }, jo);
      const claim = engine.claim(task.id, { adapter: "generic", account: agent, cwd })!;
      endWith(engine, claim.turn.id, i % 2 ? ask : { kind: "done", result: `Repaired.\n${"r".repeat(800)}` });
      engine.endTurn(claim.turn.id, { exit: "ok", usage: { inputTokens: 9000, cachedTokens: 0, outputTokens: 100, contextTokens: 9100 } });
      const decision = engine.activeDecision(task.id);
      if (decision && i <= DONE) engine.decisions.answer([{ decision: decision.id, revision: 1, reject: true }], jo);
      if (!decision && i > DONE) engine.reopen(task.id, "once more", jo);
    }
    // The rest of the year directly, or this would take as long as the year's writing.
    const perTask = Math.ceil(TURNS / (DONE + OPEN));
    engine.run(
      `with recursive n(i) as (select 2 union all select i + 1 from n where i <= ?)
       insert into turns (task_id, seq, agent, runner_id, account, run, started_at, ended_at, exit, input_tokens, output_tokens)
       select t.id, n.i, ?, ?, ?, t.id || '-' || n.i, strftime('%Y-%m-%dT%H:%M:%fZ', t.created_at, '-' || (t.id * 1440 * 360 / ${DONE + OPEN} + n.i * 10) || ' minutes'), t.created_at, 'ok', 9000, 100 from tasks t join n on n.i <= ?`,
      perTask, agent, engine.firstRunner(), agent, perTask,
    );
    engine.run("insert into events (task_id, turn_id, actor, kind, payload, at) select task_id, id, 'tjorch:', 'turn.started', '{}', started_at from turns union all select task_id, id, 'tjorch:', 'turn.ended', '{}', ended_at from turns");
  });
  engine.db.exec("analyze");
}

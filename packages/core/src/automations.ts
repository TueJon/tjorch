import { cronMatches, parseCron } from "./cron.js";
import type { Engine } from "./engine.js";
import { rowToAutomation, type Row } from "./rows.js";
import { CommandError, type Automation, type NewAutomation, type Task } from "./types.js";

/** Schedules that create ordinary tasks. */
export class Automations {
  constructor(private readonly engine: Engine, private readonly now: () => Date = () => new Date()) {}

  create(input: NewAutomation): Automation {
    try {
      parseCron(input.schedule);
    } catch (err) {
      throw new CommandError("invalid_input", (err as Error).message);
    }
    if (!input.goal?.trim()) throw new CommandError("invalid_input", "goal must not be empty");
    const title = input.title?.trim() || input.goal.trim().split("\n")[0]!.slice(0, 80);
    const res = this.engine.db
      .prepare("insert into automations (title, schedule, goal, agent, provider, workspace, created_at) values (?, ?, ?, ?, ?, ?, ?)")
      .run(title, input.schedule.trim(), input.goal, input.agent, input.provider ?? "directory", input.workspace, this.engine.stamp());
    return this.get(Number(res.lastInsertRowid));
  }

  get(id: number): Automation {
    const row = this.engine.db.prepare("select * from automations where id = ?").get(id) as Row | undefined;
    if (!row) throw new CommandError("not_found", `automation ${id} does not exist`);
    return rowToAutomation(row);
  }

  list(): Automation[] {
    return (this.engine.db.prepare("select * from automations order by id").all() as Row[]).map(rowToAutomation);
  }

  setEnabled(id: number, enabled: boolean): Automation {
    this.get(id);
    this.engine.db.prepare("update automations set enabled = ?, revision = revision + 1 where id = ?").run(enabled ? 1 : 0, id);
    return this.get(id);
  }

  remove(id: number): void {
    this.get(id);
    this.engine.db.prepare("delete from automations where id = ?").run(id);
  }

  /** Creates a task from the automation right now, outside its schedule. */
  run(id: number, actor = "local"): Task {
    const a = this.get(id);
    return this.engine.createTask({ title: a.title, goal: a.goal, agent: a.agent, provider: a.provider, workspace: a.workspace, automationId: a.id, createdBy: `${actor} via automation ${a.id}` });
  }

  /**
   * Creates one task for every enabled automation whose schedule matches the current minute.
   * A minute is served once, also across restarts. Minutes the server was not running are skipped.
   */
  runDue(): Task[] {
    const now = this.now();
    const slot = now.toISOString().slice(0, 16);
    return this.engine.tx(() => {
      const created: Task[] = [];
      for (const a of this.list()) {
        if (!a.enabled || a.lastSlot === slot || !cronMatches(a.schedule, now)) continue;
        this.engine.db.prepare("update automations set last_slot = ? where id = ?").run(slot, a.id);
        created.push(this.engine.createTask({ title: a.title, goal: a.goal, agent: a.agent, provider: a.provider, workspace: a.workspace, automationId: a.id, createdBy: `automation ${a.id}` }));
      }
      return created;
    });
  }
}

import type { Decisions } from "./decisions.js";
import type { Engine } from "./engine.js";
import { rowToWait } from "./rows.js";
import type { Attachment, DockInfo, LeftBehind, Message, Space, Task, TaskState, TextLimits, Turn, Wait } from "./types.js";

/** Everything a brief is rendered from. Stored state only. */
export interface BriefData {
  task: Pick<Task, "id" | "title" | "goal" | "notes" | "dock" | "docks">;
  turn: Pick<Turn, "seq" | "mode" | "reminder">;
  previous: Turn | null;
  /** Waits that ended since the last brief, oldest first, with what became of the question asked. */
  waits: Array<Wait & { outcome: ReturnType<Decisions["outcome"]> }>;
  /** State of the tasks those waits were about. Of one that a person has moved to another space nothing else is known here. */
  awaited: Array<{ id: number; state: TaskState; here: Pick<Task, "title" | "result" | "closed"> | null }>;
  messages: Message[];
  /** Files the agent has not been told of: all of them for a fresh one, otherwise those of the new messages. */
  files: Array<{ id: number; messageId: number | null; name: string; path: string }>;
  /** True when the previous turn's ending was set aside because a message had arrived unseen. */
  superseded: boolean;
  /** True when the machine has begun anew since the previous turn: it is another one, or was brought back from a copy. */
  replaced: boolean;
  /** Other machines it has worked on since a turn last ended as it should, and what it left there. */
  moved: Array<{ machine: string; left: LeftBehind[] }>;
  /** What the previous turn chose while the server could not be reached, and why it could not have it. */
  refused: ReturnType<Engine["refusedEnding"]>;
  /** What an automation's task may do without asking. */
  scope: string | null;
  space: Space;
  /** What the installation and the space say to every agent, as far as they say something. */
  instructions: string[];
  texts: TextLimits;
  /** The docks the task has besides the one it starts in. */
  docks: DockInfo[];
  now: string;
}

/** Collects what an agent is told at the start of a turn. */
export class Briefs {
  constructor(private readonly engine: Engine) {}

  /** That of a turn. */
  of(turnId: number): BriefData {
    const turn = this.engine.getTurn(turnId);
    const task = this.engine.getTask(turn.taskId);
    const previous = this.engine.turnBefore(task.id, turn.seq);
    // Like messages, a wake reason counts as delivered only once a turn that got it ended cleanly.
    const briefed = this.engine.one("select coalesce(max(brief_wait), 0) m from turns where task_id = ? and seq < ? and exit = 'ok'", task.id, turn.seq)!.m as number;
    const waits = this.engine.all("select * from waits where task_id = ? and id > ? and closed_at is not null order by id", task.id, briefed).map(rowToWait);
    const awaited = waits.flatMap((w) => (w.kind === "children" ? this.engine.listTasks({ parentId: task.id }).reverse() : w.kind === "task" && w.forTask !== null ? [this.engine.getTask(w.forTask)] : []));
    const messages = this.engine.listMessages(task.id).filter((m) => m.turnId === turnId);
    const files = this.engine.attachments.of(task.id).filter((a) => turn.mode === "fresh" || messages.some((m) => m.id === a.messageId));
    return {
      task,
      turn,
      files: this.filesOf(files),
      previous,
      waits: waits.map((w) => ({ ...w, outcome: this.engine.decisions.outcome(w) })),
      awaited: awaited.map((t) => ({ id: t.id, state: t.state, here: t.space === task.space ? t : null })),
      messages,
      superseded: previous !== null && this.engine.one("select superseded from turns where id = ?", previous.id)!.superseded === 1,
      replaced: this.isReplaced(task, previous),
      moved: this.movedFrom(task, turn.seq),
      refused: previous !== null && turn.reminder ? this.engine.refusedEnding(previous.id) : null,
      scope: this.scopeOf(task),
      ...this.surroundings(this.engine.spaces.get(task.space), task.docks),
    };
  }

  private surroundings(space: Space, docks: string[]): Pick<BriefData, "space" | "instructions" | "texts" | "docks" | "now"> {
    return { space, instructions: [null, space.id].map((id) => this.engine.instructions.get(id).text).filter(Boolean), texts: this.engine.texts, docks: docks.flatMap((id) => this.engine.machines.dock(this.engine.runnerOf(space.id), id) ?? []), now: this.engine.stamp() };
  }

  /** What an agent would be told that starts now with an empty context, on a task or on a new one of a space. */
  preview(of: { task: number } | { space: string }): BriefData {
    const nothing = { previous: null, waits: [], awaited: [], messages: [], files: [], superseded: false, replaced: false, moved: [], refused: null, scope: null };
    if ("space" in of) {
      const space = this.engine.spaces.get(of.space);
      const docks = this.engine.spaces.reach(space, undefined);
      return { ...nothing, task: { id: 0, title: "<title>", goal: "<goal>", notes: null, dock: space.dock, docks }, turn: { seq: 1, mode: "fresh", reminder: false }, ...this.surroundings(space, docks) };
    }
    const task = this.engine.getTask(of.task);
    const last = this.engine.turnBefore(task.id);
    const seq = (this.engine.lastTurn(task.id)?.seq ?? 0) + 1;
    return {
      ...nothing,
      task,
      turn: { seq, mode: "fresh", reminder: false },
      replaced: this.isReplaced(task, last),
      moved: this.movedFrom(task, seq),
      previous: last && { ...last, exit: "ok" }, // how it ends is not known yet
      messages: this.engine.listMessages(task.id).filter((m) => m.state === "queued"),
      files: this.filesOf(this.engine.attachments.of(task.id)),
      scope: this.scopeOf(task),
      ...this.surroundings(this.engine.spaces.get(task.space), task.docks),
    };
  }

  private isReplaced(task: Task, since: Turn | null): boolean {
    return since !== null && this.engine.one("select 1 from turns t join runners r on r.id = t.runner_id where t.id = ? and r.id = ? and r.replaced_at >= t.ended_at", since.id, this.engine.runnerOf(task.space)) !== undefined;
  }

  /** Said until a turn on the new machine has ended as it should: from then on its notes are of there. */
  private movedFrom(task: Task, seq: number): BriefData["moved"] {
    const { engine } = this;
    const last = engine.one("select max(seq) as seq from turns where task_id = ? and seq < ? and exit = 'ok'", task.id, seq)!.seq as number | null;
    return engine
      .all("select distinct r.id, r.name from turns t join runners r on r.id = t.runner_id where t.task_id = ? and t.seq >= ? and t.seq < ? and t.unstarted = 0 and r.id != ? order by r.name", task.id, last ?? 0, seq, engine.runnerOf(task.space))
      .map(({ id, name }) => ({
        machine: name as string,
        left: engine.all("select directory, branch, uncommitted, unpushed from left_behind where task_id = ? and runner_id = ? order by directory", task.id, id as string) as unknown as LeftBehind[],
      }));
  }

  private filesOf(attachments: Attachment[]): BriefData["files"] {
    return attachments.map((a) => ({ id: a.id, messageId: a.messageId, name: a.name, path: this.engine.attachments.path(a) }));
  }

  private scopeOf({ automationId }: Task): string | null {
    return automationId === null ? null : ((this.engine.one("select scope from automations where id = ? and removed_at is null", automationId)?.scope as string | null | undefined) ?? null);
  }
}

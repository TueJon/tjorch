import { randomUUID } from "node:crypto";
import { TJORCH } from "./actors.js";
import type { Engine } from "./engine.js";
import { OVER, type RunRecord } from "./protocol.js";
import type { Runners } from "./runners.js";
import { CommandError } from "./types.js";

/** Where the terminal of a session runs, and its name there. */
export interface TerminalRun {
  runner: string;
  run: string;
}

const HANDED_BACK = "the session was handed back";

/**
 * The terminals of sessions a person has taken over, at the runners. There is one per session, from the moment somebody
 * opens it until its runner says that nothing of it is left. It goes on whoever looks, and whether the runner can be reached
 * or not. Handing the session back orders its end; as long as it has not come, no turn of the task starts.
 */
export class Terminals {
  constructor(private readonly engine: Engine, private readonly runners: Runners) {
    runners.keep({
      open: (runner) => engine.all("select run, stop_at from terminals where runner_id = ?", runner).map(({ run, stop_at }) => ({ run: run as string, stop: stop_at === null ? null : { exit: "stopped", why: HANDED_BACK } })),
      take: (runner, record) => this.hear(runner, record),
      giveUp: (_, run, why) => this.over(run, why),
      lost: (runner) => engine.all("select run from terminals where runner_id = ?", runner).forEach(({ run }) => this.over(run as string, "its runner was declared lost")),
    });
    engine.onEvent(({ kind, taskId }) => {
      if (kind !== "session.handed_back") return;
      for (const { runner_id, run } of engine.all("select t.runner_id, run from terminals t join sessions s on s.id = t.session_id where s.task_id = ? and stop_at is not null", taskId)) {
        runners.stop(runner_id as string, run as string, { exit: "stopped", why: HANDED_BACK });
      }
    });
  }

  /** The terminal of a session, a new one if there is none. Only a session that is taken over has one. */
  open(sessionId: number): TerminalRun {
    const { engine } = this;
    let order = () => {};
    const terminal = engine.tx((): TerminalRun => {
      const session = engine.getSession(sessionId);
      const task = engine.getTask(session.taskId);
      const there = engine.one("select runner_id, run, stop_at from terminals where session_id = ?", sessionId);
      if (engine.currentSession(task.id)?.id !== sessionId || engine.activeWait(task.id)?.kind !== "takeover") throw new CommandError("invalid_state", "take the session over before opening its terminal");
      if (there && there.stop_at !== null) throw new CommandError("busy", "the last terminal of this session has not ended yet; try again in a moment");
      if (there) return { runner: there.runner_id as string, run: there.run as string };
      const runner = engine.one("select runner_id from sessions where id = ?", sessionId)!.runner_id as string;
      if (!this.runners.ready().has(runner)) throw this.runners.away(runner) ?? new CommandError("busy", "the runner of this session cannot start anything now; try again in a moment");
      const { nativeId, account } = session;
      if (!nativeId) throw new CommandError("invalid_state", `the session of task ${task.id} cannot be opened in a terminal`);
      engine.spaces.check(task);
      const run = randomUUID();
      engine.run("insert into terminals (run, session_id, runner_id) values (?, ?, ?)", run, sessionId, runner);
      // It belongs to the agent that worked in it, even if the task has gone to another one meanwhile. If it has not, a model
      // changed since the last turn counts here too, as it would for the next turn, which then goes on in this session.
      const agent = engine.agentOfSession(session);
      const model = agent === task.agent ? (task.model ?? engine.machines.agent(runner, agent)?.model ?? null) : session.model;
      engine.run("update sessions set model = ?, last_used_at = ? where id = ?", model, engine.stamp(), sessionId);
      order = () => this.runners.start(runner, { type: "start", purpose: "terminal", run, ...engine.placeOf(task), agent, account, model, resume: nativeId, session: sessionId });
      return { runner, run };
    });
    order();
    return terminal;
  }

  private hear(runner: string, { run, phase, left, outcome }: RunRecord): boolean {
    if (!this.engine.one("select 1 from terminals where run = ? and runner_id = ?", run, runner)) return false;
    if (phase === "unknown") this.over(run, "its runner knows nothing of it");
    else if (OVER.includes(phase)) this.over(run, outcome?.failure?.kind === "restart" ? "its runner stopped" : (outcome?.diagnostic ?? null));
    else this.engine.run("update terminals set left = ? where run = ?", left, run);
    return true;
  }

  private over(run: string, why: string | null): void {
    const { engine } = this;
    const terminal = engine.one("select s.id, s.task_id from terminals t join sessions s on s.id = t.session_id where run = ?", run);
    if (!terminal) return;
    engine.run("delete from terminals where run = ?", run);
    engine.emit(terminal.task_id as number, null, TJORCH, "session.terminal_ended", { sessionId: terminal.id, why });
  }
}

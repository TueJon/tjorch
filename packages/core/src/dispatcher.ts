import { join } from "node:path";
import type { Engine } from "./engine.js";
import { killLeftovers, runTurn, type AgentConfig, type RunContext } from "./runner.js";

export interface DispatcherOptions {
  agents: Record<string, AgentConfig>;
  /** How many turns may run at the same time. Default 2. */
  maxParallel?: number;
  /** Where turn logs are written: `<dataDir>/turns/<turnId>.log`. */
  dataDir: string;
  url: string;
  binDir?: string;
  env?: Record<string, string>;
  tickMs?: number;
  run?: Pick<RunContext, "pollMs" | "killGraceMs">;
}

/** Starts queued tasks, first in first out, up to `maxParallel`, and wakes due waits. */
export class Dispatcher {
  private running = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private stopping = false;

  constructor(private readonly engine: Engine, private readonly options: DispatcherOptions) {}

  /** Cleans up after a previous process, then starts ticking. */
  start(): void {
    killLeftovers(this.engine.openTurnProcesses());
    this.engine.recover();
    this.timer = setInterval(() => this.tick(), this.options.tickMs ?? 1000);
    this.tick();
  }

  tick(): void {
    if (this.stopping) return;
    this.engine.tick();
    this.engine.runDueAutomations();
    while (this.running.size < (this.options.maxParallel ?? 2)) {
      const claim = this.engine.claimNext();
      if (!claim) return;
      const agent = this.options.agents[claim.task.agent];
      if (!agent) {
        this.engine.endTurn(claim.turn.id, { exit: "failed", diagnostic: `no agent named "${claim.task.agent}" is configured` });
        continue;
      }
      const run = runTurn(this.engine, claim, agent, {
        url: this.options.url,
        binDir: this.options.binDir,
        env: this.options.env,
        logFile: turnLogFile(this.options.dataDir, claim.turn.id),
        ...this.options.run,
      }).finally(() => {
        this.running.delete(run);
        this.tick();
      });
      this.running.add(run);
    }
  }

  /** Stops claiming new work and asks every running turn to stop; resolves when all are gone. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    for (const task of this.engine.listTasks({ state: "running" })) this.engine.stop(task.id, "tjorch");
    await Promise.all(this.running);
  }

  get activeTurns(): number {
    return this.running.size;
  }
}

export function turnLogFile(dataDir: string, turnId: number): string {
  return join(dataDir, "turns", `${turnId}.log`);
}

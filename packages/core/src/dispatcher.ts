import { join } from "node:path";
import { Automations } from "./automations.js";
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
  private busy = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private stopping = false;

  constructor(private readonly engine: Engine, private readonly options: DispatcherOptions) {}

  /** Cleans up after a previous process, then starts ticking. */
  start(): void {
    killLeftovers(this.engine.leftoverProcesses());
    this.engine.recover();
    this.timer = setInterval(() => this.tick(), this.options.tickMs ?? 1000);
    this.tick();
  }

  tick(): void {
    if (this.stopping) return;
    this.engine.tick();
    new Automations(this.engine).runDue();
    for (const task of this.engine.queue()) {
      if (this.running.size >= (this.options.maxParallel ?? 2)) return;
      if (this.busy.has(task.workspace)) continue;
      const agent = this.options.agents[task.agent];
      if (!agent) {
        this.engine.failStart(task.id, `no agent named "${task.agent}" is configured`);
        continue;
      }
      const claim = this.engine.claim(task.id, { adapter: "generic", cwd: task.workspace });
      if (!claim) continue;
      this.busy.add(task.workspace);
      const run = runTurn(this.engine, claim, agent, {
        url: this.options.url,
        binDir: this.options.binDir,
        env: this.options.env,
        logFile: turnLogFile(this.options.dataDir, claim.turn.id),
        ...this.options.run,
      }).finally(() => {
        this.running.delete(run);
        this.busy.delete(task.workspace);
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

import type { CheckProvider } from "@tjorch/plugin-api";
import type { Engine } from "./engine.js";

export interface ChecksOptions {
  /** Seconds between polls of a check that names no interval. Default 30. */
  intervalSeconds?: number;
  now?: () => number;
}

/**
 * Polls the conditions tasks wait on, so that waiting costs no agent turn. Each distinct check and
 * arguments is polled once, however many tasks hang on it, and never twice at the same time.
 */
export class Checks {
  private providers = new Map<string, CheckProvider>();
  private nextAt = new Map<string, number>();
  private inFlight = new Map<string, Promise<void>>();
  private readonly now: () => number;

  constructor(private readonly engine: Engine, private readonly options: ChecksOptions = {}) {
    this.now = options.now ?? Date.now;
    engine.checkExists = (name) => this.providers.has(name);
  }

  register(name: string, provider: CheckProvider): void {
    if (this.providers.has(name)) throw new Error(`the check "${name}" is already provided`);
    this.providers.set(name, provider);
  }

  names(): string[] {
    return [...this.providers.keys()].sort();
  }

  /** Something happened that may have changed the check: poll it now. */
  signal(name: string): void {
    for (const key of this.nextAt.keys()) if (key.startsWith(`check:${name}:`)) this.nextAt.delete(key);
    this.poll();
  }

  /** Starts the polls that are due. Returns at once; the results are stored when they arrive. */
  poll(): void {
    const open = this.engine.openChecks();
    const keys = new Set(open.map((o) => o.key));
    for (const key of this.nextAt.keys()) if (!keys.has(key)) this.nextAt.delete(key);
    for (const { key, check, waits } of open) {
      if (this.inFlight.has(key) || this.now() < (this.nextAt.get(key) ?? 0)) continue;
      const provider = this.providers.get(check.name);
      const interval = (provider?.intervalSeconds ?? this.options.intervalSeconds ?? 30) * 1000;
      // A check whose plugin is gone is recorded as such; the wait's deadline still brings the task back.
      const result = provider ? Promise.resolve().then(() => provider.poll(check.args)) : Promise.reject(new Error(`no plugin provides the check "${check.name}"`));
      const done = result
        .then(
          (r) => this.engine.recordCheck(check, waits, { done: r?.done === true, evidence: r?.evidence }),
          (err) => this.engine.recordCheck(check, waits, { done: false, error: err instanceof Error ? err.message : String(err) }),
        )
        .catch(() => {}) // the database refused the write; the next poll tries again
        .then(() => {
          this.inFlight.delete(key);
          this.nextAt.set(key, this.now() + interval);
        });
      this.inFlight.set(key, done);
    }
  }

  /** Resolves when no poll is running. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.all(this.inFlight.values());
  }
}

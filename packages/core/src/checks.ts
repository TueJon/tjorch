import type { CheckProvider } from "@tjorch/plugin-api";
import type { Engine } from "./engine.js";
import { within } from "./patience.js";
import { covers } from "./spaces.js";
import type { CheckRef } from "./types.js";
import { canonical, checkKey } from "./waits.js";

export interface ChecksOptions {
  /** Seconds between polls of a check that names no interval. Default 30. */
  intervalSeconds?: number;
  /** A poll that takes longer has failed. Default 60. */
  timeoutSeconds?: number;
  now?: () => number;
}

export interface CheckResult {
  done: boolean;
  evidence?: unknown;
  error?: string;
}

/** Something that hangs on a check, and what to do with a result. */
interface Asked {
  key: string;
  check: CheckRef;
  /** Where the answer goes. */
  space: string;
  store(result: CheckResult): void;
}

/**
 * Looks up the conditions tasks and people wait for, and the premises of answers, so that waiting
 * costs no agent turn. Each distinct check and arguments is polled once, however many hang on it,
 * and never twice at the same time. The answer reaches only the spaces that may ask, which is looked
 * at again with every answer: what was allowed when a wait began may not be any more.
 */
export class Checks {
  private providers = new Map<string, CheckProvider>();
  private nextAt = new Map<string, number>();
  private inFlight = new Map<string, Promise<void>>();
  /** Conditions signalled while their poll was running; it may have looked before the change. */
  private signalled = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly engine: Engine, private readonly options: ChecksOptions = {}) {
    this.now = options.now ?? Date.now;
    engine.checkProblem = (check, space) => this.problem(check, space);
  }

  /** Returns the function that takes it away again. */
  register(name: string, provider: CheckProvider): () => void {
    if (this.providers.has(name)) throw new Error(`the check "${name}" is already provided`);
    const { spaces } = provider;
    if (spaces !== "*" && !Array.isArray(spaces) && typeof spaces !== "function") throw new Error(`the check "${name}" does not say whose tasks may ask it: give it \`spaces\`, a list of ids, "*" for all, or a function that says so for the arguments`);
    this.providers.set(name, provider);
    return () => void this.providers.delete(name);
  }

  /** Why tasks of a space cannot ask a check, as a sentence for whoever asks; null if they can. */
  problem({ name, args }: CheckRef, space: string): string | null {
    const provider = this.providers.get(name);
    if (!provider) return `no plugin provides a check named "${name}"`;
    try {
      provider.validate?.(args);
      if (covers(typeof provider.spaces === "function" ? provider.spaces(args) : provider.spaces, space)) return null;
    } catch (err) {
      return `the check "${name}" does not take this: ${err instanceof Error ? err.message : String(err)}`;
    }
    return `tasks of the space "${space}" may not ask the check "${name}" about this; whoever runs the server can allow it in the settings of the plugin`;
  }

  names(): string[] {
    return [...this.providers.keys()].sort();
  }

  /**
   * Something happened that may have changed a check: poll it now, or again when the running poll
   * ends. `args` narrows it to the waits whose arguments contain these. With a `result` nothing is
   * polled: whoever signals already knows.
   */
  signal(name: string, args: Record<string, unknown> = {}, result?: CheckResult): void {
    const meant = this.asked().filter(({ check }) => check.name === name && Object.entries(args).every(([key, value]) => canonical(check.args[key]) === canonical(value)));
    for (const asked of meant) {
      if (result) this.store(asked, result);
      else {
        this.nextAt.delete(asked.key);
        if (this.inFlight.has(asked.key)) this.signalled.add(asked.key);
      }
    }
    this.poll();
  }

  /** Starts the polls that are due. Returns at once; the results are stored when they arrive. Never throws. */
  poll(): void {
    const open = new Map<string, Asked[]>();
    for (const asked of this.asked()) open.set(asked.key, [...(open.get(asked.key) ?? []), asked]);
    for (const key of this.nextAt.keys()) if (!open.has(key)) this.nextAt.delete(key);
    for (const [key, asked] of open) {
      const { check } = asked[0]!;
      if (this.inFlight.has(key) || this.now() < (this.nextAt.get(key) ?? 0)) continue;
      const interval = (this.providers.get(check.name)?.intervalSeconds ?? this.options.intervalSeconds ?? 30) * 1000;
      const done = this.look(check, asked.map((a) => a.space))
        .then((result) => asked.forEach((a) => this.store(a, result)))
        .then(() => {
          this.inFlight.delete(key);
          if (this.signalled.delete(key)) setImmediate(() => this.poll());
          else this.nextAt.set(key, this.now() + interval);
        });
      this.inFlight.set(key, done);
    }
  }

  private asked(): Asked[] {
    try {
      const waited = this.engine.openChecks().map((open): Asked => ({ key: open.key, check: open.check, space: open.space, store: (r) => void this.engine.recordCheck(open, r) }));
      const premises = this.engine.decisions.duePremises().map((p): Asked => ({ key: `${checkKey(p.check)} for decision ${p.decision}@${p.revision}`, check: p.check, space: p.space, store: (r) => this.engine.decisions.recordPremise(p, r) }));
      return [...waited, ...premises];
    } catch (err) {
      try {
        this.engine.mend(err);
      } catch {
        // the database does not answer now
      }
      return []; // the next tick asks again
    }
  }

  private store(asked: Asked, result: CheckResult): void {
    try {
      // A check whose plugin is gone is recorded as such; the wait's deadline still brings the task back.
      const problem = this.problem(asked.check, asked.space);
      asked.store(problem === null ? result : { done: false, error: problem });
    } catch {
      // the database refused the write; the next poll tries again
    }
  }

  /** Asks the plugin, if there is anybody who may. */
  private async look(check: CheckRef, spaces: string[]): Promise<CheckResult> {
    if (spaces.every((space) => this.problem(check, space) !== null)) return { done: false };
    try {
      const result = await within(this.providers.get(check.name)!.poll(check.args), (this.options.timeoutSeconds ?? 60) * 1000, `the check "${check.name}"`);
      return { done: result?.done === true, evidence: result?.evidence };
    } catch (err) {
      return { done: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Resolves when no poll is running. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.all(this.inFlight.values());
  }
}

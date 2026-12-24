import type { Engine } from "./engine.js";
import type { AgentThere, MachineRecord } from "./protocol.js";
import { CommandError, type DockInfo } from "./types.js";

/** What a runner has said of its machine. */
export type Machine = Omit<MachineRecord, "kind">;

/**
 * The machines as their runners described them last. The server looks at none of them itself, so this also answers while a
 * runner is away; whether it is there is what `Runners` knows.
 */
export class Machines {
  /** It is asked for with every task in the queue; a description is parsed once. */
  private readonly read = new Map<string, { text: string; machine: Machine }>();

  constructor(private readonly engine: Engine) {}

  says(runner: string, machine: Machine): void {
    this.engine.run("update runners set machine = ? where id = ?", JSON.stringify(machine), runner);
  }

  /** Null for a runner that has never been there. */
  of(runner: string): Machine | null {
    const text = this.engine.one("select machine from runners where id = ?", runner)?.machine as string | null | undefined;
    if (!text) return null;
    const known = this.read.get(runner);
    if (known?.text === text) return known.machine;
    const machine = JSON.parse(text) as Machine;
    this.read.set(runner, { text, machine });
    return machine;
  }

  /** Every machine there is something known of, the one that was first in front. */
  all(): Array<{ runner: string; machine: Machine }> {
    return this.engine.all("select id from runners order by rowid").flatMap(({ id }) => {
      const machine = this.of(id as string);
      return machine ? [{ runner: id as string, machine }] : [];
    });
  }

  agent(runner: string, name: string): AgentThere | null {
    return this.of(runner)?.agents.find((agent) => agent.name === name) ?? null;
  }

  dock(runner: string, id: string): DockInfo | null {
    return this.of(runner)?.docks.find((dock) => dock.id === id) ?? null;
  }

  /** For what cannot be decided without knowing the machine. */
  known(runner: string): Machine {
    const machine = this.of(runner);
    if (!machine) throw new CommandError("invalid_state", "nothing is known of the machine with the agents; its runner has not been connected so far, or was revoked");
    return machine;
  }

  /** Refuses an agent that is not configured there, and a model for one that cannot be told which to use. */
  checkAgent(runner: string, name: string, model: string | null = null): void {
    const { agents } = this.known(runner);
    const agent = agents.find((a) => a.name === name);
    if (!agent) throw new CommandError("invalid_input", `no agent named "${name}"; configured: ${agents.map((a) => a.name).join(", ") || "none"}`);
    if (model && !agent.models) throw new CommandError("invalid_input", `the agent "${name}" cannot be told which model to use`);
    if (model?.startsWith("-")) throw new CommandError("invalid_input", `no model is named "${model}"; it would be an option of the agent's program`);
  }
}

import type { StatusRunner, Task, TjorchClient } from "@tjorch/client";
import { out } from "./context.js";

const since = ({ seenAt }: StatusRunner): string => (seenAt ? `since ${seenAt}` : "so far");

/** "workshop", or "workshop, not connected since …", for whoever wonders why nothing happens there. */
export const describeMachine = (runner: StatusRunner): string => (runner.connected ? runner.name : `${runner.name}, ${runner.revokedAt ? "revoked" : `not connected ${since(runner)}`}`);

/**
 * Names the machine a thing is on, by its space or its runner, with `before` in front: " on workshop".
 * As long as there is only one machine, nothing is said.
 */
export const machineNames = (runners: StatusRunner[], before = " on ") => (at: string): string => (runners.length > 1 ? before + (runners.find(({ id, spaces }) => id === at || spaces.includes(at))?.name ?? "a machine without spaces") : "");

/** Whatever a person says about a task counts at once. What an agent makes of it waits for its machine, and that has to be said. */
export async function sayIfAway(api: TjorchClient, tasks: Array<Pick<Task, "space" | "state">>): Promise<void> {
  const open = tasks.filter(({ state }) => state !== "done" && state !== "closed");
  if (!open.length) return;
  for (const runner of (await api.status()).runners) {
    const there = open.filter(({ space }) => runner.spaces.includes(space));
    if (runner.connected || !there.length) continue;
    if (runner.revokedAt) {
      out(`The machine ${runner.name} was revoked and does not come back. ${there.length > 1 ? "The tasks go on" : "The task goes on"} when the space is on another one: tjorch space update ${there[0]!.space} --runner <runner>`);
      continue;
    }
    out(`The machine ${runner.name} has not been connected ${since(runner)}. ${there.some(({ state }) => state === "running") ? "The agent there hears of it" : there.length > 1 ? "The tasks go on" : "The task goes on"} when it is back.`);
  }
}

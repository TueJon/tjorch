import type { Actor } from "./types.js";

/** tjorch itself: what the server does without anybody asking. */
export const TJORCH: Actor = { kind: "tjorch", id: "" };
export const person = (id: string): Actor => ({ kind: "person", id });
export const service = (id: string): Actor => ({ kind: "service", id });
export const byRule = (id: number): Actor => ({ kind: "rule", id: String(id) });
/** The agent working on a task. */
export const agentOf = (taskId: number): Actor => ({ kind: "agent", id: String(taskId) });

/** How an actor is stored: `person:jo`. */
export const actorText = (actor: Actor): string => `${actor.kind}:${actor.id}`;

export function actorOf(text: string): Actor {
  const at = text.indexOf(":");
  return { kind: text.slice(0, at) as Actor["kind"], id: text.slice(at + 1) };
}

/** An actor in a sentence. Only a person is ever called by a bare name. */
export function describeActor(actor: Actor): string {
  switch (actor.kind) {
    case "person":
      return actor.id;
    case "agent":
      return `the agent of task ${actor.id}`;
    case "tjorch":
      return "tjorch";
    default:
      return `${actor.kind} ${actor.id}`;
  }
}

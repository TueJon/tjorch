import type { ErrorCode } from "@tjorch/client";

export type * from "@tjorch/client";

/** Thrown for a command that is not valid in the task's current state. */
export class CommandError extends Error {
  constructor(public readonly code: ErrorCode, message: string) {
    super(message);
    this.name = "CommandError";
  }
}

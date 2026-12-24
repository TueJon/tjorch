import type { ErrorCode } from "@tjorch/client";

export type * from "@tjorch/client";

/** Thrown for a command that is not valid in the task's current state. */
export class CommandError extends Error {
  constructor(public readonly code: ErrorCode, message: string) {
    super(message);
    this.name = "CommandError";
  }
}

/** The status that says each of them over HTTP. */
export const STATUS: Record<ErrorCode, number> = { invalid_input: 400, unauthorized: 401, forbidden: 403, not_found: 404, invalid_state: 409, conflict: 409, cursor_ahead: 409, unfinished_children: 409, away: 409, storage_full: 507, busy: 503, unreachable: 503 };

/** What the other side says went wrong. A code this version does not know is that of a newer one, or nonsense: the message counts then. */
export const failureOf = ({ code, message }: { code: string | null; message: string }): Error =>
  code !== null && Object.hasOwn(STATUS, code) ? new CommandError(code as ErrorCode, message) : new Error(message);

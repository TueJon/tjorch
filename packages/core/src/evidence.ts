import { blank } from "./store.js";
import { CommandError, type Evidence, type EvidenceInput } from "./types.js";

const MAX_BYTES = 400_000;

/** Checks what an agent hands in to back its question. A shape no client could show is refused, not stored. */
export function normalizeEvidence(input: EvidenceInput): Evidence {
  const fail = (message: string): never => {
    throw new CommandError("invalid_input", `evidence: ${message}`);
  };
  const list = <T>(value: T[] | undefined, what: string): T[] => (value === undefined ? [] : Array.isArray(value) ? value : fail(`${what} must be a list`));
  const text = (value: unknown, what: string): string => (typeof value === "string" && !blank(value) ? value.trim() : fail(`${what} must be a text`));
  const optional = (value: unknown, what: string): string | null => (value === undefined || value === null || value === "" ? null : text(value, what));
  const evidence: Evidence = {
    reasoning: optional(input.reasoning, "reasoning"),
    checks: list(input.checks, "checks").map((c) => {
      if (!["ok", "failed", "running", "unknown"].includes(c?.state)) fail('the state of a check is "ok", "failed", "running" or "unknown"');
      return { name: text(c.name, "the name of a check"), state: c.state, note: optional(c.note, "the note of a check") };
    }),
    comparison: input.comparison
      ? {
          title: text(input.comparison.title, "the title of the comparison"),
          columns: list(input.comparison.columns, "comparison.columns").map(String),
          rows: list(input.comparison.rows, "comparison.rows").map((row) => {
            if (!Array.isArray(row) || row.length !== input.comparison!.columns.length) fail("every row of the comparison needs one cell per column");
            return row.map(String);
          }),
        }
      : null,
    files: list(input.files, "files").map((f) => ({ path: text(f?.path, "the path of a file"), added: Number(f.added ?? 0) || 0, removed: Number(f.removed ?? 0) || 0, diff: typeof f.diff === "string" && f.diff ? f.diff : null })),
    attachments: list(input.attachments, "attachments").map(Number),
  };
  if (Buffer.byteLength(JSON.stringify(evidence)) > MAX_BYTES) fail(`it is larger than ${MAX_BYTES / 1000} KB; attach large files instead`);
  return evidence;
}

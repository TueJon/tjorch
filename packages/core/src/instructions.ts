import { actorOf, actorText } from "./actors.js";
import type { Engine } from "./engine.js";
import { page, type PageRequest } from "./lists.js";
import type { Row } from "./rows.js";
import { CommandError, type Actor, type InstructionsText, type Page } from "./types.js";

const NOTHING: InstructionsText = { text: "", revision: 0, by: null, at: null };

/**
 * What tjorch itself tells every agent, besides the protocol, the task and the dock: a text of the
 * installation, and one of the space. Only people change them, and every version is kept. `space` is
 * null for the installation.
 */
export class Instructions {
  constructor(private readonly engine: Engine) {}

  get(space: string | null): InstructionsText {
    const row = this.engine.one("select * from instructions where space_id is ? order by revision desc limit 1", space);
    return row ? toText(row) : NOTHING;
  }

  /** Earlier versions and the present one, newest first. */
  versions(space: string | null, request: PageRequest = {}): Page<InstructionsText> {
    return page(this.engine, { select: "select * from instructions", where: [["space_id is ?", space]], order: ["revision"], row: toText }, request);
  }

  /** `revision` is the one the edit is based on; 0 where there was no text yet. An empty text says nothing any more. */
  save(space: string | null, input: { text: string; revision: number }, by: Actor): InstructionsText {
    const { engine } = this;
    if (by.kind !== "person") throw new CommandError("forbidden", "only a person can change the instructions");
    if (space === null && by.id !== engine.operator) throw new CommandError("forbidden", `the instructions of the installation hold for everybody; only ${engine.operator}, who runs it, can change them`);
    if (typeof input.text !== "string") throw new CommandError("invalid_input", "text must be the instructions");
    const text = input.text.trim();
    const [length, limit] = [[...text].length, engine.texts.instructions];
    if (length > limit) throw new CommandError("invalid_input", `the instructions have ${length} characters, ${length - limit} too many: at most ${limit}. Every agent reads them each time it starts; what only some tasks need belongs into a dock`);
    return engine.tx(() => {
      if (space !== null) engine.spaces.seenBy(by, space);
      const current = this.get(space);
      if (input.revision !== current.revision) throw new CommandError("conflict", `the instructions were changed meanwhile (they are at revision ${current.revision}); load them again`);
      if (text === current.text) return current;
      engine.run("insert into instructions (space_id, revision, text, actor, at) values (?, ?, ?, ?, ?)", space, current.revision + 1, text, actorText(by), engine.stamp());
      engine.emit(null, null, by, "instructions.changed", { ...(space === null ? {} : { space }), revision: current.revision + 1 });
      return this.get(space);
    });
  }

  /** Goes back to an earlier version, by saving its text once more. */
  restore(space: string | null, input: { version: number; revision: number }, by: Actor): InstructionsText {
    const row = this.engine.one("select * from instructions where space_id is ? and revision = ?", space, Number(input.version));
    if (!row) throw new CommandError("not_found", `there is no version ${input.version} of these instructions`);
    return this.save(space, { text: row.text as string, revision: input.revision }, by);
  }
}

const toText = (r: Row): InstructionsText => ({ text: r.text as string, revision: r.revision as number, by: actorOf(r.actor as string), at: r.at as string });

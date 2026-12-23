import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InstructionsPart, InstructionsText } from "@tjorch/client";
import { describeActor } from "@tjorch/core";
import { client, inTurn, needCount, needId, needText, out, readOptions, UsageError } from "./context.js";

const whose = ({ revision, by, at }: InstructionsText) => (by ? `revision ${revision}, by ${describeActor(by)} at ${at}` : "nothing written yet, revision 0");

/** What tjorch itself tells every agent. People change it; an agent has read it already. */
export async function instructionsCommand(command: string, args: string[]): Promise<number> {
  if (inTurn()) throw new UsageError("instructions are written by a person, not from inside a turn");
  const { values, positionals } = readOptions(
    "instructions",
    command,
    args,
    { space: { type: "string" }, task: { type: "string" }, revision: { type: "string" } },
    { show: [0, "space"], brief: [0, "space", "task"], edit: [1, "space"], save: [2, "space", "revision"], versions: [1, "space"], restore: [2, "space"] },
  );
  const api = client();
  const { space } = values;
  const part = (): InstructionsPart => {
    const [named] = positionals;
    if (named !== "installation" && named !== "space") throw new UsageError('say which instructions: "installation" or "space"');
    return named;
  };
  const said = ({ revision }: InstructionsText) => out(`saved as revision ${revision}; agents that start from now on get it`);
  switch (command) {
    case "show": {
      const { space: id, parts, brief } = await api.instructions({ space });
      out(`# Protocol, part of tjorch (${parts.protocol.bytes} bytes)\n\n${parts.protocol.text}\n`);
      out(`# Installation (${parts.installation.bytes} bytes, ${whose(parts.installation)})\n\n${parts.installation.text}\n`);
      out(`# Space ${id} (${parts.space.bytes} bytes, ${whose(parts.space)})\n\n${parts.space.text}\n`);
      out(`A brief here has ${brief.bytes} bytes and what the task adds: tjorch instructions brief`);
      return 0;
    }
    case "brief": {
      if (space !== undefined && values.task !== undefined) throw new UsageError("name a space or a task, not both");
      const { brief } = await api.instructions({ space, task: values.task === undefined ? undefined : needId(values.task) });
      out(brief.text);
      process.stderr.write(`\n${brief.bytes} bytes\n`);
      return 0;
    }
    case "edit": {
      const which = part();
      const editor = process.env.VISUAL || process.env.EDITOR;
      if (!editor) throw new UsageError("set VISUAL or EDITOR to your editor, or use `tjorch instructions save`");
      const { parts } = await api.instructions({ space });
      const dir = mkdtempSync(join(tmpdir(), "tjorch-edit-"));
      const file = join(dir, `${which}.md`);
      writeFileSync(file, parts[which].text ? `${parts[which].text}\n` : "", { mode: 0o600 });
      // The setting may have arguments, as in "code --wait".
      const { status } = spawnSync("/bin/sh", ["-c", `${editor} "$1"`, "sh", file], { stdio: "inherit" });
      if (status !== 0) throw new UsageError(`the editor ended with ${status}; nothing was saved. Your text is in ${file}`);
      const text = readFileSync(file, "utf8");
      if (text.trim() === parts[which].text) out("nothing is different");
      else {
        const { instructions } = await api.saveInstructions(which, { space, text, revision: parts[which].revision }).catch((err: Error) => {
          process.stderr.write(`Your text is in ${file}\n`);
          throw err;
        });
        said(instructions);
      }
      rmSync(dir, { recursive: true });
      return 0;
    }
    case "save": {
      const revision = needCount(values.revision, "revision");
      if (revision === undefined) throw new UsageError("--revision says which version the text is based on; `tjorch instructions show` has it, and it is 0 where there is none");
      said((await api.saveInstructions(part(), { space, text: readFileSync(needText(positionals[1], "a file"), "utf8"), revision })).instructions);
      return 0;
    }
    case "versions": {
      const which = part();
      for await (const v of api.all((q) => api.instructionsVersions(which, { ...q, space }))) out(`## ${whose(v)}\n\n${v.text}\n`);
      return 0;
    }
    case "restore": {
      const which = part();
      const { parts } = await api.instructions({ space });
      said((await api.restoreInstructions(which, { space, version: needId(positionals[1], "a version"), revision: parts[which].revision })).instructions);
      return 0;
    }
    default:
      process.stderr.write(`tjorch: unknown command "instructions ${command}"\n`);
      return 2;
  }
}

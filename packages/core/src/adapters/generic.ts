import { NO_USAGE, plain, type AgentAdapter } from "./types.js";

/**
 * Any CLI that can run a shell command. The brief goes to stdin, or replaces `{prompt}` in an
 * argument (never put `{prompt}` into the text of a shell command: the brief would be read as shell
 * code). Nothing is read from the output: every line is kept as text. There is no session, so
 * every turn starts fresh and there is nothing a person could take over.
 */
export const genericAdapter: AgentAdapter = {
  id: "generic",
  headless(config, brief) {
    const args = config.args ?? [];
    const inArgs = args.some((a) => a.includes("{prompt}"));
    // A function as replacement: the brief goes in as it is, also where it contains "$&" or "$1".
    return { args: args.map((a) => a.replaceAll("{prompt}", () => brief)), stdin: inArgs ? null : brief };
  },
  parser: () => ({ nativeId: null, line: plain, finish: () => ({ usage: NO_USAGE }) }),
};

import { NO_USAGE, plain, type AgentAdapter } from "./types.js";

/**
 * Any CLI that can run a shell command. The brief goes to stdin, or replaces `{prompt}` in an
 * argument. Nothing is read from the output: every line is kept as text. There is no session, so
 * every turn starts fresh and there is nothing a person could take over.
 */
export const genericAdapter: AgentAdapter = {
  id: "generic",
  headless(config, brief) {
    const args = config.args ?? [];
    const inArgs = args.some((a) => a.includes("{prompt}"));
    return { args: args.map((a) => a.replaceAll("{prompt}", brief)), stdin: inArgs ? null : brief };
  },
  parser: () => ({ nativeId: null, line: plain, finish: () => ({ usage: NO_USAGE }) }),
};

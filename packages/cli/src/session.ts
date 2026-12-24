import type { Session, TerminalClientMessage, TerminalServerMessage, TjorchClient } from "@tjorch/client";
import { sayIfAway } from "./away.js";
import { client, inTurn, needId, needText, out, readOptions, UsageError } from "./context.js";

const DETACH = "\x1d"; // Ctrl-]

async function sessionOf(api: TjorchClient, taskId: number): Promise<Session> {
  const { session } = await api.task(taskId);
  if (!session) throw new UsageError(`task ${taskId} has not run yet, so there is no session`);
  return session;
}

export async function sessionCommand(command: string, args: string[]): Promise<number> {
  const { values, positionals } = readOptions("session", command, args, { now: { type: "boolean" } }, { takeover: [1, "now"], attach: [1], handback: [2] });
  if (inTurn()) throw new UsageError("sessions are taken over by a person, not from inside a turn");
  const api = client();
  const taskId = needId(positionals[0]);
  const session = await sessionOf(api, taskId);
  switch (command) {
    case "takeover": {
      const { task, wait } = await api.takeOver(session.id, values.now ? "now" : "after_turn");
      out(wait?.kind === "takeover" ? `session taken over. Open it with: tjorch session attach ${task.id}` : `the take-over happens when the running turn ends${values.now ? "; it was asked to stop" : ""}. Then: tjorch session attach ${task.id}`);
      await sayIfAway(api, [task]);
      return 0;
    }
    case "handback": {
      const { task } = await api.handBack(session.id, needText(positionals[1], "a note that says what you did and what comes next"));
      out("session handed back; the agent continues with your note");
      await sayIfAway(api, [task]);
      return 0;
    }
    case "attach":
      return attach(api, session.id, taskId);
    default:
      process.stderr.write(`tjorch: unknown command "session ${command}"\n`);
      return 2;
  }
}

/**
 * Connects this terminal to the session's terminal on the server. Leaving (Ctrl-], or a lost
 * connection) ends nothing: the CLI keeps running there, and the agent stays stopped until
 * `tjorch session handback`.
 */
function attach(api: TjorchClient, sessionId: number, taskId: number): Promise<number> {
  return new Promise((resolve) => {
    let left = false; // by whoever sits here, or because the program ended
    const { url, protocols } = api.terminal(sessionId);
    const socket = new WebSocket(url, protocols);
    const send = (message: TerminalClientMessage) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));
    const resize = () => send({ type: "resize", cols: process.stdout.columns ?? 120, rows: process.stdout.rows ?? 40 });
    const onInput = (data: Buffer) => {
      const text = data.toString("utf8");
      if (text === DETACH) return (left = true), socket.close();
      send({ type: "input", data: text });
    };
    const leave = (code: number, message: string) => {
      process.stdin.off("data", onInput);
      process.stdout.off("resize", resize);
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stderr.write(`\n${message}\n`);
      resolve(code);
    };
    socket.addEventListener("open", () => {
      if (process.stdin.isTTY) process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on("data", onInput);
      process.stdout.on("resize", resize);
    });
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as TerminalServerMessage;
      if (message.type === "hello") {
        process.stdout.write(message.replay);
        // This terminal becomes the one that types, and the server's terminal takes its size.
        if (!message.controller) send({ type: "control" });
        resize();
      } else if (message.type === "control" && message.controller) resize();
      else if (message.type === "output") process.stdout.write(message.data);
      else if (message.type === "exit") (left = true), socket.close();
    });
    socket.addEventListener("close", ({ reason }) => (left ? leave(0, `detached. The agent stays stopped until: tjorch session handback ${taskId} "<note>"`) : leave(1, `tjorch: ${reason || `the connection was lost. The program goes on; come back with: tjorch session attach ${taskId}`}`)));
    socket.addEventListener("error", () => {});
  });
}

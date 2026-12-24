// A server and machines that have never been paired with it, which connect by hand.
import { Accounts, AgentCalls, newKey, Pairing, PROTOCOL, Runners, signed, type End, type NewRunner, type ToRunner } from "@tjorch/core";
import { jo, setup } from "./helpers.js";

export const HOSTS = ["tjorch.example.com", "127.0.0.1:7420"];
export const MINUTE = 60_000;

/** A server without a runner of its own, unless `builtIn`. */
export function server({ builtIn = false } = {}) {
  const world = setup();
  const { engine } = world;
  const calls = new AgentCalls(engine, { full: () => null, log: () => {} });
  const runners = new Runners(engine, new Accounts(engine), calls, () => {});
  const pairing = new Pairing(engine, runners, builtIn);
  const invite = (what: { name?: string; replaces?: string } = {}) => pairing.invite(what, jo).code;
  /** A machine with tables of its own, which has never been paired. */
  const machine = (id: string, more: Partial<NewRunner> = {}) => {
    const key = newKey();
    const itself: NewRunner = { id, key: key.public, name: null, host: `${id}.local`, rev: 0, boots: [], ...more };
    /** Connects as it says it is, signs for `host`, and gives the answer of the server with the line itself. */
    const connect = async ({ runner = id, host = HOSTS[0]!, by = key, boot = "boot", rev = 0, boots = [] as NewRunner["boots"], ahead = 0 } = {}) => {
      const sent: ToRunner[] = [];
      const closed: string[] = [];
      let on: Parameters<End<ToRunner>["open"]>[0];
      runners.accept({ send: (message) => void sent.push(message), close: (why) => void (closed.push(why), on.closed(why)), open: (listeners) => void (on = listeners) }, HOSTS);
      const { nonce } = sent[0] as { nonce: string };
      const say = (frame: object) => (on.message(JSON.stringify(frame)), new Promise((resolve) => setImmediate(resolve)));
      await say({ type: "hello", protocol: PROTOCOL, build: "1.2.3", runner, signature: signed(by, { host, nonce, runner }), boot, now: engine.now().getTime() + ahead, rev, boots, tasks: [] });
      return { answer: sent[1] as Extract<ToRunner, { type: "welcome" | "refused" }>, sent, closed, say, cut: () => on.closed("cut") };
    };
    return { itself, key, connect, pair: (code = invite()) => pairing.pair(code, itself) };
  };
  return { ...world, runners, pairing, invite, machine, first: engine.firstRunner(), events: (kind: string) => engine.all("select payload from events where kind = ? order by id", kind).map(({ payload }) => JSON.parse(payload as string)) };
}

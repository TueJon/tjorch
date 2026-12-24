import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { API_PREFIX, BODIES, FILE, type Body } from "@tjorch/client";
import { CommandError, MAX_BYTES } from "@tjorch/core";
import type { Caller, Desk } from "./desk.js";
import { asJson, fileHeaders, mediaTypeOf, readBody, send, STATUS } from "./http.js";

type Write = Extract<keyof typeof BODIES, `POST /turn/${string}`>;
type Handlers = { [Route in Exclude<Write, "POST /turn/attachments">]: (caller: Caller, key: string, body: Body<Route>) => Promise<unknown> };

export interface Listener {
  url: string;
  close(): Promise<void>;
}

/**
 * Where the agents of this machine turn to, with `tjorch` or with requests of their own. Nothing else is answered here,
 * and an agent has to show the token of its turn.
 */
export async function listen(desk: Desk): Promise<Listener> {
  const writes: Handlers = {
    "POST /turn/end": async (caller, key, { ending }) => ({ ok: true, ...(await desk.end(caller, key, ending)) }),
    "POST /turn/checkpoint": async (caller, key, { notes }) => ({ ok: true, ...(await desk.checkpoint(caller, key, notes)) }),
    "POST /turn/tell": (caller, key, body) => desk.tell(caller, key, body),
    "POST /turn/tasks": (caller, key, { task }) => desk.task(caller, key, task),
    "POST /turn/references": (caller, key, { reference }) => desk.link(caller, key, reference),
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = URL.parse(req.url ?? "/", "http://runner");
    const path = url?.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : "";
    const [, wanted] = /^\/turn\/attachments\/(\d+)$/.exec(path) ?? [];
    if (req.method === "GET" && wanted) {
      const { content, ...file } = await desk.fetch(callerOf(req), Number(wanted));
      res.writeHead(200, fileHeaders({ ...file, size: content.length }));
      return void res.end(content);
    }
    const route = `${req.method} ${path}` as Write;
    if (!Object.hasOwn(BODIES, route) || !path.startsWith("/turn/")) throw new CommandError("not_found", "there is no such route");
    callerOf(req); // before anything is read
    const file = BODIES[route] === FILE;
    const content = await readBody(req, file ? MAX_BYTES : undefined);
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || !key.trim()) throw new CommandError("invalid_input", "every write needs an Idempotency-Key header");
    if (route === "POST /turn/attachments") return send(res, 200, await desk.attach(callerOf(req), key, { name: url!.searchParams.get("name") ?? "", mediaType: mediaTypeOf(req), content }));
    const body = asJson(content.toString("utf8"));
    const wrong = BODIES[route].check(body, "");
    if (wrong) throw new CommandError("invalid_input", wrong);
    send(res, 200, await writes[route](callerOf(req), key, body as never));
  };

  const callerOf = (req: IncomingMessage): Caller => {
    const [, id, token] = /^Turn (\d+)\.(.+)$/.exec(req.headers.authorization ?? "") ?? [];
    if (!id || !token) throw new CommandError("unauthorized", "a running agent presents its turn as `Authorization: Turn <id>.<token>`");
    return desk.caller(Number(id), token);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (err instanceof CommandError) return send(res, STATUS[err.code], { error: err.message, code: err.code });
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => (server.close(() => resolve()), server.closeAllConnections())),
  };
}

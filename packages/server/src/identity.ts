import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Identity } from "@tjorch/client";
import { within } from "@tjorch/core";
import type { Authenticate } from "@tjorch/plugin-api";

/** Compares secrets without telling by timing how much of one was right. */
const sameSecret = (a: string, b: string): boolean => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/**
 * Finds out whom a request comes from. Built in is one person, the operator of this machine, who
 * holds the token from the data directory. Plugins add others, each verified by the plugin. A name
 * the caller merely claims is never looked at.
 */
export class Authentication {
  private readonly hooks: Authenticate[] = [];

  constructor(private readonly operator: { token: string; person: string }, private readonly log: (message: string) => void) {}

  register(hook: Authenticate): void {
    this.hooks.push(hook);
  }

  async identify(req: IncomingMessage): Promise<Identity | null> {
    // A browser cannot set headers on a WebSocket, so there the token travels as a subprotocol.
    const offered = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
    const token = offered.find((p) => p.startsWith("token."))?.slice(6) ?? /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (token !== undefined && sameSecret(token, this.operator.token)) return { kind: "person", id: this.operator.person };
    for (const hook of this.hooks) {
      try {
        const identity = await within(hook({ headers: req.headers, remoteAddress: req.socket.remoteAddress ?? null }), 10_000, "an authentication hook");
        if (identity && (identity.kind === "person" || identity.kind === "service") && identity.id) return identity;
      } catch (err) {
        this.log(`authentication failed: ${err instanceof Error ? err.message : err}`); // and the caller stays unknown
      }
    }
    return null;
  }
}

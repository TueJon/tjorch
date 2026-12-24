import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Identity } from "@tjorch/client";
import { within } from "@tjorch/core";
import type { Authenticate, LoginProvider } from "@tjorch/plugin-api";
import type { AllowedHosts } from "./hosts.js";
import type { People } from "./people.js";

/** Compares secrets without telling by timing how much of one was right. */
export const sameSecret = (a: string, b: string): boolean => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/**
 * Cookies are shared by all ports of a host, so two servers on one machine need two names. With `__Host-`,
 * which needs HTTPS, a browser takes the cookie from nobody but this host, also not from another name of the domain.
 */
export const cookieName = (allowed: AllowedHosts, host = "", what = "login") => `${allowed.origin(host)?.startsWith("https:") ? "__Host-" : ""}tjorch_${what}${/:(\d+)$/.exec(host)?.[1] ?? ""}`;

export const cookieOf = (allowed: AllowedHosts, req: IncomingMessage, what?: string): string | undefined => {
  const name = cookieName(allowed, req.headers.host, what);
  return (req.headers.cookie ?? "").split(";").map((c) => c.trim()).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
};

export interface Caller {
  identity: Identity;
  /** The login of a browser or a command line, or null for the operator token and whatever a plugin verified. */
  login: string | null;
}

/**
 * Finds out whom a request comes from. The operator of this machine holds the token from the data
 * directory, always. Everybody else comes in the one way config.toml names as `login`: with a password,
 * or as the plugin of that name says. A name the caller merely claims is never looked at.
 */
export class Authentication {
  private hooks: Authenticate[] = [];
  /** The login of the plugin that `login` names. */
  provider: LoginProvider | null = null;

  constructor(readonly people: People, readonly active: string, private readonly operator: { token: string; person: string }, private readonly allowed: AllowedHosts, private readonly log: (message: string) => void) {}

  register(hook: Authenticate): () => void {
    this.hooks.push(hook);
    return () => void (this.hooks = this.hooks.filter((h) => h !== hook));
  }

  setProvider(provider: LoginProvider): () => void {
    if (this.provider) throw new Error("it registers a second login");
    this.provider = provider;
    return () => void (this.provider = null);
  }

  /** What people have to do to log in, or null if nothing provides it. */
  get kind(): "password" | "redirect" | "request" | null {
    return this.active === "password" ? "password" : this.provider ? "redirect" : this.hooks.length ? "request" : null;
  }

  async identify(req: IncomingMessage): Promise<Caller | null> {
    // A browser cannot set headers on a WebSocket, so there the token travels as a subprotocol.
    const offered = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
    const token = offered.find((p) => p.startsWith("token."))?.slice(6) ?? /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (token !== undefined && sameSecret(token, this.operator.token)) {
      const name = this.people.nameOf(this.operator.person);
      return { identity: { kind: "person", id: this.operator.person, ...(name ? { name } : {}), operator: true }, login: null };
    }
    if (this.kind && this.kind !== "request") {
      for (const secret of [token, cookieOf(this.allowed, req)]) {
        const login = secret && this.people.find(secret);
        if (login) return { identity: login.identity, login: login.id };
      }
    }
    for (const hook of this.hooks) {
      try {
        const identity = await within(hook({ headers: req.headers, remoteAddress: req.socket.remoteAddress ?? null }), 10_000, "an authentication hook");
        if (identity && (identity.kind === "person" || identity.kind === "service") && typeof identity.id === "string" && identity.id) return { identity, login: null };
      } catch (err) {
        this.log(`authentication failed: ${err instanceof Error ? err.message : err}`); // and the caller stays unknown
      }
    }
    return null;
  }
}

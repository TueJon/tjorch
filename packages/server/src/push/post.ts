import { lookup as resolve, type LookupAddress } from "node:dns";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/** What a push service answered. */
export interface Answer {
  status: number;
  /** Seconds after which it wants to be asked again, if it says so. */
  retryAfter: number | null;
}
export type Post = (to: string, headers: Record<string, string>, body: Buffer, signal: AbortSignal) => Promise<Answer>;

const PATIENCE_MS = 10_000;

/** Everything in IPv4 that is not a public address of one machine. */
const RESERVED = new BlockList();
for (const range of ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3"]) {
  const [net, bits] = range.split("/") as [string, string];
  RESERVED.addSubnet(net, Number(bits), "ipv4");
}
/** IPv6 the other way round: only what is given out, without documentation and without what leads on to an address in IPv4. */
const GIVEN_OUT = new BlockList();
GIVEN_OUT.addSubnet("2000::", 3, "ipv6");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) RESERVED.addSubnet(net, bits, "ipv6");

export const isPublic = (address: string): boolean => {
  const family = isIP(address);
  if (family === 4) return !RESERVED.check(address, "ipv4");
  return family === 6 && GIVEN_OUT.check(address, "ipv6") && !RESERVED.check(address, "ipv6");
};

/**
 * What keeps an address from being one of a push service, null if nothing does. A client says where to send, so it must
 * not be able to make the server call something in its own network: only https, at its usual port, by a name.
 */
export function addressProblem(endpoint: string): string | null {
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  if (!url || endpoint.length > 2000) return "the endpoint must be an address of at most 2000 characters";
  if (url.protocol !== "https:" || url.port || url.username || url.password) return "the endpoint must begin with https://, without a port, a name or a password";
  if (isIP(url.hostname.replace(/^\[|\]$/g, "")) || !url.hostname.replace(/\.$/, "").includes(".")) return "the endpoint must name a server on the internet";
  return null;
}

/** Finds the addresses of a name and refuses it if one of them is not public. The connection is made to what was looked at here, so the name cannot mean something else a moment later. */
export const publicOnly: LookupFunction = (hostname, options, done) =>
  resolve(hostname, { ...options, all: true }, (err, found: LookupAddress[]) => {
    const wrong = err ?? (found.length && found.every(({ address }) => isPublic(address)) ? null : new Error(`${hostname} is no server on the internet`));
    if (wrong) return done(wrong, "", 0);
    if (options.all) return done(null, found);
    done(null, found[0]!.address, found[0]!.family);
  });

/** Hands a message to a push service. Follows no redirect, reads nothing but the head of the answer, and does not wait for long. */
export const post: Post = (to, headers, body, signal) =>
  new Promise((answered, failed) => {
    const problem = addressProblem(to);
    if (problem) return failed(new Error(problem));
    const req = https.request(to, { method: "POST", agent: false, lookup: publicOnly, headers: { ...headers, "content-length": body.length }, signal: AbortSignal.any([signal, AbortSignal.timeout(PATIENCE_MS)]) }, (res) => {
      const wait = res.headers["retry-after"];
      const seconds = wait === undefined ? NaN : /^\d+$/.test(wait) ? Number(wait) : (Date.parse(wait) - Date.now()) / 1000;
      answered({ status: res.statusCode!, retryAfter: seconds > 0 ? seconds : null });
      res.destroy();
    });
    req.on("error", failed);
    req.end(body);
  });

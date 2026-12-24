import { API_PREFIX } from "@tjorch/client";

const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/;

/**
 * Where a server lets its runners in, the host by which they name it, and its address without what else was in it. Without encryption only on the same machine: whoever
 * is on the way could read what the agents say, and give them orders.
 */
export function doorOf(server: string): { address: string; host: string; origin: string } {
  const url = URL.parse(server);
  if (!url || !["http:", "https:"].includes(url.protocol)) throw new Error(`"${server}" is no address of a server; it looks like https://tjorch.example.com`);
  if (url.protocol === "http:" && !LOOPBACK.test(url.hostname)) throw new Error(`the connection to ${url.host} would not be encrypted; use an address with https, or a tunnel that ends on this machine`);
  return { address: `${url.protocol === "https:" ? "wss" : "ws"}://${url.host}${API_PREFIX}/runner`, host: url.host, origin: url.origin };
}

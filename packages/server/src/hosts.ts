/**
 * The addresses the server answers to. A page on another site can make its own name point to this
 * machine, or open a socket to it; both show in the Host and Origin headers a browser sends.
 */
export class AllowedHosts {
  /** From the host to the address a browser uses for it. */
  private origins = new Map<string, string>();

  /** `publicUrls`: under which addresses a proxy, a tunnel or a VPN makes the server reachable. */
  constructor(private readonly publicUrls: string[] = []) {
    for (const url of publicUrls) this.origins.set(new URL(url).host, new URL(url).origin);
  }

  add(...hosts: string[]): void {
    for (const host of hosts) if (!this.origins.has(host)) this.origins.set(host, `http://${host}`);
  }

  host(header: string | undefined): boolean {
    return header !== undefined && this.origins.has(header);
  }

  /** The address under which a request with this Host header came in. */
  origin(host: string | undefined): string | undefined {
    return this.origins.get(host ?? "");
  }

  /** The address for a link that somebody else opens: the first public one, if there is any. */
  best(host: string | undefined): string {
    return this.publicUrls[0] ? new URL(this.publicUrls[0]).origin : this.origin(host)!;
  }

  /** Whether a page may send this. No Origin at all is fine: the caller is no browser page. */
  page(origin: string | undefined): boolean {
    return origin === undefined || this.origins.has(URL.parse(origin)?.host ?? "");
  }
}

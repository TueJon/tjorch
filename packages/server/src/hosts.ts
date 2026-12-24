/**
 * The addresses the server answers to. A page on another site can make its own name point to this
 * machine, or open a socket to it; both show in the Host and Origin headers a browser sends.
 */
export class AllowedHosts {
  /** From the host to the address a browser uses for it. */
  private origins = new Map<string, string>();
  /** The addresses themselves: http and https of the same host are two, and only one of them may be ours. */
  private readonly pages = new Set<string>();

  /** `publicUrls`: under which addresses a proxy, a tunnel or a VPN makes the server reachable. */
  constructor(private readonly publicUrls: string[] = []) {
    for (const { host, origin } of publicUrls.map((url) => new URL(url))) this.origins.set(host, origin), this.pages.add(origin);
  }

  add(...hosts: string[]): void {
    for (const host of hosts) if (!this.origins.has(host)) this.origins.set(host, `http://${host}`), this.pages.add(`http://${host}`);
  }

  /** All of them. */
  get hosts(): string[] {
    return [...this.origins.keys()];
  }

  host(header: string | undefined): boolean {
    return header !== undefined && this.origins.has(header);
  }

  /** The address under which a request with this Host header came in. */
  origin(host: string | undefined): string | undefined {
    return this.origins.get(host ?? "");
  }

  /** The first public address, if there is any. */
  get public(): string | null {
    return this.publicUrls[0] ? new URL(this.publicUrls[0]).origin : null;
  }

  /** The first public address with https, the only kind on which a browser offers everything. */
  get secure(): string | null {
    return this.publicUrls.map((url) => new URL(url)).find((url) => url.protocol === "https:")?.origin ?? null;
  }

  /** The address for a link that somebody else opens. */
  best(host: string | undefined): string {
    return this.public ?? this.origin(host)!;
  }

  /** Whether a page may send this. No Origin at all is fine: the caller is no browser page. */
  page(origin: string | undefined): boolean {
    return origin === undefined || this.pages.has(origin);
  }
}

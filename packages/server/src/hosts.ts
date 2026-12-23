/**
 * The addresses the server answers to. A page on another site can make its own name point to this
 * machine, or open a socket to it; both show in the Host and Origin headers a browser sends.
 */
export class AllowedHosts {
  private hosts = new Set<string>();

  /** `publicUrls`: under which addresses a proxy, a tunnel or a VPN makes the server reachable. */
  constructor(publicUrls: string[] = []) {
    for (const url of publicUrls) this.add(new URL(url).host);
  }

  add(...hosts: string[]): void {
    for (const host of hosts) this.hosts.add(host);
  }

  host(header: string | undefined): boolean {
    return header !== undefined && this.hosts.has(header);
  }

  /** No Origin at all is fine: the caller is no browser page. */
  origin(header: string | undefined): boolean {
    return header === undefined || this.hosts.has(URL.parse(header)?.host ?? "");
  }
}

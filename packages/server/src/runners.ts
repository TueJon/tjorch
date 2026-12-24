import type { DeclareLostResponse, InviteRunnerResponse, PairResponse, RunnersResponse } from "@tjorch/client";
import { BUILD, PROTOCOL, type Engine, type Pairing } from "@tjorch/core";
import type { AllowedHosts } from "./hosts.js";
import type { Router } from "./http.js";
import type { Authentication } from "./identity.js";

/** Which machines may be runners. The writes are `external`: a receipt would store the codes they carry. */
export function runnerRoutes(route: Router["add"], { engine, pairing, authentication, allowed }: { engine: Engine; pairing: Pairing; authentication: Authentication; allowed: AllowedHosts }): void {
  const operator = { external: true, operator: true };
  const list = (): RunnersResponse => ({ runners: pairing.list() });
  route("GET", "/runners", list);
  route("POST", "/runners/invite", (r): InviteRunnerResponse => ({ ...pairing.invite(r.body, r.by), address: allowed.best(r.req.headers.host) }), operator);
  route("POST", "/runners/revoke", (r) => (pairing.revoke(r.body.runner, r.by), list()), operator);
  route("POST", "/runners/lost", (r): DeclareLostResponse => ({ tasks: pairing.declareLost(r.body.runner, r.by).map(({ id }) => id) }), operator);
  route("POST", "/runners/default", (r) => (pairing.makeDefault(r.body.runner, r.by), list()), operator);
  // The code is all a new machine has.
  route("POST", "/runner/pair", ({ body: { code, machine } }): PairResponse => ({
    operator: authentication.people.nameOf(engine.operator) || engine.operator,
    build: BUILD,
    protocol: PROTOCOL,
    ...(machine ? { invitation: null, runner: pairing.pair(code, machine) } : { invitation: pairing.invited(code), runner: null }),
  }), { external: true, anybody: true, maxBody: 50_000 });
}

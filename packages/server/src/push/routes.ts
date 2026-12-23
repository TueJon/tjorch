import { CommandError } from "@tjorch/core";
import type { Request, Router } from "../http.js";
import type { Push } from "./push.js";

/** Push for yourself: nobody sees or changes the devices of others. */
export function pushRoutes(route: Router["add"], push: Push): void {
  const you = ({ by }: Pick<Request, "by">): string => {
    if (by.kind !== "person") throw new CommandError("forbidden", "only people have devices to be told on");
    return by.id;
  };
  route("GET", "/push", (r) => push.state(you(r)));
  route("POST", "/push/settings", (r) => push.set(you(r), r.body));
  route("POST", "/push/subscribe", (r) => push.subscribe(you(r), r.login, r.body));
  route("POST", "/push/remove", (r) => push.remove(you(r), r.body.device));
  route("POST", "/push/test", (r) => push.test(you(r), r.body.device), { external: true });
}

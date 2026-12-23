import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { OfferedPlugin, PluginsResponse } from "@tjorch/client";
import { askSecrets, client, out, readOptions, UsageError } from "./context.js";

/** `tjorch person …`: who may log in, only for operators, and your own name and password. */
export async function personCommand(command: string, args: string[]): Promise<number> {
  const { positionals, values } = readOptions("person", command, args, { name: { type: "string" }, operator: { type: "boolean" } }, { list: [0], invite: [1, "name", "operator"], remove: [1], name: [1], password: [0] });
  const api = client();
  const id = () => {
    if (!positionals[0]) throw new UsageError(`\`tjorch person ${command}\` needs the id of a person`);
    return positionals[0];
  };
  switch (command) {
    case "list": {
      const [{ people }, { login, kind, problem }] = await Promise.all([api.people(), api.login()]);
      out(problem ?? `people log in with ${kind === "password" ? "a password" : `the plugin "${login}"`}`);
      for (const p of people) out(`${p.id}${p.name ? ` (${p.name})` : ""}: ${p.operator ? "operator" : "member"}, ${p.joined ? `logged in ${p.logins} times` : "has not joined"}${p.invitedUntil ? `, invited until ${p.invitedUntil.slice(0, 10)}` : ""}`);
      return 0;
    }
    case "invite": {
      const { person, link } = await api.invite(id(), values);
      out(`${link}\n\nWith this link ${person.id} sets ${person.joined ? "a new password; the old one works until then" : "a password"}. It works once, for a week. Send it to nobody else.`);
      return 0;
    }
    case "remove": {
      const { tasks, automations } = (await api.removePerson(id())).stopped;
      const what = [tasks.length && `tasks ${tasks.join(", ")}`, automations.length && `automations ${automations.join(", ")}`].filter(Boolean).join("; ");
      out(`${id()} is signed out and cannot log in any more. What was theirs is yours now.${what ? ` Stopped until you say so: ${what}` : ""}`);
      return 0;
    }
    case "name": {
      if (!positionals[0]) throw new UsageError("`tjorch person name` needs how you want to be called");
      await api.rename(positionals[0]);
      out(`you are called ${positionals[0].trim()} now`);
      return 0;
    }
    case "password": {
      const [old, first, second] = await askSecrets(["Old password: ", "New password, at least 12 characters: ", "The same again: "]);
      if (first !== second) throw new UsageError("the two new passwords are not the same; nothing has been changed");
      const { you } = await api.changePassword(old!, first!);
      out(`the password of ${you.id} is changed, and every browser logged in with the old one is signed out`);
      return 0;
    }
    default:
      throw new UsageError(`unknown command "person ${command}"`);
  }
}

/** `tjorch plugin …`. Adding one allows its code to run inside the server. Only for operators. */
export async function pluginCommand(command: string, args: string[]): Promise<number> {
  const { positionals, values } = readOptions("plugin", command, args, { data: { type: "boolean" } }, { list: [0], add: [1], check: [1], remove: [1, "data"] });
  const api = client();
  const [given] = positionals;
  const path = given && (given.startsWith(".") || isAbsolute(given) || (given.includes("/") && existsSync(given))) ? resolve(given) : null;
  switch (command) {
    case "list": {
      const { plugins, offered } = await api.plugins();
      show(plugins);
      for (const o of offered) out(`\n${describe(o)}\n    ${o.problem ? `cannot run: ${o.problem}` : `${o.added ? `version ${o.added} was added; this is another one. ` : ""}To allow it: tjorch plugin add ${/\s/.test(o.source) ? `'${o.source}'` : o.source}`}`);
      return 0;
    }
    case "add": {
      if (!given) throw new UsageError("`tjorch plugin add` needs the folder of a plugin, or the name of a package installed in the data directory");
      const { manifest } = await api.inspectPlugin(path ?? given);
      const { plugins } = await api.addPlugin(path ?? given);
      const added = plugins.filter((p) => p.id === manifest?.id);
      show(added);
      return added.every((p) => p.running) ? 0 : 1;
    }
    case "check": {
      if (path) {
        const found = await api.inspectPlugin(path);
        out(`${describe(found)}\n    ${found.problem ?? "nothing is missing"}`);
        return found.problem ? 1 : 0;
      }
      const plugins = (await api.checkPlugins(given)).plugins.filter((p) => given === undefined || p.id === given);
      show(plugins);
      return plugins.every((p) => p.running) ? 0 : 1;
    }
    case "remove":
      if (!given) throw new UsageError("`tjorch plugin remove` needs the id of a plugin");
      await api.removePlugin(given, values.data);
      out(values.data ? `${given} is removed, with everything it had kept` : `${given} is removed. If it has kept something for itself, that is still there; \`tjorch plugin remove ${given} --data\` removes it, too`);
      return 0;
    default:
      throw new UsageError(`unknown command "plugin ${command}"`);
  }
}

function show(plugins: PluginsResponse["plugins"]): void {
  if (!plugins.length) out("no plugins");
  for (const p of plugins) out(`${p.id}${p.version ? ` ${p.version}` : ""}: ${p.running ? "running" : `switched off: ${p.problem}`}${p.note ? ` (${p.note})` : ""}\n    ${p.provides ? `provides ${p.provides.join(", ") || "nothing"}` : "has no manifest"}; from ${p.source}${p.origin === "config" ? ", named in config.toml" : ""}`);
}

const describe = ({ manifest, source }: OfferedPlugin) => (manifest ? `${manifest.id} ${manifest.version}${manifest.title ? `: ${manifest.title}` : ""}, provides ${manifest.provides.join(", ") || "nothing"}, from ${source}` : source);

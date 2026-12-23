# Plugins

A plugin is a folder:

```
ci/
  tjorch-plugin.json
  index.mjs
```

```json
{
  "id": "ci",
  "version": "1.0.0",
  "title": "Waits for CI",
  "apiVersion": 2,
  "main": "index.mjs",
  "provides": ["checks", "events"],
  "needs": { "programs": ["git"], "settings": ["url"] }
}
```

`provides` lists the parts of the contract it uses: `events`, `checks`, `automations`, `accounts`,
`agents`, `login`. It gets no others. `needs` are programs on the server's PATH and settings in `[plugin.<id>]` of
`config.toml`. The default export of the module has the same name as the manifest; the
[README](../README.md#plugins) shows one, and `@tjorch/plugin-api` describes every part.

```sh
tjorch plugin check ./ci      # reads the manifest and says what is missing; runs nothing
tjorch plugin add ./ci        # or the name of a package installed in ~/.tjorch/node_modules
tjorch plugin list            # what runs, what is switched off and why, what is offered
tjorch plugin check           # tries again what is switched off
tjorch plugin remove ci
```

Only an operator can do this.

## What adding means

A plugin runs inside the server and can do whatever the server can. The manifest catches mistakes; it does
not lock anything in. So nothing runs before you have added it, and what runs is what you added: tjorch copies
the folder into `~/.tjorch/plugins` and compares the copy before every start. If the folder changes
afterwards, that is another version, which you add again.

The folder has to hold everything the plugin needs, `node_modules` included, and no links.

A dock can bring plugins along, in `tjorch-plugins/<name>/` of its directory. They appear in `tjorch plugin
list` and run when you have added them.

## When one breaks

A plugin that cannot be loaded, uses what its manifest does not list, lacks what it needs, or throws in a timer
is switched off, with the reason in `tjorch plugin list`, in the log and as the event `plugin.off`. Everything it
had added is taken back. A task that waits for one of its checks keeps its deadline. The server, the tasks and the
other plugins go on. What no wall inside one process can stop is a plugin that never gives the processor back.

An event a plugin cannot handle is delivered five times and then set aside (`plugin.failed`).

End timers and connections in `api.onStop`. After that the API answers the plugin no more.

## While you write one

Name the module in `config.toml`: `plugins = ["./ci.mjs"]`. It runs from where it lies, needs no manifest, and
is loaded when the server starts.

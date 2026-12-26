# Contributing

TJorch is young, and one person looks after it. Reports of what goes wrong are the greatest help. Before you write a larger
change, open an issue and say what you want to do. Much does not belong into the core and is a
[plugin](docs/plugins.md): chat apps, code hosts, whatever only one company needs.

## Set up

You need Node.js 24, pnpm 10.26 or newer, Python 3.9 or newer, git and a C++ compiler, on Linux
or [macOS](#on-a-mac).

```sh
pnpm install
pnpm build        # the tests run the compiled packages, so build first, and again after a change
pnpm typecheck
pnpm test         # half a minute; needs no agent CLI, no login and no network
pnpm load-test    # a busy server over the database of a year; if you touched what runs all the time
```

`TJORCH_DOCKER=1 pnpm vitest run packages/cli/test/image.test.ts` also builds the image of `contrib` and sets it up; it needs Docker.
`docs/setup.md` holds what the commands in it print. When you change such a text, `pnpm vitest run packages/cli/test/guide.test.ts -u`
writes the new one there; `-u` with `packages/client/test/doc.test.ts` does the same for `docs/api.md`.

What the tests write lies in one directory `tjorch-test-…` in `$TMPDIR` or `/tmp`, up to half a gigabyte, and is removed at the end;
`TJORCH_TEST_KEEP=1` keeps it. That directory needs a short path which every user may enter: sockets lie in it, and one test
plays a second user. If your `$TMPDIR` is long or private, set another one: `TMPDIR=/tmp pnpm test`.
The tests of the web UI use a Chromium on the PATH, or the one `TJORCH_TEST_BROWSER` names, and are left out without one.
One file: `pnpm vitest run packages/core/test/dispatcher.test.ts`. Run your own server beside another one with a
`TJORCH_HOME` and a `port` of its own.

## On a Mac

The tests pass on the Macs of GitHub, but those run without System Integrity Protection, which yours most likely has. It may hide the
environment of programs that come with macOS, and by that TJorch finds what an agent has started, to end it with its turn. This
shows it in a few seconds:

```sh
pnpm vitest run packages/runner/test/ps.test.ts packages/runner/test/runner.test.ts
```

[Tell what comes out](https://github.com/TueJon/tjorch/issues/new/choose), also when all of it passes: it is what macOS waits for.

## A change

- [DESIGN.md](DESIGN.md) says how things are meant and why. A change that contradicts it changes it, too, in the same commit.
- Small and complete: one matter, with its tests and its documentation. No code for later, no second way to do a thing,
  nothing left over of the first one.
- A test says in its title what a user can rely on, and fails without the change. A bug gets a test that shows it.
- Everything a person reads, messages included, is plain English in whole sentences, and says what to do next.
- A published migration of the database is never changed; add a new one.
- Commit messages say what is different now: "Stop what a removed person had going".

By sending a change you agree that it is published under the [Apache License 2.0](LICENSE).

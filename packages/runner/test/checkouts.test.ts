import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTask, move, spaceAt, beginAt } from "../../core/test/docks.js";
import { jo } from "../../core/test/helpers.js";
import { Engine, openDb, type Task } from "@tjorch/core";
import { Checkouts, commitNamed, RunnerRecords, startDirectory } from "../src/index.js";
import { placeOf } from "./helpers.js";

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args], { cwd: dir, encoding: "utf8", stdio: "pipe" }).trim();
const commit = (dir: string, file: string, message: string) => (writeFileSync(join(dir, file), message), git(dir, "add", "."), git(dir, "commit", "-q", "-m", message), git(dir, "rev-parse", "HEAD"));

/** A real repository, in a path with a space in it, and an installation or several that work on it. */
function repository() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tjorch checkouts-")));
  const repo = join(root, "the repo");
  mkdirSync(repo), git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), ".env\nout/\nnode_modules/\n*.pyc\n");
  commit(repo, "file.txt", "main work");
  const install = (data = "data") => {
    mkdirSync(join(root, data), { recursive: true });
    const engine = new Engine(openDb(join(root, data, "t.db")), { holdSeconds: 0 });
    beginAt(engine, root);
    const records = new RunnerRecords(engine.db);
    const checkouts = new Checkouts(records, join(root, data, "worktrees"));
    const create = (extra: object = {}) => createTask(engine, { goal: "g", agent: "a", space: spaceAt(engine, repo), writes: [{ directory: ".", worktree: true }], ...extra }, jo);
    const prepare = async (task: Task) => (await checkouts.prepare(placeOf(engine, task))).find((c) => c.branch !== null)!.path!;
    const release = (task: Task) => checkouts.release(engine.refOf(task.id), () => false);
    const end = (task: Task) => (engine.close(task.id, null, jo, "keep"), release(task));
    const written = (task: Task) => records.trees(engine.refOf(task.id).key)[0];
    return { engine, checkouts, create, prepare, release, end, written, branch: (task: Task) => written(task)!.branch };
  };
  return { root, repo, install, branches: () => git(repo, "branch", "--list", "--format=%(refname:short)").split("\n") };
}
const subject = (dir: string, of = "HEAD") => git(dir, "log", "-1", "--format=%s", of);

describe("a commit", () => {
  it("is found by a name in the repository, and nothing else is taken for one", async () => {
    const { repo } = repository();
    const second = commit(repo, "file.txt", "more");
    expect(await commitNamed({ directory: repo, ref: "main" })).toBe(second);
    expect(await commitNamed({ directory: repo, ref: "main~1" })).toBe(git(repo, "rev-parse", "main~1"));
    await expect(commitNamed({ directory: repo, ref: "gone" })).rejects.toThrow();
    await expect(commitNamed({ directory: repo, ref: "--all" })).rejects.toThrow();
  });

  it("is looked for in what is there: a repository cannot have its machine fetch it, and run what it says for that", async () => {
    const { root, repo } = repository();
    const [clone, ran, script] = ["clone", "ran", "upload-pack"].map((name) => join(root, name)) as [string, string, string];
    git(repo, "config", "uploadpack.allowFilter", "true");
    git(root, "clone", "-q", "--filter=blob:none", `file://${repo}`, clone);
    writeFileSync(script, `#!/bin/sh\ntouch "${ran}"\n`), chmodSync(script, 0o755);
    git(clone, "config", "remote.origin.uploadpack", `'${script}'`);
    const missing = "1".repeat(40);
    expect(() => git(clone, "cat-file", "-e", missing)).toThrow();
    expect(existsSync(ran)).toBe(true); // this is what git does by itself
    rmSync(ran);
    await expect(commitNamed({ directory: clone, ref: missing })).rejects.toThrow();
    expect(existsSync(ran)).toBe(false);
  });
});

describe("what is nowhere else", () => {
  it("is what is not committed, and what is at no remote; a checkout that is gone has nothing, and what git does not say is not known", async () => {
    const { repo, root, install } = repository();
    const { checkouts, create, prepare } = install();
    const origin = join(root, "origin.git");
    git(root, "clone", "-q", "--bare", repo, origin);
    git(repo, "remote", "add", "origin", origin), git(repo, "fetch", "-q", "origin");
    const path = await prepare(create());
    const branch = git(path, "symbolic-ref", "--short", "HEAD");
    expect(await checkouts.unpushed([path, repo], null)).toEqual([
      { directory: path, branch, uncommitted: 0, unpushed: 0 },
      { directory: repo, branch: "main", uncommitted: 0, unpushed: 0 },
    ]);
    commit(path, "file.txt", "one"), commit(path, "file.txt", "two");
    writeFileSync(join(path, "new.txt"), "x"), writeFileSync(join(path, "file.txt"), "three");
    git(repo, "checkout", "-q", "--detach");
    const plain = join(root, "plain");
    mkdirSync(plain);
    expect(await checkouts.unpushed([path, repo, plain, join(root, "gone")], null)).toEqual([
      { directory: path, branch, uncommitted: 2, unpushed: 2 },
      { directory: repo, branch: null, uncommitted: 0, unpushed: 0 },
      { directory: plain, branch: null, uncommitted: null, unpushed: null },
    ]);
    git(path, "push", "-q", "origin", "HEAD");
    expect(await checkouts.unpushed([path], null)).toMatchObject([{ uncommitted: 2, unpushed: 0 }]);
  });

  it("is also what git has been told to overlook", async () => {
    const { repo, install } = repository();
    const { checkouts, create, prepare } = install();
    const path = await prepare(create());
    git(path, "update-index", "--skip-worktree", "file.txt");
    expect(await checkouts.unpushed([path], null)).toMatchObject([{ uncommitted: 0 }]);
    writeFileSync(join(path, "file.txt"), "changed");
    expect(await checkouts.unpushed([path], null)).toMatchObject([{ uncommitted: 1 }]);
    git(repo, "config", "status.showUntrackedFiles", "no"), writeFileSync(join(path, "new.txt"), "x");
    expect(await checkouts.unpushed([path], null)).toMatchObject([{ uncommitted: 2 }]);
  });

  it("is not known where nobody can say whose checkout it is, but for the worktrees that were made here", async () => {
    const { repo, root, install } = repository();
    const { checkouts, create, prepare } = install();
    const path = await prepare(create());
    writeFileSync(join(path, "new.txt"), "x");
    expect(await checkouts.unpushed([path, repo, join(root, "gone")], undefined)).toEqual([
      { directory: path, branch: expect.any(String), uncommitted: 1, unpushed: expect.any(Number) },
      { directory: repo, branch: null, uncommitted: null, unpushed: null },
    ]);
  });
});

describe("the worktree of a task", () => {
  it("stays its own when the agent goes on on a branch of its own, on none, or in the middle of a rebase", async () => {
    const { create, prepare, branch } = repository().install();
    const task = create();
    const path = await prepare(task);
    git(path, "checkout", "-q", "-b", "feature/login");
    expect(await prepare(task)).toBe(path);
    expect(branch(task)).toBe("feature/login");
    commit(path, "file.txt", "one side");
    git(path, "checkout", "-q", "-b", "other", "HEAD~1"), commit(path, "file.txt", "the other side");
    expect(() => git(path, "rebase", "feature/login")).toThrow();
    expect(await prepare(task)).toBe(path);
    git(path, "rebase", "--abort"), git(path, "checkout", "-q", "--detach");
    expect(await prepare(task)).toBe(path);
  });

  it("is there again when the task is reopened, with its work, on the branch the agent had chosen", async () => {
    const { repo, install, branches } = repository();
    const { engine, create, prepare, end, branch } = install();
    const [plain, own] = [create(), create()];
    for (const task of [plain, own]) {
      const path = await prepare(task);
      if (task === own) git(path, "checkout", "-q", "-b", "feature/login");
      commit(path, `work-${task.id}.txt`, `work of ${task.id}`);
      await end(task);
      expect(existsSync(path)).toBe(false);
      expect(await prepare(engine.reopen(task.id, "one more thing", jo))).toBe(path);
      expect(readFileSync(join(path, `work-${task.id}.txt`), "utf8")).toBe(`work of ${task.id}`);
    }
    expect([branch(plain), branch(own)]).toEqual(["tjorch/task-1", "feature/login"]);
    // Only branches made for a task go when they are merged. This one is the agent's.
    git(repo, "merge", "-q", "--no-edit", "tjorch/task-1", "feature/login");
    await end(plain), await end(own);
    expect(branches()).toEqual(["feature/login", "main"]);
    // What has been merged is where a reopened task starts from.
    const path = await prepare(engine.reopen(plain.id, "and another", jo));
    expect([existsSync(join(path, "work-2.txt")), branch(plain)]).toEqual([true, "tjorch/task-1"]);
  });

  it("leaves no commit behind that is on no branch: it gets one, and a reopened task goes on there", async () => {
    const { repo, install } = repository();
    const { engine, create, prepare, end, branch } = install();
    const task = create();
    const path = await prepare(task);
    git(path, "checkout", "-q", "--detach");
    const work = commit(path, "work.txt", "a day of work");
    await end(task);
    git(repo, "gc", "-q", "--prune=now");
    expect(git(repo, "branch", "--contains", work, "--format=%(refname:short)")).toBe("tjorch/task-1-2");
    await prepare(engine.reopen(task.id, "more", jo));
    expect([branch(task), subject(path)]).toEqual(["tjorch/task-1-2", "a day of work"]);
    // Neither when somebody has deleted the directory by hand.
    git(path, "checkout", "-q", "--detach"), commit(path, "work.txt", "another day");
    rmSync(path, { recursive: true });
    await prepare(task);
    expect([branch(task), subject(path)]).toEqual(["tjorch/task-1", "another day"]); // that name was free again
  });

  it("goes on on a branch of its own if somebody has checked out the one it had", async () => {
    const { repo, install } = repository();
    const { engine, create, prepare, end, branch } = install();
    const task = create();
    commit(await prepare(task), "work.txt", "the work");
    await end(task);
    git(repo, "checkout", "-q", "tjorch/task-1");
    const path = await prepare(engine.reopen(task.id, "more", jo));
    expect([branch(task), subject(path)]).toEqual(["tjorch/task-1-2", "the work"]);
  });

  it("never starts from a branch another installation has made, nor deletes one", async () => {
    const { repo, install, branches } = repository();
    const [old, now] = [install("old"), install("new")];
    const before = old.create();
    commit(await old.prepare(before), "old.txt", "abandoned experiment");
    await old.end(before);
    git(repo, "commit", "-q", "--allow-empty", "-m", "newer main work");
    const task = now.create();
    expect(task.id).toBe(before.id);
    const path = await now.prepare(task);
    expect([subject(path), now.branch(task)]).toEqual(["newer main work", "tjorch/task-1-2"]);
    commit(path, "new.txt", "new work");
    // Its branch is merged and gone, and another installation takes the name.
    git(repo, "merge", "-q", "tjorch/task-1-2");
    await now.end(task);
    expect(branches()).toEqual(["main", "tjorch/task-1"]);
    const third = install("third");
    const other = third.create();
    commit(await third.prepare(other), "third.txt", "work of a third");
    expect(third.branch(other)).toBe("tjorch/task-1-2");
    await now.prepare(now.engine.reopen(task.id, "more", jo));
    expect([subject(path), now.branch(task)]).toEqual(["new work", "tjorch/task-1-3"]);
    git(repo, "merge", "-q", "tjorch/task-1"); // now everything of the first one is merged as well
    await now.end(task);
    expect(branches()).toContain("tjorch/task-1");
  });

  it("starts where the agent of the parent task is, whatever that has checked out", async () => {
    const { install } = repository();
    const { create, prepare, end } = install();
    const parent = create();
    const path = await prepare(parent);
    git(path, "checkout", "-q", "-b", "feature/login"), commit(path, "a.txt", "on its own branch");
    expect(subject(await prepare(create({ parentId: parent.id })))).toBe("on its own branch");
    git(path, "checkout", "-q", "--detach"), commit(path, "b.txt", "on no branch");
    expect(subject(await prepare(create({ parentId: parent.id })))).toBe("on no branch");
    await end(parent);
    expect(subject(await prepare(create({ parentId: parent.id })))).toBe("on no branch");
  });

  it("goes with the task when that is moved to another space", async () => {
    const { root, repo, install } = repository();
    const { engine, prepare, release } = install();
    const [a, b] = ["one", "two"].map((name) => (mkdirSync(join(root, name)), spaceAt(engine, join(root, name))));
    const task = createTask(engine, { goal: "g", agent: "a", space: a, writes: [{ directory: "." }, { directory: join(root, "two") }, { directory: repo, worktree: true }] }, jo);
    const path = await prepare(task);
    const moved = move(engine, task.id, { space: b! }, jo);
    expect(moved.writes).toHaveLength(2);
    expect(await prepare(moved)).toBe(path);
    await release(moved);
    expect(existsSync(path)).toBe(false);
  });

  it("is made anew when the server died while git was making it", async () => {
    const { install } = repository();
    const { engine, create, prepare } = install();
    const task = create();
    const path = await prepare(task);
    engine.run("update runner_records set body = json_set(body, '$.state', 'making') where kind = 'tree'");
    rmSync(join(path, "file.txt")), rmSync(join(path, ".git"));
    expect(await prepare(task)).toBe(path);
    expect(git(path, "status", "--porcelain")).toBe("");
  });

  it("is not shared by agents that run as different users, and whoever hears of it can read what to do", async () => {
    const { engine, create, prepare, checkouts } = repository().install();
    const task = create();
    await prepare(task);
    await expect(checkouts.prepare(placeOf(engine, task), "nobody")).rejects.toThrow(/^an agent that runs as the user tjorch itself runs as has worked on this task in .*, and one that runs as the user "nobody" cannot go on there\. Give the task to an agent that runs as the user tjorch itself runs as\. Or, .* commit what is in it, remove it with `git -C .* worktree remove .*`, and send the task back to work/);
  });
});

describe("a finished task's worktree", () => {
  /** What keeps it, null if nothing does. */
  async function released(fill: (path: string, repo: string) => void) {
    const { repo, install } = repository();
    const { create, prepare, release, written } = install();
    const task = create();
    const path = await prepare(task);
    fill(path, repo);
    await release(task);
    const { state = "merged", why = null } = written(task) ?? {};
    expect([existsSync(path), state === "there"]).toEqual([why !== null, why !== null]);
    return why;
  }

  it("stays for a file that git ignores and that is nowhere else", async () => {
    expect(await released((path) => (mkdirSync(join(path, "out")), writeFileSync(join(path, "out/report.pdf"), "the only copy"), writeFileSync(join(path, ".env"), "KEY=typed by a person")))).toBe("git ignores .env, out/, so they are nowhere else");
    expect(await released((path) => (writeFileSync(join(path, ".env"), "KEY=changed"), writeFileSync(join(path, "a b.txt"), "new")))).toBe("1 file is not committed, git ignores .env, so it is nowhere else");
  });

  it("stays for changes that git has been told to overlook", async () => {
    const told = (path: string, how: string, then: () => void) => (git(path, "update-index", how, "file.txt"), then());
    for (const how of ["--assume-unchanged", "--skip-worktree"]) {
      expect(await released((path) => told(path, how, () => writeFileSync(join(path, "file.txt"), "a setting of its own")))).toBe("git has been told to overlook the changes of file.txt");
      expect(await released((path) => told(path, how, () => {}))).toBeNull();
      expect(await released((path) => told(path, how, () => rmSync(join(path, "file.txt"))))).toBeNull();
    }
    expect(await released((path, repo) => (git(repo, "config", "status.showUntrackedFiles", "no"), writeFileSync(join(path, "new.txt"), "x")))).toBe("1 file is not committed");
  });

  it("goes with what tools make again, with links, and with copies of what is in the shared checkout", async () => {
    expect(
      await released((path, repo) => {
        for (const dir of ["node_modules/x", "api/node_modules/y", "out"]) mkdirSync(join(path, dir), { recursive: true });
        writeFileSync(join(path, "node_modules/x/index.js"), "x"), writeFileSync(join(path, "api/node_modules/y/index.js"), "y"), writeFileSync(join(path, "api/a.pyc"), "z");
        for (const dir of [repo, path]) writeFileSync(join(dir, ".env"), "KEY=the same");
      }),
    ).toBeNull();
    expect(await released((path, repo) => (writeFileSync(join(repo, ".env"), "KEY"), symlinkSync(join(repo, ".env"), join(path, ".env"))))).toBeNull();
  });

  it("goes although it has submodules, unless they hold something of their own", async () => {
    const submodule = (path: string, repo: string) => {
      const lib = join(repo, "../lib");
      mkdirSync(lib), git(lib, "init", "-q", "-b", "main"), commit(lib, "lib.txt", "a library");
      git(path, "submodule", "--quiet", "add", lib, "lib"), git(path, "commit", "-q", "-m", "with a library");
      return join(path, "lib");
    };
    expect(await released((path, repo) => void submodule(path, repo))).toBeNull();
    expect(await released((path, repo) => (commit(submodule(path, repo), "lib.txt", "a repair"), git(path, "commit", "-qam", "the repaired library")))).toBe("commits in the submodule lib are at no remote");
    expect(await released((path, repo) => writeFileSync(join(submodule(path, repo), "new.txt"), "x"))).toBe("1 file is not committed");
  });
});

it("an agent starts at the same place in its worktree, also when its dock is reached through a link", () => {
  const { root, repo } = repository();
  mkdirSync(join(repo, "api")), symlinkSync(repo, join(root, "link"));
  const own = [{ checkout: repo, path: "/wt", branch: "b", base: null, outdated: null }];
  expect([startDirectory(join(root, "link/api"), own), startDirectory(repo, own), startDirectory(root, own)]).toEqual(["/wt/api", "/wt", root]);
});

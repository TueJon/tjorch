import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitCommitCheck } from "../src/index.js";

describe("the check git:commit", () => {
  it("is true while a branch is at the commit the question was about", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tjorch-git-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main"), git("commit", "-q", "--allow-empty", "-m", "one");
    const commit = git("rev-parse", "HEAD");
    const args = { directory: repo, ref: "main", commit: commit.slice(0, 10) };
    expect(await gitCommitCheck.poll(args)).toEqual({ done: true, evidence: { ref: "main", commit } });
    git("commit", "-q", "--allow-empty", "-m", "two");
    expect(await gitCommitCheck.poll(args)).toMatchObject({ done: false, evidence: { commit: git("rev-parse", "HEAD") } });
    await expect(gitCommitCheck.poll({ ...args, ref: "gone" })).rejects.toThrow();
    expect(() => gitCommitCheck.validate!({ ...args, commit: "" })).toThrow(/needs directory, ref and commit/);
  });
});

import { createTask } from "./docks.js";
import { describe, expect, it } from "vitest";
import { checkText, cut, TEXT_LIMITS } from "../src/index.js";
import { ci, setup } from "./helpers.js";

const check = (text: string, limit = 280) => checkText("the title", text, limit);

describe("a text for people", () => {
  it("contains no hash, path, long id or command: it is refused with the reason, and where to put it", () => {
    for (const [text, kind, found] of [
      ["Merge 3f2a9bc1 now?", "a hash", "3f2a9bc1"],
      ["Merge e83c5163316f89bfbde7d9ab23ca2e25604af290?", "a hash", "e83c5163316f89bfbde7d9ab23ca2e25604af290"],
      ["Delete 123e4567-e89b-12d3-a456-426614174000?", "a long id", "123e4567-e89b-12d3-a456-426614174000"],
      ["Refund order cs_live_a1B2c3D4e5F6g7H8?", "a long id", "cs_live_a1B2c3D4e5F6g7H8"],
      ["Refund 550123456789012?", "a long id", "550123456789012"],
      ["Overwrite /etc/hosts?", "a path", "/etc/hosts"],
      ["Overwrite ~/notes?", "a path", "~/notes"],
      ["Change ./run?", "a path", "./run"],
      ["Change src/app.ts?", "a path", "src/app.ts"],
      ["Change packages/core/src?", "a path", "packages/core/src"],
      ["Change C:\\Users\\jo?", "a path", "C:\\Users\\jo"],
      ["Open https://example.com/a?", "a link", "https://example.com/a"],
      ["Run `make all`?", "code", "`make all`"],
      ["Use --force?", "a command", "--force"],
      ["May I run git push?", "a command", "git push"],
      ["Restart with systemctl?", "a command", "systemctl"],
    ] as const) {
      expect(() => check(text), text).toThrow(`the title contains ${kind} ("${found}"), which says nothing to a person who does not know this task. Name the thing in words and put this into the details`);
    }
  });

  it("may be about anything a person would write", () => {
    for (const text of [
      "Publish version 2.4.1 of the shop today?", "Send the invoice 2026-0117 over 1,240.50 € to Example Ltd?", "Is the office open 24/7 and/or on 24/12/2026?",
      "Merge the change to acme/web#12?", "Move example.com to the new server?", "Zahlungen über TCP/IP oder per Fax – was gilt für Größe & Maß?", "Should we move from Git to something else - or wait?",
      "Is the facade defaced?", "Call +43 1 234567?", "Reply to jo@example.com?", "Use the A4 or the B5 format?", "Upgrade Node.js to 24?", "Is 1/2 enough (n/a otherwise)?",
    ]) expect(check(text), text).toBe(text);
  });

  it("is counted in characters as people see them, and says how much is too much", () => {
    expect(check("ü".repeat(10), 10)).toHaveLength(10);
    expect(check("🙂".repeat(10), 10)).toBe("🙂".repeat(10));
    expect(() => check("x".repeat(13), 10)).toThrow("the title has 13 characters, 3 too many: at most 10. Say it shorter and put the rest into the details");
    expect(cut("🙂".repeat(12), 10)).toBe(`${"🙂".repeat(9)}…`);
    expect(cut("first line\nsecond", 40)).toBe("first line");
  });
});

describe("a question", () => {
  const question = { title: "Publish the new price list today?", background: "The supplier raised prices on Monday. The shop still sells at the old ones.", options: [{ label: "Publish", effect: "Customers see the new prices at once.", recommended: true }, { label: "Wait", effect: "The shop keeps selling below cost." }] };
  const asked = (extra: object = {}, options: Parameters<typeof setup>[0] = {}) => {
    const s = setup(options);
    const task = s.create();
    s.turn(task.id, { kind: "ask", decision: { ...question, ...extra } });
    return s.engine.activeDecision(task.id)!;
  };

  it("has a title, the background, what each option brings about, and the rest as details", () => {
    expect(asked({ details: "Commit 3f2a9bc1 in `src/prices.ts`" })).toMatchObject({ ...question, details: "Commit 3f2a9bc1 in `src/prices.ts`", options: [{ id: "1", ...question.options[0] }, { id: "2", ...question.options[1], recommended: false }] });
    expect(asked({ options: [] }).options).toEqual([]); // the answer is free text
  });

  it("is refused when somebody who comes to it cold could not answer it", () => {
    expect(() => asked({ title: "Publish the prices" })).toThrow(/must be a question and end with a question mark/);
    expect(() => asked({ title: `${"x".repeat(90)}?` })).toThrow(/the title of the question has 91 characters, 1 too many/);
    expect(() => asked({ title: undefined })).toThrow(/needs a title/);
    expect(() => asked({ background: " " })).toThrow(/needs a background: what this is about and why it comes now/);
    expect(() => asked({ background: "x".repeat(281) })).toThrow(/the background has 281 characters/);
    expect(() => asked({ background: "See src/prices.ts" })).toThrow(/the background contains a path/);
    const effect = (text?: string) => () => asked({ options: [question.options[0], { label: "Wait", effect: text }] });
    expect(effect()).toThrow('the option "Wait" needs an effect: what happens then');
    expect(effect("x".repeat(121))).toThrow(/the effect of "Wait" has 121 characters/);
    expect(effect("Nothing; run npm publish later")).toThrow(/the effect of "Wait" contains a command \("npm publish"\)/);
  });

  it("has the limits that are configured", () => {
    expect(() => asked({}, { texts: { background: 20 } })).toThrow(/at most 20/);
    expect(asked({ title: `${"x".repeat(120)}?` }, { texts: { questionTitle: 200 } }).title).toHaveLength(121);
  });
});

describe("what a task shows", () => {
  it("is a title that names its subject: whoever creates a task by program has to give a fitting one", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    const child = (input: object) => () => engine.createChildTask(c.turn.id, c.token, { goal: "Fix src/login.ts so that the test passes", ...input });
    expect(child({ goal: "Look at the login" })().title).toBe("Look at the login");
    expect(child({})).toThrow(/^the title, here the first line of the goal, contains a path .* put this into the goal$/);
    expect(child({ title: "Fix src/login.ts" })).toThrow(/^the title contains a path/);
    expect(child({ title: "x".repeat(91) })).toThrow(/the title has 91 characters/);
    expect(child({ title: "Repair the login" })().title).toBe("Repair the login");
    expect(() => createTask(engine, { goal: "g", title: "Deploy 3f2a9bc1" }, ci)).toThrow(/contains a hash/);
  });

  it("may be left to the goal by a person, and is cut then", () => {
    const { create } = setup();
    expect(create(`${"word ".repeat(30)}\nmore`).title).toMatch(/^word .*…$/);
    expect(create("Fix src/login.ts").title).toBe("Fix src/login.ts"); // it is their own
    expect(() => create("g", { title: "x".repeat(91) })).toThrow(/91 characters/);
  });

  it("is a result whose first line says what is different now", () => {
    const { engine, create, claim } = setup();
    const c = claim(create().id);
    const done = (result: string) => () => engine.endWith(c.turn.id, c.token, { kind: "done", result });
    expect(done("x".repeat(141))).toThrow(/the first line of the result has 141 characters/);
    expect(done("Changed src/login.ts")).toThrow(/the first line of the result contains a path/);
    done("Customers can log in again.\n\nChanged src/login.ts in 3f2a9bc1.")();
    engine.endTurn(c.turn.id, { exit: "ok" });
    expect(engine.getTask(c.turn.taskId)).toMatchObject({ state: "done", result: "Customers can log in again.\n\nChanged src/login.ts in 3f2a9bc1." });
  });

  it("has its limits in one place", () => {
    expect(TEXT_LIMITS).toEqual({ questionTitle: 90, background: 280, effect: 120, taskTitle: 90, resultLine: 140, instructions: 8000 });
  });
});

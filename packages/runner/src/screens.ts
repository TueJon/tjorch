import { CommandError, SCREEN, type AtScreen, type Chunk, type ScreenSize } from "@tjorch/core";

/** The screen a program runs on. */
export interface Screen {
  size(): ScreenSize;
  onData(listener: (data: string) => void): void;
  write(data: string): void;
  resize(size: ScreenSize): void;
  /** Has its program wait with printing, once a little has gathered. */
  pause(): void;
  resume(): void;
}

/** The server, as it sees one of the screens. */
interface View {
  /** The question that asked for it. */
  id: number;
  waiting: string;
  /** So much is on its way. */
  untaken: number;
  opened(size: ScreenSize): void;
  failed(err: Error): void;
}

interface Shown {
  /** Null as long as its program has not started. */
  screen: Screen | null;
  /** The end of all it has printed. */
  replay: string;
  view: View | null;
  paused: boolean;
}

const PIECE = 64 * 1024;

/**
 * The screens of the terminals that run here, and what the server sees of them. It sees each at most once, however many people
 * look, and is sent only as much as it takes: a program that prints faster than that waits. While nobody looks it waits for
 * nothing, and the end of what it prints is kept.
 */
export class Screens {
  private readonly shown = new Map<string, Shown>();

  constructor(private readonly send: (chunk: Chunk) => void) {}

  /** The program of a terminal is about to start. */
  expect(run: string): void {
    this.shown.set(run, { screen: null, replay: "", view: null, paused: false });
  }

  opened(run: string, screen: Screen): void {
    const shown = this.shown.get(run)!;
    shown.screen = screen;
    screen.onData((data) => {
      shown.replay = (shown.replay + data).slice(-SCREEN);
      if (!shown.view) return;
      shown.view.waiting += data;
      this.pass(shown);
    });
    this.begin(shown);
  }

  has(run: string): boolean {
    return this.shown.has(run);
  }

  /** Shows a screen from now on, as soon as there is one. What was kept of it is sent before this resolves. */
  show(id: number, run: string): Promise<ScreenSize> {
    return new Promise((opened, failed) => {
      const shown = this.shown.get(run)!;
      this.leave(shown);
      shown.view = { id, waiting: "", untaken: 0, opened, failed };
      this.begin(shown);
    });
  }

  hear(message: AtScreen): void {
    if (message.type === "input") return this.shown.get(message.run)?.screen?.write(message.data);
    if (message.type === "resize") return this.shown.get(message.run)?.screen?.resize(message.size);
    const shown = [...this.shown.values()].find(({ view }) => view?.id === message.id);
    if (!shown) return;
    if (message.type === "close") return this.leave(shown);
    shown.view!.untaken -= message.length;
    this.pass(shown);
  }

  /** Sends all that a program has printed, with what it still held back while it waited, whether it is taken or not: its end is said next. */
  flush(run: string): void {
    const shown = this.shown.get(run);
    if (!shown?.view) return;
    shown.view.untaken = -Infinity;
    this.pass(shown);
  }

  ended(run: string, why = "the terminal has ended"): void {
    this.shown.get(run)?.view?.failed(new CommandError("invalid_state", why));
    this.shown.delete(run);
  }

  /** The connection is lost, and with it everybody who looked. */
  lost(): void {
    for (const shown of this.shown.values()) this.leave(shown);
  }

  private begin(shown: Shown): void {
    const { screen, view } = shown;
    if (!screen || !view) return;
    view.waiting = shown.replay;
    this.pass(shown);
    view.opened(screen.size());
  }

  private pass(shown: Shown): void {
    const { view, screen } = shown;
    if (!view || !screen) return;
    while (view.waiting && view.untaken < SCREEN) {
      const data = view.waiting.slice(0, PIECE);
      view.waiting = view.waiting.slice(PIECE);
      view.untaken += data.length;
      this.send({ type: "chunk", id: view.id, data });
    }
    this.hold(shown, view.waiting !== "");
  }

  private hold(shown: Shown, paused: boolean): void {
    if (shown.paused === paused) return;
    shown.paused = paused;
    shown.screen?.[paused ? "pause" : "resume"]();
  }

  private leave(shown: Shown): void {
    shown.view?.failed(new CommandError("busy", "nobody looks at the terminal any more"));
    shown.view = null;
    this.hold(shown, false);
  }
}

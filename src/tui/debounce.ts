// One trailing-edge debounce, shared by the panes that capture or read after a
// selection settles (pipane.ts PiMirror, viewer.ts TranscriptViewer): a new
// schedule replaces the pending one, and cancel drops it.

export class Debounce {
  private timer: NodeJS.Timeout | undefined;

  /** Run `fn` after `ms`, replacing any pending run. The timer never keeps the process alive. */
  schedule(ms: number, fn: () => void): void {
    this.cancel();
    const t = setTimeout(() => {
      this.timer = undefined;
      fn();
    }, ms);
    t.unref?.();
    this.timer = t;
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

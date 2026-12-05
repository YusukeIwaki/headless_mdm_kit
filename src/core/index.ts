// Core runtime services (ARCHITECTURE §2.2, §12): outbound semaphore, single
// timer scheduler, and an in-process pub/sub for console streaming.
export class Semaphore {
  private active = 0;
  private waiters: Array<() => void> = [];
  constructor(private max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
    try { return await fn(); } finally {
      this.active--;
      this.waiters.shift()?.();
    }
  }
}

interface TimerEntry { id: string; udid: string; fireAt: number; cb: (id: string, udid: string) => void }

/** One real timer on the earliest deadline; deadlines persisted via TimerRepo by owner. */
export class Scheduler {
  private entries = new Map<string, TimerEntry>();
  private handle: ReturnType<typeof setTimeout> | undefined;
  schedule(id: string, udid: string, fireAt: number, cb: TimerEntry["cb"]): void {
    this.entries.set(id, { id, udid, fireAt, cb });
    this.rearm();
  }
  cancel(id: string): void { if (this.entries.delete(id)) this.rearm(); }
  private rearm(): void {
    if (this.handle) clearTimeout(this.handle);
    let next: TimerEntry | undefined;
    for (const e of this.entries.values()) if (!next || e.fireAt < next.fireAt) next = e;
    if (!next) return;
    const delay = Math.max(0, Math.min(next.fireAt - Date.now(), 2_147_483_647));
    this.handle = setTimeout(() => {
      const now = Date.now();
      for (const e of [...this.entries.values()]) {
        if (e.fireAt <= now) { this.entries.delete(e.id); try { e.cb(e.id, e.udid); } catch { /* actor logs */ } }
      }
      this.rearm();
    }, delay);
  }
  stop(): void { if (this.handle) clearTimeout(this.handle); }
}

/** Console stream fan-out. Transport (WS) subscribes with a send function. */
export class StreamBus {
  private subs = new Set<(msg: unknown) => void>();
  subscribe(fn: (msg: unknown) => void): () => void { this.subs.add(fn); return () => this.subs.delete(fn); }
  publish(msg: unknown): void { for (const fn of this.subs) { try { fn(msg); } catch { /* dead subscriber */ } } }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Cordis-style plugin context (clean-room reimplementation of the
// "everything is a plugin" system): services register under stable keys,
// plugins declare `inject` dependencies and activate when ready, every
// registration is a reversible effect.

export type Disposer = () => void;

export interface Plugin {
  name: string;
  inject?: string[];
  apply: (ctx: Context) => void | Disposer | Promise<void | Disposer>;
}

type Handler = (...args: any[]) => any;

export class Context {
  private services = new Map<string, unknown>();
  private listeners = new Map<string, Set<Handler>>();
  private pending: Plugin[] = [];
  private disposers: Disposer[] = [];

  /** Register a service under a stable key, e.g. ctx.provide('llm', svc). */
  provide(key: string, service: unknown): Disposer {
    if (this.services.has(key)) throw new Error(`service already provided: ${key}`);
    this.services.set(key, service);
    void this.activateReady();
    return () => { this.services.delete(key); };
  }

  get<T>(key: string): T {
    const svc = this.services.get(key);
    if (svc === undefined) throw new Error(`service not available: ${key}`);
    return svc as T;
  }

  has(key: string): boolean { return this.services.has(key); }

  /** Add a plugin; activates immediately if its inject deps are ready. */
  async plugin(p: Plugin): Promise<void> {
    this.pending.push(p);
    await this.activateReady();
  }

  private activating = false;
  private async activateReady(): Promise<void> {
    if (this.activating) return;
    this.activating = true;
    try {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const p of [...this.pending]) {
        if ((p.inject ?? []).every((k) => this.services.has(k))) {
          this.pending.splice(this.pending.indexOf(p), 1);
          const dispose = await p.apply(this);
          if (typeof dispose === 'function') this.disposers.push(dispose);
          progressed = true;
        }
      }
    }
    } finally { this.activating = false; }
    // plugins may have become ready during activation
    if (this.pending.some((p) => (p.inject ?? []).every((k) => this.services.has(k)))) {
      await this.activateReady();
    }
  }

  pendingPlugins(): string[] { return this.pending.map((p) => p.name); }

  /** Reversible effect registration (Cordis ctx.effect). */
  effect(fn: () => void | Disposer): Disposer {
    const dispose = fn();
    const d: Disposer = typeof dispose === 'function' ? dispose : () => {};
    this.disposers.push(d);
    return d;
  }

  on(event: string, handler: Handler): Disposer {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    set.add(handler);
    return () => { set.delete(handler); };
  }

  emit(event: string, ...args: unknown[]): void {
    for (const h of this.listeners.get(event) ?? []) h(...args);
  }

  /** Waterfall: handlers wrap `next()`; not calling next vetoes/short-circuits. */
  async waterfall<T>(event: string, value: T, final: (v: T) => Promise<T>): Promise<T> {
    const handlers = [...(this.listeners.get(event) ?? [])];
    const run = async (i: number, v: T): Promise<T> => {
      if (i >= handlers.length) return final(v);
      return handlers[i](v, (next: T) => run(i + 1, next));
    };
    return run(0, value);
  }

  async dispose(): Promise<void> {
    for (const d of this.disposers.reverse()) { try { d(); } catch { /* ignore */ } }
    this.disposers = [];
  }
}

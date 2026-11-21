import { EventEmitter } from 'node:events';

export interface ChildHandle {
  kill(signal: 'SIGTERM' | 'SIGKILL'): void;
  onExit(cb: (code: number | null, signal: string | null) => void): void;
  onOutput(cb: (chunk: string) => void): void;
}
export interface Clock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
  now(): number;
}
export const realClock: Clock = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t as NodeJS.Timeout), now: () => Date.now() };

export interface SupervisorDeps {
  launch(): ChildHandle;
  /** true when the server answers its health check */
  probe(): Promise<boolean>;
  log(line: string): void;
  clock?: Clock;
}
export interface SupervisorOptions {
  startupTimeoutMs: number;
  probeEveryMs: number;
  watchEveryMs: number;
  watchFailuresBeforeRestart: number;
  healthyForMs: number;
  backoffMs: number[];
  stopGraceMs: number;
}
export const DEFAULT_SUPERVISOR: SupervisorOptions = { startupTimeoutMs: 45_000, probeEveryMs: 400, watchEveryMs: 15_000, watchFailuresBeforeRestart: 3, healthyForMs: 60_000, backoffMs: [1_000, 2_000, 5_000, 10_000, 30_000, 60_000], stopGraceMs: 8_000 };

export type SupervisorState = 'stopped' | 'starting' | 'running' | 'backoff' | 'stopping';

/**
 * Keeps the local AgentHive server alive. It starts the server, waits until it answers, restarts it after a crash (waiting a little
 * longer each time it crashes straight away), restarts it if it stays up but stops answering, and stops it politely on quit.
 */
export class Supervisor extends EventEmitter {
  state: SupervisorState = 'stopped';
  restarts = 0;
  lastExit: { code: number | null; signal: string | null; at: number } | null = null;
  private child: ChildHandle | null = null;
  private gen = 0; // each launch gets a number, so a late event from an old child is ignored
  private timer: unknown = null;
  private startedAt = 0;
  private streak = 0; // quick crashes in a row
  private failures = 0;
  private readonly clock: Clock;
  private readonly opt: SupervisorOptions;

  constructor(
    private readonly deps: SupervisorDeps,
    opt: Partial<SupervisorOptions> = {},
  ) {
    super();
    this.opt = { ...DEFAULT_SUPERVISOR, ...opt };
    this.clock = deps.clock ?? realClock;
  }

  private set(state: SupervisorState) {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', state);
  }
  private clear() {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  start(): void {
    if (this.state !== 'stopped') return;
    this.launch();
  }

  private launch() {
    this.clear();
    const gen = ++this.gen;
    this.startedAt = this.clock.now();
    this.failures = 0;
    this.set('starting');
    let child: ChildHandle;
    try {
      child = this.deps.launch();
    } catch (e) {
      this.deps.log(`could not start the server: ${(e as Error).message}`);
      this.afterExit(gen, null, null);
      return;
    }
    this.child = child;
    child.onOutput((c) => this.emit('output', c));
    child.onExit((code, signal) => this.afterExit(gen, code, signal));
    this.waitUntilUp(gen);
  }

  private waitUntilUp(gen: number) {
    const tick = async () => {
      if (gen !== this.gen || this.state !== 'starting') return;
      let ok = false;
      try {
        ok = await this.deps.probe();
      } catch {
        ok = false;
      }
      if (gen !== this.gen || this.state !== 'starting') return;
      if (ok) {
        this.set('running');
        this.watch(gen);
        return;
      }
      if (this.clock.now() - this.startedAt > this.opt.startupTimeoutMs) {
        this.deps.log('the server did not answer in time; restarting it');
        this.child?.kill('SIGKILL');
        return; // its exit restarts it
      }
      this.timer = this.clock.setTimeout(() => void tick(), this.opt.probeEveryMs);
    };
    this.timer = this.clock.setTimeout(() => void tick(), 50);
  }

  private watch(gen: number) {
    const tick = async () => {
      if (gen !== this.gen || this.state !== 'running') return;
      let ok = false;
      try {
        ok = await this.deps.probe();
      } catch {
        ok = false;
      }
      if (gen !== this.gen || this.state !== 'running') return;
      this.failures = ok ? 0 : this.failures + 1;
      if (this.failures >= this.opt.watchFailuresBeforeRestart) {
        this.deps.log('the server stopped answering; restarting it');
        this.child?.kill('SIGKILL');
        return;
      }
      this.timer = this.clock.setTimeout(() => void tick(), this.opt.watchEveryMs);
    };
    this.timer = this.clock.setTimeout(() => void tick(), this.opt.watchEveryMs);
  }

  private afterExit(gen: number, code: number | null, signal: string | null) {
    if (gen !== this.gen) return;
    this.child = null;
    this.clear();
    if (this.state === 'stopping' || this.state === 'stopped') return;
    const now = this.clock.now();
    const stayedUp = now - this.startedAt >= this.opt.healthyForMs;
    this.streak = stayedUp ? 0 : this.streak + 1;
    this.lastExit = { code, signal, at: now };
    this.restarts++;
    const wait = this.opt.backoffMs[Math.min(this.streak - 1 < 0 ? 0 : this.streak - 1, this.opt.backoffMs.length - 1)]!;
    this.deps.log(`the server stopped (code ${code ?? '-'}, signal ${signal ?? '-'}); starting it again in ${Math.round(wait / 1000)} s`);
    this.set('backoff');
    this.emit('crash', { code, signal, restarts: this.restarts, retryInMs: wait });
    this.timer = this.clock.setTimeout(() => {
      if (this.state === 'backoff') this.launch();
    }, wait);
  }

  /** Stops the server: asks it to finish, and forces it only if it has not stopped after the grace period. */
  stop(): Promise<void> {
    if (this.state === 'stopped') return Promise.resolve();
    this.clear();
    const child = this.child;
    this.gen++; // ignore everything the old child does from now on
    this.set('stopping');
    if (!child) {
      this.set('stopped');
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.clear();
        this.child = null;
        this.set('stopped');
        resolve();
      };
      child.onExit(finish);
      try {
        child.kill('SIGTERM');
      } catch {
        finish();
        return;
      }
      this.timer = this.clock.setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        this.timer = this.clock.setTimeout(finish, 1_000);
      }, this.opt.stopGraceMs);
    });
  }
}

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Supervisor, type ChildHandle, type Clock, type SupervisorOptions } from '../src/supervisor';

const flush = () => new Promise<void>((r) => setImmediate(r));

class FakeClock implements Clock {
  t = 0;
  private n = 0;
  private q: { at: number; fn: () => void; id: number }[] = [];
  setTimeout(fn: () => void, ms: number) {
    const id = ++this.n;
    this.q.push({ at: this.t + ms, fn, id });
    return id;
  }
  clearTimeout(id: unknown) {
    this.q = this.q.filter((x) => x.id !== id);
  }
  now() {
    return this.t;
  }
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      this.q.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.q[0];
      if (!next || next.at > end) break;
      this.q.shift();
      this.t = next.at;
      next.fn();
      await flush();
    }
    this.t = end;
    await flush();
  }
}

class FakeChild implements ChildHandle {
  exits: ((c: number | null, s: string | null) => void)[] = [];
  kills: string[] = [];
  out: ((s: string) => void)[] = [];
  constructor(private readonly obeys: { term: boolean; kill: boolean } = { term: true, kill: true }) {}
  kill(sig: 'SIGTERM' | 'SIGKILL') {
    this.kills.push(sig);
    if ((sig === 'SIGTERM' && this.obeys.term) || (sig === 'SIGKILL' && this.obeys.kill)) queueMicrotask(() => this.exit(null, sig));
  }
  onExit(cb: (c: number | null, s: string | null) => void) {
    this.exits.push(cb);
  }
  onOutput(cb: (s: string) => void) {
    this.out.push(cb);
  }
  exit(code: number | null, sig: string | null = null) {
    for (const cb of [...this.exits]) cb(code, sig);
  }
}

function rig(opt: Partial<SupervisorOptions> = {}, obeys?: { term: boolean; kill: boolean }) {
  const clock = new FakeClock();
  const children: FakeChild[] = [];
  const logs: string[] = [];
  const probe = { answer: (n: number) => n >= 1, calls: 0 };
  const sup = new Supervisor(
    {
      clock,
      log: (l) => logs.push(l),
      launch: () => {
        const c = new FakeChild(obeys);
        children.push(c);
        return c;
      },
      probe: async () => {
        probe.calls++;
        return probe.answer(probe.calls);
      },
    },
    opt,
  );
  const states: string[] = [];
  sup.on('state', (s) => states.push(s));
  return { sup, clock, children, logs, probe, states };
}

describe('keeping the local server alive', () => {
  it('starts the server and reports running only once it answers', async () => {
    const r = rig();
    r.probe.answer = (n) => n >= 4;
    r.sup.start();
    r.sup.start(); // a second start does nothing
    assert.equal(r.children.length, 1);
    await r.clock.advance(100);
    assert.equal(r.sup.state, 'starting');
    await r.clock.advance(2000);
    assert.equal(r.sup.state, 'running');
    assert.deepEqual(r.states, ['starting', 'running']);
  });

  it('restarts after a crash, waiting longer each time it crashes straight away, and starts over once it has stayed up', async () => {
    const r = rig();
    r.sup.start();
    await r.clock.advance(1000);
    assert.equal(r.sup.state, 'running');
    const waits: number[] = [];
    r.sup.on('crash', (c) => waits.push(c.retryInMs));
    r.children[0]!.exit(1);
    assert.equal(r.sup.state, 'backoff');
    await r.clock.advance(999);
    assert.equal(r.children.length, 1, 'not before the wait is over');
    await r.clock.advance(2);
    assert.equal(r.children.length, 2);
    await r.clock.advance(500);
    // crashes again straight away, three times
    for (let i = 1; i <= 3; i++) {
      r.children.at(-1)!.exit(1);
      await r.clock.advance(61_000);
      await r.clock.advance(0);
    }
    assert.deepEqual(waits, [1000, 2000, 5000, 10_000]);
    assert.equal(r.sup.state, 'running');
    // stays up for two minutes, then crashes: the wait is back to the shortest
    await r.clock.advance(120_000);
    r.children.at(-1)!.exit(1);
    assert.equal(waits.at(-1), 1000);
    assert.equal(r.sup.restarts, 5);
    assert.deepEqual(r.sup.lastExit?.code, 1);
  });

  it('never waits more than the longest step', async () => {
    const r = rig({ backoffMs: [10, 20] });
    r.sup.start();
    const waits: number[] = [];
    r.sup.on('crash', (c) => waits.push(c.retryInMs));
    for (let i = 0; i < 5; i++) {
      await r.clock.advance(100);
      r.children.at(-1)!.exit(1);
      await r.clock.advance(100);
    }
    assert.deepEqual(waits, [10, 20, 20, 20, 20]);
  });

  it('kills and restarts a server that never answers', async () => {
    const r = rig({ startupTimeoutMs: 5000 });
    r.probe.answer = () => false;
    r.sup.start();
    await r.clock.advance(5600);
    assert.deepEqual(r.children[0]!.kills, ['SIGKILL']);
    assert.equal(r.sup.state, 'backoff');
    assert.match(r.logs.join('\n'), /did not answer in time/);
    await r.clock.advance(1500);
    assert.equal(r.children.length, 2);
  });

  it('restarts a server that stays up but stops answering', async () => {
    const r = rig({ watchEveryMs: 1000 });
    r.sup.start();
    await r.clock.advance(500);
    assert.equal(r.sup.state, 'running');
    r.probe.answer = () => false;
    await r.clock.advance(2500);
    assert.equal(r.sup.state, 'running', 'two misses in a row are forgiven');
    await r.clock.advance(100);
    assert.equal(r.children[0]!.kills[0], 'SIGKILL');
    assert.equal(r.sup.state, 'backoff');
    r.probe.answer = () => true;
    await r.clock.advance(1500);
    assert.equal(r.sup.state, 'running');
    assert.equal(r.children.length, 2);
  });

  it('a single missed check does not restart anything', async () => {
    const r = rig({ watchEveryMs: 1000 });
    r.sup.start();
    await r.clock.advance(500);
    let n = 0;
    r.probe.answer = () => ++n !== 2; // one miss, then fine
    await r.clock.advance(10_000);
    assert.equal(r.children.length, 1);
  });

  it('stops politely, does not restart afterwards, and forces a child that ignores the request', async () => {
    const r = rig();
    r.sup.start();
    await r.clock.advance(500);
    const done = r.sup.stop();
    await r.clock.advance(10);
    await done;
    assert.deepEqual(r.children[0]!.kills, ['SIGTERM']);
    assert.equal(r.sup.state, 'stopped');
    await r.clock.advance(120_000);
    assert.equal(r.children.length, 1, 'nothing starts it again');
    await r.sup.stop(); // stopping twice is fine

    const stubborn = rig({ stopGraceMs: 2000 }, { term: false, kill: true });
    stubborn.sup.start();
    await stubborn.clock.advance(500);
    const d2 = stubborn.sup.stop();
    await stubborn.clock.advance(1900);
    assert.deepEqual(stubborn.children[0]!.kills, ['SIGTERM']);
    await stubborn.clock.advance(200);
    await d2;
    assert.deepEqual(stubborn.children[0]!.kills, ['SIGTERM', 'SIGKILL']);
    assert.equal(stubborn.sup.state, 'stopped');
  });

  it('stopping during a back-off cancels the restart', async () => {
    const r = rig();
    r.sup.start();
    await r.clock.advance(500);
    r.children[0]!.exit(1);
    assert.equal(r.sup.state, 'backoff');
    await r.sup.stop();
    await r.clock.advance(60_000);
    assert.equal(r.children.length, 1);
    assert.equal(r.sup.state, 'stopped');
  });

  it('ignores a late message from a child it has already replaced', async () => {
    const r = rig();
    r.sup.start();
    await r.clock.advance(500);
    const old = r.children[0]!;
    old.exit(1);
    await r.clock.advance(1500);
    assert.equal(r.sup.state, 'running');
    old.exit(0); // the old one reports again
    assert.equal(r.sup.state, 'running');
    assert.equal(r.children.length, 2);
  });

  it('treats a program that cannot even be launched as a crash', async () => {
    const clock = new FakeClock();
    let tries = 0;
    const sup = new Supervisor({ clock, log: () => {}, probe: async () => true, launch: () => { tries++; throw new Error('ENOENT'); } });
    sup.start();
    assert.equal(sup.state, 'backoff');
    await clock.advance(1100);
    assert.equal(tries, 2);
    await sup.stop();
  });
});

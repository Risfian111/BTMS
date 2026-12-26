'use strict';

/**
 * Jam dan penjadwal manual untuk menjalankan SimulatorRunner secara
 * deterministik (uji otomatis, replay offline) tanpa menunggu waktu nyata.
 *
 *   const clock = new ManualClock(1_700_000_000_000);
 *   const scheduler = new ManualScheduler(clock);
 *   const runner = new SimulatorRunner({ config, clock, scheduler, seed: 1, onPayload });
 *   runner.start();
 *   scheduler.advance(5000);   // menjalankan 5 siklus 1 s
 */

class ManualClock {
  constructor(startMs = 0) {
    this.ms = startMs;
  }

  now() {
    return this.ms;
  }

  set(ms) {
    this.ms = ms;
  }

  advance(ms) {
    this.ms += ms;
    return this.ms;
  }
}

class ManualScheduler {
  /** @param {ManualClock} clock */
  constructor(clock) {
    this.clock = clock;
    this.timers = [];
    this.seq = 0;
  }

  setTimeout(fn, ms) {
    const handle = { fn, at: this.clock.now() + Math.max(0, ms), id: ++this.seq };
    this.timers.push(handle);
    return handle;
  }

  clearTimeout(handle) {
    const i = this.timers.indexOf(handle);
    if (i >= 0) this.timers.splice(i, 1);
  }

  pending() {
    return this.timers.length;
  }

  /** Majukan jam sejauh ms sambil menjalankan timer yang jatuh tempo berurutan. */
  advance(ms) {
    const end = this.clock.now() + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      if (next.at > this.clock.now()) this.clock.set(next.at);
      next.fn();
    }
    this.clock.set(end);
  }

  /** Lompatkan jam TANPA menjalankan timer (meniru event loop tertahan / laptop tidur). */
  jump(ms) {
    this.clock.advance(ms);
  }
}

module.exports = { ManualClock, ManualScheduler };

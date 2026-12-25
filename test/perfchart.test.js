'use strict';
const { test } = require('./harness');
const assert = require('assert');
const pc = require('../lib/analysis/perfchart');

test('perfchart: a period is 10 us, longer only when there would be too many or the bins are coarser', () => {
  assert.strictEqual(pc.periodNs(200000, 1000, 64), 10000);   // 20 periods
  assert.strictEqual(pc.periodNs(640000, 1000, 64), 10000);   // exactly as many as fit
  assert.strictEqual(pc.periodNs(650000, 1000, 64), 20000);
  assert.strictEqual(pc.periodNs(2000000, 1000, 64), 50000);
  assert.strictEqual(pc.periodNs(5000000, 1000, 64), 100000);
  assert.strictEqual(pc.periodNs(20000000, 1000, 64), 500000);
  assert.strictEqual(pc.periodNs(100000, 16384, 64), 20000);  // bins of 16 us: no finer than a bin
  assert.strictEqual(pc.periodNs(100000, 32768, 64), 50000);
});

test('perfchart: what a master got in each period, against what it needs', () => {
  // Bins of 2 us over 60 us: 1000 MB/s, but only 600 in the third period and 1300 in the fifth.
  const values = Array.from({ length: 30 }, (_, i) => (i >= 10 && i < 15 ? 600 : i >= 20 && i < 25 ? 1300 : 1000));
  const p = pc.periods({ values, ref: 1000, accesses: 900, bytes: 900 * 64 }, { binNs: 2000 }, 64);
  assert.strictEqual(p.bin, 10000);
  assert.strictEqual(p.sparse, false);
  assert.deepStrictEqual(p.wins.map((w) => w.state), ['ok', 'ok', 'short', 'ok', 'over', 'ok']);
  assert.deepStrictEqual(p.wins.map((w) => Math.round(w.got)), [1000, 1000, 600, 1000, 1300, 1000]);
  assert.strictEqual(p.wins[2].diff, -400);
  assert.deepStrictEqual([p.wins[2].from, p.wins[2].to, p.wins[2].n], [20000, 30000, 3]);
  // Within 5 % of the need is ok; just past it is not.
  const edge = pc.periods({ values: [950, 950, 950, 950, 950, 949, 949, 949, 949, 949, 1050, 1050, 1050, 1050, 1050, 1051, 1051, 1051, 1051, 1051], ref: 1000, accesses: 1, bytes: 1 }, { binNs: 2000 }, 64);
  assert.deepStrictEqual(edge.wins.map((w) => w.state), ['ok', 'short', 'ok', 'over']);
});

test('perfchart: bins that do not line up with the periods count for the part inside each', () => {
  // Bins of 4 us: the bin from 8 to 12 us lies half in the first period and half in the second.
  const p = pc.periods({ values: [1000, 1000, 2000, 1000, 1000], ref: 1000, accesses: 500, bytes: 32000 }, { binNs: 4000 }, 64);
  assert.strictEqual(p.wins.length, 2);
  assert.strictEqual(p.wins[0].got, (1000 * 8 + 2000 * 2) / 10);
  assert.strictEqual(p.wins[1].got, (2000 * 2 + 1000 * 8) / 10);
});

test('perfchart: only the measuring window counts, and not the time after the last access', () => {
  const values = Array.from({ length: 50 }, (_, i) => (i < 5 ? 0 : i >= 40 ? 0 : 1000));  // bins of 2 us: warm-up to 10 us, a tail from 80 us
  const s = { binNs: 2000, window: { fromNs: 10000, untilNs: 80000 } };
  const p = pc.periods({ values, ref: 1000, accesses: 1000, bytes: 64000 }, s, 64);
  assert.deepStrictEqual([p.t0, p.end, p.wins.length], [10000, 80000, 7]);
  assert.ok(p.wins.every((w) => w.state === 'ok'));
  // A master that stopped at 45 us is judged up to there; the 5 us left over are less than half a period.
  const q = pc.periods({ values, ref: 1000, until: 45000, accesses: 500, bytes: 32000 }, s, 64);
  assert.deepStrictEqual([q.end, q.wins.length, q.wins[q.wins.length - 1].to], [44000, 3, 40000]);
  // Without a window everything recorded counts: the warm-up shows as short.
  assert.strictEqual(pc.periods({ values, ref: 1000, accesses: 1000, bytes: 64000 }, { binNs: 2000 }, 64).wins[0].state, 'short');
});

test('perfchart: a master with accesses far apart has empty periods, not short ones, and an access is not split', () => {
  // 2 MB/s in 64-byte accesses is one about every 32 us. Bins of 4 us; an access in the bin from 8 to 12 us
  // (its middle, 10 us, is in the second period) and in the one from 44 to 48 us (the fifth).
  const values = Array.from({ length: 15 }, (_, i) => (i === 2 || i === 11 ? 16 : 0));  // 64 bytes in 4 us = 16 MB/s
  const p = pc.periods({ values, ref: 2, accesses: 2, bytes: 128 }, { binNs: 4000 }, 64);
  assert.strictEqual(p.sparse, true);
  assert.deepStrictEqual(p.wins.map((w) => w.state), ['empty', 'over', 'empty', 'empty', 'over', 'empty']);
  // The bin from 8 to 12 us straddles the first two periods: its access goes whole to the second, where its middle is.
  const q = pc.periods({ values: values.map((v, i) => (i === 2 ? 16 : 0)), ref: 2, accesses: 1, bytes: 64 }, { binNs: 4000 }, 64);
  assert.strictEqual(q.wins[0].state, 'empty');
  assert.strictEqual(q.wins[1].got * 10000 / 1000, 64);   // all 64 bytes
  // The same series for a master that needs 1000 MB/s is simply short.
  assert.ok(pc.periods({ values, ref: 1000, accesses: 2000, bytes: 128000 }, { binNs: 4000 }, 64).wins.every((w) => w.state === 'short'));
});

test('perfchart: the worst run has the most failing masters, then the busiest channel or memory', () => {
  const run = (name, fails, bus, mem, ok = true) => ({ name, ok, digest: ok ? { masters: [...Array(fails).fill({ check: 'fail' }), { check: 'pass' }, { off: true }], busiestBus: bus === null ? null : { use: bus }, busiestMemory: { use: mem } } : undefined });
  assert.strictEqual(pc.worstRun([run('a', 0, 0.6, 0.4), run('b', 2, 0.5, 0.3), run('c', 1, 0.99, 0.9)]).name, 'b');
  assert.strictEqual(pc.worstRun([run('a', 0, 0.6, 0.4), run('b', 0, 0.5, 0.7), run('c', 0, null, 0.65)]).name, 'b');
  assert.strictEqual(pc.worstRun([run('a', 0, 0.6, 0.4), run('x', 0, 0, 0, false)]).name, 'a');
  assert.strictEqual(pc.worstRun([run('x', 0, 0, 0, false)]), undefined);
});

test('perfchart: the Performance panel gets these functions, and they stand alone', () => {
  const html = require('../lib/webview/perfview').render('N', 'x', 't');
  for (const f of ['function periodNs(', 'function periods(', 'function worstRun(']) assert.ok(html.includes(f), f);
  assert.ok(!html.includes('are put here when the page is made'));
  // Their text alone, without this module around it, gives the same answers.
  const alone = new Function(pc.pageFunctions() + '\nreturn { periodNs, periods, worstRun };')();
  const t = { values: [1000, 1000, 400, 400, 400, 400, 400, 1000, 1000, 1000], ref: 1000, accesses: 100, bytes: 6400 };
  assert.deepStrictEqual(alone.periods(t, { binNs: 5000 }, 64), pc.periods(t, { binNs: 5000 }, 64));
  assert.strictEqual(alone.periodNs(650000, 1000, 64), 20000);
});

'use strict';
// A baseline and runs checked against it, a parameter calibrated to a measured figure, and sensitivity.
const assert = require('assert');
const { test, testAsync } = require('./harness');
const perf = require('../lib/analysis/perf');
const baseline = require('../lib/analysis/perfbaseline');
const cal = require('../lib/analysis/perfcalibrate');
const sens = require('../lib/analysis/perfsensitivity');
const limit = require('../lib/analysis/perflimit');
const vprun = require('../bin/vp-run.js');

const run = (o = {}) => perf.parseStats(JSON.stringify({
  format: 'vp-perf-stats', perfVersion: '1.12.0', complete: true, simTimeNs: 100000,
  verdict: o.fail ? 'fail' : 'pass', failed: o.fail ? ['cpu'] : [], passed: [],
  initiators: [
    { name: 'platform.cpu', label: 'cpu', reads: 1, writes: 1, bandwidthMBps: o.cpu || 8000, latencyNs: { mean: 60, p50: 50, p99: o.p99 || 400, max: 500 },
      check: { result: o.fail ? 'fail' : 'pass', reasons: [], requiredMBps: 7000 } },
    { name: 'platform.display', label: 'display', reads: 1, writes: 0, bandwidthMBps: 6000, latencyNs: { mean: 60, p50: 50, p99: 300, max: 400 }, check: { result: 'pass', reasons: [], requiredMBps: 6000 } },
  ],
  buses: [{ name: 'platform.bus', topology: 'shared', requestUtilization: 0.5, responseUtilization: o.resp || 0.7, channels: {}, masters: {} }],
  memories: [{ name: 'platform.ddr', bandwidthMBps: o.ddr || 14000, dataBusUtilization: 0.55, rowHitRate: 0.6, serviceNs: { mean: 40, p99: 300 } }],
}));

test('perfbaseline: a run is checked against the figures and tolerances of a baseline', () => {
  const b = baseline.make(run(), { platform: 'soc.platform.json', created: 'then' });
  assert.strictEqual(b.format, 'vp-perf-baseline');
  assert.strictEqual(b.metrics['initiators.cpu.bandwidthMBps'], 8000);
  assert.strictEqual(b.metrics['buses.bus.responseUtilization'], 0.7);
  assert.deepStrictEqual(b.masters, { cpu: 'pass', display: 'pass' });
  assert.strictEqual(baseline.toleranceOf(b, 'initiators.cpu.latencyNs.p99'), 15); // by the end of its path
  assert.strictEqual(baseline.toleranceOf(b, 'initiators.cpu.bandwidthMBps'), 5);
  assert.deepStrictEqual(baseline.parse(JSON.stringify(b)), JSON.parse(JSON.stringify(b)));
  assert.throws(() => baseline.parse('{"format":"other"}'), /not a performance baseline/);
  const same = baseline.check(b, run({ cpu: 8200, p99: 440 }));
  assert.ok(same.ok && same.counts.same === Object.keys(b.metrics).length);
  // worse: less bandwidth, a busier channel; better: lower latency; neither way: the memory's own rate
  const r = baseline.check(b, run({ cpu: 7000, p99: 300, resp: 0.8, ddr: 12000 }));
  assert.strictEqual(r.ok, false);
  const state = Object.fromEntries(r.rows.map((x) => [x.metric, x.state]));
  assert.strictEqual(state['initiators.cpu.bandwidthMBps'], 'worse');
  assert.strictEqual(state['initiators.cpu.latencyNs.p99'], 'better');
  assert.strictEqual(state['buses.bus.responseUtilization'], 'worse'); // +10 points
  assert.strictEqual(state['memories.ddr.bandwidthMBps'], 'changed');
  assert.strictEqual(r.failures.length, 2);
  assert.ok(r.failures.some((f) => /^worse: initiators.cpu.bandwidthMBps: 8000 → 7000 \(-13%, tolerance 5\)/.test(f)));
  assert.ok(r.failures.some((f) => /\+10 points/.test(f)));
  assert.strictEqual(r.notes.length, 2);
  assert.strictEqual(baseline.check(b, run({ cpu: 7000, p99: 300, resp: 0.8, ddr: 12000 }), { strict: true }).failures.length, 4);
  // a master that no longer gets what it needs fails whatever the figures say
  const flip = baseline.check(b, run({ fail: true }));
  assert.ok(!flip.ok && /cpu met its needs in the baseline and does not now/.test(flip.failures[0]));
  // a tolerance of its own
  b.tolerance.metrics['initiators.cpu.bandwidthMBps'] = 20;
  assert.ok(baseline.check(b, run({ cpu: 7000 })).ok);
  const md = baseline.markdown(r, { name: 'soc', baselineFile: 'soc.perf-baseline.json' });
  assert.ok(md.includes('**FAIL**: 2 figures are off the baseline.') && md.includes('| buses.bus.responseUtilization | 0.7 | 0.8 | +10 pt | 5 pt | **worse** |'));
  assert.ok(baseline.fileFor('/x/soc.platform.json').endsWith('/x/soc.perf-baseline.json'));
});

testAsync('perfcalibrate: the value at which the model gives what was measured', async () => {
  assert.deepStrictEqual(cal.parseTarget('memories.ddr.bandwidthMBps=11200'), { metric: 'memories.ddr.bandwidthMBps', value: 11200 });
  assert.throws(() => cal.parseTarget('nothing'), /METRIC=NUMBER/);
  // the memory's rate falls as tCL rises: 16000 - 100 * tCL
  const model = async (v) => ({ ok: true, seconds: 0.1, stats: run({ ddr: 16000 - 100 * v }) });
  const tried = [];
  const r = await cal.calibrate({ spec: limit.parseSpec('ddr.tCL=1..100'), target: { metric: 'memories.ddr.bandwidthMBps', value: 12350 }, tolerance: 0.5,
    run: (v) => { tried.push(v); return model(v); } });
  assert.strictEqual(r.outcome, 'found');
  assert.ok(Math.abs(r.value - 36.5) <= 1 && Math.abs(r.error) <= 0.5, `${r.value}`);
  assert.ok(tried.length <= 6, `${tried.length} runs`); // a straight line is found at once
  assert.ok(/ddr\.tCL = 3[67] gives 123\d\d \([-+]0\.\d% of the 12350 measured\)\./.test(r.text), r.text);
  const out = await cal.calibrate({ spec: limit.parseSpec('ddr.tCL=1..10'), target: { metric: 'memories.ddr.bandwidthMBps', value: 9000 }, run: model });
  assert.strictEqual(out.outcome, 'outside');
  assert.strictEqual(out.value, 10);
  assert.ok(/does not reach 9000 between 1 and 10/.test(out.text));
  // a step too coarse to get within the tolerance
  const coarse = await cal.calibrate({ spec: limit.parseSpec('ddr.tCL=0..100:50'), target: { metric: 'memories.ddr.bandwidthMBps', value: 12350 }, tolerance: 0.1, run: model });
  assert.deepStrictEqual([coarse.outcome, coarse.value], ['closest', 50]);
  const none = await cal.calibrate({ spec: limit.parseSpec('ddr.tCL=1..10'), target: { metric: 'memories.nothing.bandwidthMBps', value: 1 }, run: model });
  assert.strictEqual(none.outcome, 'failed');
  assert.ok(/is not in the statistics/.test(none.text));
  const md = cal.markdown(r, { name: 'soc.platform.json' });
  assert.ok(md.includes('To keep it, set `"tCL": ') && md.includes('second measurement'));
});

test('perfsensitivity: each parameter down and up, and which change the figures most', () => {
  const p = sens.plan([{ param: 'bus.clock_mhz', value: 1000 }, { param: 'cpu.max_outstanding', value: 2 }, { param: 'cpu.read_ratio', value: 0.9 }, { param: 'ddr.tRFC_ns', value: 0 }, { param: 'x.one', value: 1 }], 20);
  assert.deepStrictEqual(p.skipped, ['ddr.tRFC_ns']);
  assert.deepStrictEqual(p.runs.map((r) => [r.param, r.side, r.value]), [[null, null, null], ['bus.clock_mhz', 'low', 800], ['bus.clock_mhz', 'high', 1200],
    ['cpu.max_outstanding', 'low', 1], ['cpu.max_outstanding', 'high', 3], ['cpu.read_ratio', 'low', 0.72], ['cpu.read_ratio', 'high', 1], ['x.one', 'high', 2]]);
  assert.throws(() => sens.plan([], 0), /between 0 and 100/);
  const results = new Map([[0, { ok: true, stats: run() }], [1, { ok: true, stats: run({ cpu: 6400, fail: true }) }], [2, { ok: true, stats: run({ cpu: 9000 }) }],
    [3, { ok: true, stats: run({ cpu: 7900 }) }], [4, { ok: true, stats: run({ p99: 500 }) }], [5, { ok: true, stats: run() }], [6, { ok: true, stats: run() }], [7, { ok: false, error: 'timed out' }]]);
  const a = sens.analyze(p, results, undefined, 20);
  assert.deepStrictEqual(a.params.map((x) => x.param), ['bus.clock_mhz', 'cpu.max_outstanding', 'cpu.read_ratio', 'x.one']);
  assert.deepStrictEqual([a.params[0].swing, a.params[0].metric, a.params[0].flips], [20, 'initiators.cpu.bandwidthMBps', 1]);
  assert.deepStrictEqual([a.params[1].swing, a.params[1].metric], [25, 'initiators.cpu.latencyNs.p99']);
  assert.deepStrictEqual(a.flips, [{ param: 'bus.clock_mhz', side: 'low', value: 800, failed: ['cpu'], fixed: [] }]);
  assert.deepStrictEqual(a.failedRuns, [{ param: 'x.one', side: 'high', value: 2, error: 'timed out' }]);
  const bw = a.metrics.find((m) => m.metric === 'initiators.cpu.bandwidthMBps');
  assert.deepStrictEqual([bw.base, bw.rows[0].param, bw.rows[0].lowChange, bw.rows[0].highChange], [8000, 'bus.clock_mhz', -20, 12.5]);
  const md = sens.markdown(a, { name: 'soc.platform.json' });
  assert.ok(md.includes('- `bus.clock_mhz` at 800 (−20%): cpu no longer gets what it needs'));
  assert.ok(md.includes('| `bus.clock_mhz` | 1000 | 20% | initiators.cpu.bandwidthMBps |'));
  assert.ok(md.includes('Changes nothing by more than 1%: `cpu.read_ratio`, `x.one`'));
  assert.ok(/\| `bus\.clock_mhz` \| 6400 \| −20% \| 9000 \| \+1[23]% \|/.test(md));
  assert.ok(sens.csv(a).split('\n')[1].startsWith('bus.clock_mhz,initiators.cpu.bandwidthMBps,8000,800,6400,-20,1200,9000,12.5'));
  assert.throws(() => sens.analyze(p, new Map([[0, { ok: false, error: 'no simulator' }]])), /as it is failed: no simulator/);
  assert.deepStrictEqual(sens.runFiles(p.runs[1], '/o'), { overrides: [{ instance: 'bus', param: 'clock_mhz', value: 800 }], outFile: '/o/run-1-bus.clock_mhz-low.json' });
});

testAsync('perfsensitivity: the pool runs so many at a time and stops when asked', async () => {
  let live = 0;
  let most = 0;
  const done = [];
  await sens.pool([1, 2, 3, 4, 5, 6], 2, async (x) => { live++; most = Math.max(most, live); await new Promise((r) => setTimeout(r, 5)); live--; done.push(x); });
  assert.deepStrictEqual([most, done.length], [2, 6]);
  const sig = { aborted: false };
  const some = [];
  await sens.pool([1, 2, 3, 4], 1, async (x) => { some.push(x); if (x === 2) sig.aborted = true; }, sig);
  assert.deepStrictEqual(some, [1, 2]);
});

test('vp-run: the options of the baseline, --perf-calibrate and --perf-sensitivity', () => {
  const b = vprun.parseArgs(['--perf', '--baseline', 'b.json', '--strict', 'p.platform.json']);
  assert.deepStrictEqual([b.baseline, b.strict], ['b.json', true]);
  assert.throws(() => vprun.parseArgs(['--baseline', 'b.json', 'p.platform.json']), /go with --perf/);
  const c = vprun.parseArgs(['--perf-calibrate', 'ddr.tCL=10..40', '--target', 'memories.ddr.bandwidthMBps=15000', '--tolerance', '2', 'p.platform.json']);
  assert.deepStrictEqual([c.perfCalibrate.param, c.target, c.tolerance], ['ddr.tCL', { metric: 'memories.ddr.bandwidthMBps', value: 15000 }, 2]);
  assert.throws(() => vprun.parseArgs(['--perf-calibrate', 'ddr.tCL=10..40', 'p.platform.json']), /needs --target/);
  assert.throws(() => vprun.parseArgs(['--target', 'a.b.c=1', 'p.platform.json']), /goes with --perf-calibrate/);
  const s = vprun.parseArgs(['--perf-sensitivity', '--percent', '10', '--params', 'bus.clock_mhz, ddr.tCL', '--metrics', 'initiators.cpu.bandwidthMBps', 'p.platform.json']);
  assert.deepStrictEqual([s.perfSensitivity, s.percent, s.sensParams, s.sensMetrics], [true, 10, ['bus.clock_mhz', 'ddr.tCL'], ['initiators.cpu.bandwidthMBps']]);
  assert.throws(() => vprun.parseArgs(['--perf-sensitivity', '--percent', '150', 'p.platform.json']), /between 0 and 100/);
});

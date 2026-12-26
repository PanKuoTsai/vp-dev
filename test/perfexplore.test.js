'use strict';
// Uncertainty, the least that still works, a sweep as a grid, which results the diagram shows, and the architecture document.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, testAsync } = require('./harness');
const core = require('../lib/platform/core');
const perf = require('../lib/analysis/perf');
const unc = require('../lib/analysis/perfuncertainty');
const mini = require('../lib/analysis/perfminimize');
const chart = require('../lib/analysis/perfchart');
const overlay = require('../lib/analysis/perfoverlay');
const limit = require('../lib/analysis/perflimit');
const archdoc = require('../lib/generate/archdoc');
const cmp = require('../lib/analysis/perfcompare');
const vprun = require('../bin/vp-run.js');

const run = (o = {}) => perf.parseStats(JSON.stringify({
  format: 'vp-perf-stats', perfVersion: '1.12.0', complete: true, simTimeNs: 100000, verdict: o.fail ? 'fail' : 'pass', failed: o.fail ? ['cpu'] : [], passed: [],
  initiators: [
    { name: 'platform.cpu', label: 'cpu', reads: 1, writes: 1, bandwidthMBps: o.cpu || 8000, latencyNs: { mean: 60, p50: 50, p99: o.p99 || 400, max: 500 }, check: { result: o.fail ? 'fail' : 'pass', reasons: [], requiredMBps: 7000 } },
    { name: 'platform.display', label: 'display', reads: 1, writes: 0, bandwidthMBps: 6000, latencyNs: { mean: 60, p50: 50, p99: 300, max: 400 }, check: { result: 'pass', reasons: [], requiredMBps: 6000 } },
  ],
  buses: [{ name: 'platform.bus', topology: 'shared', requestUtilization: 0.5, responseUtilization: 0.7, channels: {}, masters: {} }],
  memories: [{ name: 'platform.ddr', bandwidthMBps: 14000, dataBusUtilization: 0.55, rowHitRate: 0.6, serviceNs: { mean: 40, p99: 300 } }],
}));

test('perfuncertainty: ranges, and combinations that cover every range evenly and repeat with the seed', () => {
  assert.deepStrictEqual(unc.parseRange('bus.clock_mhz=800..1200'), { param: 'bus.clock_mhz', low: 800, high: 1200 });
  assert.throws(() => unc.parseRange('clock=1..2'), /MODULE\.PARAM=LOW\.\.HIGH/);
  assert.throws(() => unc.parseRange('a.b=3..2'), /HIGH must be above LOW/);
  const r = unc.rangesFor([{ param: 'bus.clock_mhz', value: 1000 }, { param: 'cpu.max_outstanding', value: 2 }, { param: 'cpu.read_ratio', value: 0.9 }, { param: 'ddr.tRFC_ns', value: 0 }, { param: 'ddr.tCL', value: 22 }],
    20, [{ param: 'ddr.tCL', low: 10, high: 40 }]);
  assert.deepStrictEqual(r.skipped, ['ddr.tRFC_ns']);
  assert.deepStrictEqual(r.ranges.map((x) => [x.param, x.low, x.high, x.whole]), [['bus.clock_mhz', 800, 1200, true], ['cpu.max_outstanding', 1, 3, true], ['cpu.read_ratio', 0.72, 1, false], ['ddr.tCL', 10, 40, true]]);
  assert.throws(() => unc.rangesFor([{ param: 'a.b', value: 1 }], 20, [{ param: 'c.d', low: 1, high: 2 }]), /is not one of the parameters/);
  const p = unc.plan(r.ranges, 20, 7);
  assert.strictEqual(p.runs.length, 21);
  assert.deepStrictEqual(p.runs[0].values, {});
  // every twentieth of a continuous range is used exactly once
  const slices = p.runs.slice(1).map((x) => Math.min(19, Math.floor(x.at['cpu.read_ratio'] * 20))).sort((a, b) => a - b);
  assert.deepStrictEqual(slices, Array.from({ length: 20 }, (_, i) => i));
  for (const x of p.runs.slice(1)) {
    assert.ok(Number.isInteger(x.values['bus.clock_mhz']) && x.values['bus.clock_mhz'] >= 800 && x.values['bus.clock_mhz'] <= 1200);
    assert.ok([1, 2, 3].includes(x.values['cpu.max_outstanding']));
  }
  assert.deepStrictEqual(unc.plan(r.ranges, 20, 7).runs, p.runs);
  assert.notDeepStrictEqual(unc.plan(r.ranges, 20, 8).runs, p.runs);
  assert.deepStrictEqual(unc.runFiles(p.runs[0], '/o'), { overrides: [], outFile: '/o/run-0-base.json' });
  assert.strictEqual(unc.runFiles(p.runs[3], '/o').overrides.length, 4);
  assert.strictEqual(Math.round(unc.rankCorrelation([1, 2, 3, 4, 5], [10, 20, 25, 40, 90]) * 100), 100);
  assert.strictEqual(Math.round(unc.rankCorrelation([1, 2, 3, 4, 5], [9, 7, 5, 3, 1]) * 100), -100);
});

test('perfuncertainty: how often it holds, how the figures spread, and what the failing runs have in common', () => {
  const ranges = unc.rangesFor([{ param: 'bus.clock_mhz', value: 1000 }, { param: 'ddr.tCL', value: 22 }], 20).ranges;
  const p = unc.plan(ranges, 40, 1);
  // the cpu's rate follows the bus clock, and it fails below 900 MHz; tCL changes nothing
  const results = new Map(p.runs.map((r) => {
    const mhz = r.index ? r.values['bus.clock_mhz'] : 1000;
    return [r.index, { ok: true, stats: run({ cpu: 8 * mhz, fail: mhz < 900 }) }];
  }));
  results.set(40, { ok: false, error: 'timed out' });
  const a = unc.analyze(p, results);
  assert.strictEqual(a.runs, 39);
  assert.deepStrictEqual(a.failedRuns, [{ index: 40, error: 'timed out' }]);
  assert.ok(a.passRate > 0.6 && a.passRate < 0.9, String(a.passRate));
  assert.deepStrictEqual(a.masters.map((m) => m.label), ['cpu', 'display']);
  assert.strictEqual(a.masters[1].rate, 1);
  assert.strictEqual(a.masters[0].passes, a.passes);
  assert.deepStrictEqual(a.blame.map((b) => [b.param, b.side]), [['bus.clock_mhz', 'low']]);
  const bw = a.metrics.find((m) => m.metric === 'initiators.cpu.bandwidthMBps');
  assert.ok(bw.base === 8000 && bw.min >= 6400 && bw.max <= 9600 && bw.p5 < bw.median && bw.median < bw.p95);
  assert.deepStrictEqual([bw.drivers[0].param, bw.drivers[0].correlation > 0.99], ['bus.clock_mhz', true]);
  assert.ok(/^Every master gets what it needs in \d+ of 39 combinations \(\d+%\): cpu in \d+%\.$/.test(unc.describe(a)));
  const md = unc.markdown(a, { name: 'soc.platform.json' });
  assert.ok(md.includes('| `bus.clock_mhz` | 0.') && md.includes('| low |') && md.includes('`bus.clock_mhz` ↑') && md.includes('1 combination could not be run (timed out)'));
  assert.ok(unc.csv(a).startsWith('run,bus.clock_mhz,ddr.tCL,verdict,failed,initiators.cpu.bandwidthMBps'));
  const all = unc.analyze(p, new Map(p.runs.map((r) => [r.index, { ok: true, stats: run() }])));
  assert.strictEqual(unc.describe(all), 'Every master gets what it needs in all 40 combinations.');
  assert.throws(() => unc.analyze(p, new Map([[0, { ok: false, error: 'no simulator' }]])), /no run gave statistics: no simulator/);
});

testAsync('perfminimize: several parameters taken down one after the other as far as it still holds', async () => {
  // holds while clock * width >= 8000 and the queue is at least 4
  const holds = (v) => v['bus.clock_mhz'] * v['bus.data_bytes'] >= 8000 && v['bus.queue'] >= 4;
  const model = async (v) => ({ ok: true, seconds: 0, stats: run({ fail: !holds(v) }) });
  const specs = [limit.parseSpec('bus.clock_mhz=200..1000:50'), limit.parseSpec('bus.data_bytes=4..16'), limit.parseSpec('bus.queue=1..8')];
  const steps = [];
  const r = await mini.minimize({ specs, current: { 'bus.clock_mhz': 1000, 'bus.data_bytes': 16, 'bus.queue': 8 }, run: model, onStep: (s) => steps.push(s) });
  assert.strictEqual(r.outcome, 'found');
  assert.deepStrictEqual(r.values, { 'bus.clock_mhz': 500, 'bus.data_bytes': 16, 'bus.queue': 4 }); // the first one gets the room
  assert.ok(holds(r.values));
  assert.deepStrictEqual(r.start, { 'bus.clock_mhz': 1000, 'bus.data_bytes': 16, 'bus.queue': 8 });
  assert.ok(steps.some((s) => s.param === 'bus.clock_mhz' && s.from === 1000 && s.to === 500 && /cpu does not get what it needs/.test(s.note)));
  assert.ok(/Still holds with bus\.clock_mhz 500, bus\.data_bytes 16, bus\.queue 4 \(2 of 3 taken down, \d+ runs\)\./.test(r.text));
  // another order ends at another combination that holds
  const other = await mini.minimize({ specs: [specs[1], specs[0], specs[2]], current: { 'bus.clock_mhz': 1000, 'bus.data_bytes': 16, 'bus.queue': 8 }, run: model });
  assert.deepStrictEqual(other.values, { 'bus.data_bytes': 8, 'bus.clock_mhz': 1000, 'bus.queue': 4 });
  // a parameter at the floor of its range, and one whose value is outside it (starts at the top)
  const floor = await mini.minimize({ specs: [limit.parseSpec('bus.queue=4..8')], current: { 'bus.queue': 99 }, run: async (v) => model(Object.assign({ 'bus.clock_mhz': 1000, 'bus.data_bytes': 16 }, v)) });
  assert.deepStrictEqual([floor.start['bus.queue'], floor.values['bus.queue'], floor.steps[0].note], [8, 4, 'the floor of its range']);
  const none = await mini.minimize({ specs, current: { 'bus.clock_mhz': 300, 'bus.data_bytes': 16, 'bus.queue': 8 }, run: model });
  assert.strictEqual(none.outcome, 'none');
  assert.ok(/does not hold: cpu does not get what it needs/.test(none.text));
  const md = mini.markdown(r, { name: 'soc.platform.json' });
  assert.ok(md.includes('| `bus.clock_mhz` | 1000 | **500** | 50% | 200 |') && md.includes('"clock_mhz": 500') && md.includes('another order ends at another combination'));
});

test('perfchart: a sweep over two parameters as a grid with the failing combinations marked', () => {
  const runs = [];
  let index = 0;
  for (const t of ['shared', 'crossbar']) for (const n of [4, 8, 16]) {
    runs.push({ index: index++, ok: true, label: `bus.topology=${t}, cpu.max_outstanding=${n}`, values: { 'bus.topology': t, 'cpu.max_outstanding': n },
      verdict: t === 'shared' && n === 16 ? 'fail' : 'pass', failed: t === 'shared' && n === 16 ? ['display'] : [], metrics: { m: (t === 'shared' ? 100 : 200) * n } });
  }
  runs[1].ok = false; runs[1].error = 'timed out';
  const g = chart.sweepGrid(runs, 'm', 'cpu.max_outstanding', 'bus.topology', [{ name: 'm (bus.topology=crossbar, cpu.max_outstanding=4)', ok: false }]);
  assert.deepStrictEqual([g.xs, g.ys, g.min, g.max], [[4, 8, 16], ['shared', 'crossbar'], 400, 3200]);
  assert.deepStrictEqual(g.cells[0].map((c) => [c.value, c.level, c.fail]), [[400, 0, false], [undefined, 0, true], [1600, 2, true]]);
  assert.deepStrictEqual(g.cells[1].map((c) => [c.value, c.level, c.fail]), [[800, 0, true], [1600, 2, false], [3200, 4, false]]);
  assert.ok(/timed out/.test(g.cells[0][1].why) && /display short of what it needs/.test(g.cells[0][2].why) && /check failed: m/.test(g.cells[1][0].why));
  assert.strictEqual(chart.sweepGrid(runs.slice(0, 4), 'm', 'cpu.max_outstanding', 'bus.topology', []).cells[1][1], null);
  // the page gets its text
  assert.ok(chart.pageFunctions().includes('function sweepGrid('));
  assert.strictEqual(new Function(`${chart.sweepGrid.toString()}; return sweepGrid;`)()(runs, 'm', 'cpu.max_outstanding', 'bus.topology', []).cells[1][2].level, 4);
});

test('perfoverlay: the last experiment and the runs of the platform\'s newest sweeps can be chosen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-pick-'));
  try {
    const p = path.join(dir, 'soc.platform.json');
    fs.writeFileSync(p, '{}');
    assert.deepStrictEqual(overlay.choices(p), []);
    assert.strictEqual(overlay.pick(p, 'last'), null);
    const res = path.join(dir, 'perf-results');
    fs.mkdirSync(path.join(res, 'sweep-1'), { recursive: true });
    fs.mkdirSync(path.join(res, 'other-1'));
    fs.writeFileSync(path.join(res, 'soc.perf.json'), JSON.stringify(run()));
    fs.writeFileSync(path.join(res, 'sweep-1', 'run-0.json'), JSON.stringify(run({ cpu: 5000 })));
    fs.writeFileSync(path.join(res, 'sweep-1', 'run-1.json'), JSON.stringify(run({ cpu: 6000 })));
    fs.writeFileSync(path.join(res, 'sweep-1', 'results.json'), JSON.stringify({ format: 'vp-perf-sweep', platform: 'soc.platform.json',
      runs: [{ index: 0, ok: true, label: 'cpu.max_outstanding=4', file: 'run-0.json' }, { index: 1, ok: true, label: 'cpu.max_outstanding=8', file: 'run-1.json' }, { index: 2, ok: false, label: 'x', file: 'run-2.json' }] }));
    fs.writeFileSync(path.join(res, 'other-1', 'results.json'), JSON.stringify({ format: 'vp-perf-sweep', platform: 'another.platform.json', runs: [{ index: 0, ok: true, label: 'y' }] }));
    assert.deepStrictEqual(overlay.choices(p).map((c) => [c.id, c.label]), [['last', 'the last experiment'], ['sweep-1/run-0.json', 'sweep-1: cpu.max_outstanding=4'], ['sweep-1/run-1.json', 'sweep-1: cpu.max_outstanding=8']]);
    const one = overlay.pick(p, 'sweep-1/run-1.json');
    assert.deepStrictEqual([one.id, one.stats.initiators[0].bandwidthMBps, one.choices.length], ['sweep-1/run-1.json', 6000, 3]);
    assert.strictEqual(overlay.pick(p, 'gone/run-9.json').id, 'last'); // what was chosen is no longer there
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('archdoc: a platform as a document with its diagram, masters, buses, memories and address map', () => {
  const file = path.join(__dirname, '..', 'templates', 'perf', 'smmu.platform.json');
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  const a = core.analyze(d);
  const b = archdoc.build(d, a, { name: 'smmu.platform.json', svgFile: 'smmu.architecture.svg', stats: run(), statsNote: 'Run of today.' });
  assert.ok(b.md.startsWith('# smmu\n\nArchitecture exploration example'));
  assert.ok(b.md.includes('![Block diagram](smmu.architecture.svg)'));
  assert.ok(b.md.includes('| `gpu` | random, 50% reads | 0x1000_0000 – 0x1FFF_FFFF | 64 B | 3000 | 2900 | 16 | mmu → bus |'));
  assert.ok(b.md.includes('| `bus` | shared | 1000 | 16 | 2 | round_robin | display, dma, mmu | ddr |'));
  assert.ok(b.md.includes('| `mmu` | address translation | tlb_entries 128,') && b.md.includes('| gpu |'));
  assert.ok(b.md.includes('| `ddr` | dram_ctrl | 0x0 – 0x3FFF_FFFF | 1 GiB |'));
  assert.ok(b.md.includes('## Results of the last performance run\n\nRun of today.') && b.md.includes('### Masters'));
  assert.ok(!b.md.includes('perf_stats'));
  // a picture that stands on its own, and a page that holds it
  assert.ok(b.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" class="diagram"') && b.svg.includes('<style>') && !/var\(--/.test(b.svg) && !/ style="/.test(b.svg));
  assert.ok(b.html.includes('<div class="fig" role="img" aria-label="Block diagram"><svg xmlns') && !/<script|<img|https?:\/\/(?!www\.w3\.org)/.test(b.html));
  assert.ok(cmp.html('![x](a.png)', 't').includes('<img src="a.png" alt="x">'));
  const plain = archdoc.build(d, a, { name: 'smmu.platform.json' });
  assert.ok(plain.md.includes('No performance run of this platform is kept with it') && !plain.md.includes('![Block diagram]'));
  // a platform that runs software
  const u = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'ubuntu-aarch64.platform.json'), 'utf8'));
  const um = archdoc.markdown(u, core.analyze(u), { name: 'ubuntu-aarch64.platform.json' });
  assert.ok(um.includes('| `router` | router |') && um.includes('| `ram_0` | gs_memory | 0x8000_0000 – 0x1_7FFF_FFFF | 4 GiB |') && um.includes('## Other modules') && um.includes('| `cpu` | cpu_arm_cortexA76 | 8 |'));
  assert.ok(!um.includes('## Masters'));
});

test('vp-run: the options of --perf-uncertainty, --perf-minimize and --architecture', () => {
  const u = vprun.parseArgs(['--perf-uncertainty', '--runs', '50', '--percent', '10', '--range', 'bus.clock_mhz=800..1200', '--seed', '3', '--min-pass', '90', 'p.platform.json']);
  assert.deepStrictEqual([u.perfUncertainty, u.runs, u.percent, u.ranges, u.seed, u.minPass], [true, 50, 10, [{ param: 'bus.clock_mhz', low: 800, high: 1200 }], 3, 90]);
  assert.throws(() => vprun.parseArgs(['--perf-uncertainty', '--runs', '1', 'p.platform.json']), /2 or more/);
  assert.throws(() => vprun.parseArgs(['--perf-uncertainty', '--range', 'x=1..2', 'p.platform.json']), /--range/);
  const m = vprun.parseArgs(['--perf-minimize', 'bus.clock_mhz=200..1000:50', '--perf-minimize', 'bus.data_bytes=4..16', '--check', 'initiators.cpu.bandwidthMBps>=8000', 'p.platform.json']);
  assert.deepStrictEqual(m.perfMinimize.map((s) => [s.param, s.low, s.high, s.step]), [['bus.clock_mhz', 200, 1000, 50], ['bus.data_bytes', 4, 16, undefined]]);
  assert.strictEqual(m.checks.length, 1);
  assert.strictEqual(vprun.parseArgs(['--architecture', '--out', 'doc/soc', 'p.platform.json']).architecture, true);
});

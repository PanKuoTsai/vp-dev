'use strict';
// Two platforms compared, charts in the reports, the history of a platform's runs, and sweep and study files checked as they are written.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test } = require('./harness');
const { catalog } = require('./helpers');
const core = require('../lib/platform/core');
const perf = require('../lib/analysis/perf');
const pd = require('../lib/analysis/platformdiff');
const svg = require('../lib/analysis/perfsvg');
const hist = require('../lib/analysis/perfhistory');
const files = require('../lib/analysis/perffiles');
const cmp = require('../lib/analysis/perfcompare');
const vprun = require('../bin/vp-run.js');

const templates = path.join(__dirname, '..', 'templates', 'perf');
const load = (f) => JSON.parse(fs.readFileSync(path.join(templates, f), 'utf8'));
const run = (o = {}) => perf.parseStats(JSON.stringify({
  format: 'vp-perf-stats', perfVersion: '1.12.0', complete: true, simTimeNs: 100000, verdict: o.fail ? 'fail' : 'pass', failed: o.fail ? ['cpu'] : [], passed: [],
  initiators: [
    { name: 'platform.cpu', label: 'cpu', reads: 1, writes: 1, bandwidthMBps: o.cpu || 8000, latencyNs: { mean: 60, p50: 50, p99: o.p99 || 400, max: 500 }, check: { result: o.fail ? 'fail' : 'pass', reasons: [], requiredMBps: 7000 },
      timeNs: { total: 100, lag: 10, arbitration: 20, limit: 0, transfer: 10, backpressure: 0, target: 50, response: 8, other: 2 } },
    { name: 'platform.display', label: 'display', reads: 1, writes: 0, bandwidthMBps: 6000, latencyNs: { mean: 60, p50: 50, p99: 300, max: 400 }, check: { result: 'pass', reasons: [], requiredMBps: 6000 } },
  ],
  buses: [{ name: 'platform.bus', topology: 'shared', requestUtilization: 0.5, responseUtilization: 0.7, channels: {}, masters: {} }],
  memories: [{ name: 'platform.ddr', bandwidthMBps: 14000, dataBusUtilization: 0.55, rowHitRate: 0.6, serviceNs: { mean: 40, p99: 300 } }],
}));
const wellFormed = (s) => { assert.ok(s.startsWith('<svg xmlns="http://www.w3.org/2000/svg"') && s.endsWith('</svg>') && !/<script|NaN|undefined/.test(s), s.slice(0, 200)); return s; };

test('platformdiff: what two platforms have and set differently, the same changes listed once', () => {
  const a = load('mau-sysbus.platform.json');
  const b = load('mau-sysbus.platform.json');
  assert.deepStrictEqual(pd.diff(a, b, core.modulesOf).changed, []);
  assert.ok(/are the same platform \(9 modules\)/.test(pd.describe(pd.diff(a, b, core.modulesOf), ['one', 'two'])));
  b.modules.sysbus.params.topology = 'shared';
  b.modules.sysbus.params.masters = 'dma: min_mbps=6000; cpu: priority=2; display: min_mbps=6000'; // another order, one setting changed
  b.modules.ddr0.params.tCL = 18;
  b.modules.ddr1.params.tCL = 18;
  b.modules.mau1.ports.target_socket.size = '0x40000000';
  b.modules.dma.params.address = '0xc0000000'; // the same number, written in lower case
  delete b.modules.display;
  b.modules.gpu = { type: 'traffic_gen', params: {} };
  const d = pd.diff(a, b, core.modulesOf);
  assert.deepStrictEqual([d.onlyA, d.onlyB], [[{ name: 'display', type: 'traffic_gen' }], [{ name: 'gpu', type: 'traffic_gen' }]]);
  assert.deepStrictEqual(d.changed.map((c) => c.name), ['sysbus', 'mau1', 'ddr0', 'ddr1']);
  assert.deepStrictEqual(d.changed[0].params, [{ name: 'topology', a: 'crossbar', b: 'shared' }, { name: 'masters: cpu priority', a: '3', b: '2' }]);
  assert.deepStrictEqual(d.changed[1].ports, [{ name: 'target_socket', what: 'size', a: '0x60000000', b: '0x40000000' }]);
  const md = pd.markdown(d, ['before', 'after']);
  assert.ok(md.includes('| `display` (traffic_gen) | `gpu` (traffic_gen) |'));
  assert.ok(md.includes('| `ddr0`, `ddr1` | tCL | 22 | 18 |'));
  assert.ok(md.includes('3 modules set differently') || md.includes('4 modules set differently'));
  assert.ok(pd.same('0x80', 128) && pd.same(1, 1.0) && !pd.same('a', 'b') && !pd.same(undefined, 0));
});

test('perfsvg: charts that stand on their own, and their place in a report', () => {
  const bars = wellFormed(svg.bars([{ label: 'ddr0.data_bytes', value: 226, text: '226% of cpu latency p99', mark: 'changes who gets what it needs' }, { label: 'bus.clock_mhz', value: 19 }], { title: 'Largest change' }));
  assert.ok(bars.includes('ddr0.data_bytes') && bars.includes('changes who gets what it needs') && (bars.match(/<path /g) || []).length === 2);
  const st = wellFormed(svg.stacked([{ label: 'cpu', total: 100, parts: { lag: 10, target: 60, other: 30 } }], [['lag', 'Waiting to issue'], ['target', 'In the memory'], ['other', 'Other']], { unit: ' ns' }));
  assert.ok(st.includes('In the memory') && st.includes('100 ns') && st.includes('#8a94a0')); // what is left is grey
  const sp = wellFormed(svg.spread([{ label: 'cpu MB/s', low: -40, p5: -30, median: -5, p95: 10, high: 20 }]));
  assert.ok(sp.includes('+20%') && sp.includes('0%'));
  const ln = wellFormed(svg.lines([4, 8, 16], [{ name: 'shared', values: [100, 200, undefined] }, { name: 'crossbar', values: [100, 300, 500] }], { xLabel: 'cpu.max_outstanding' }));
  assert.strictEqual((ln.match(/<circle /g) || []).length, 5); // a missing value is no point
  assert.ok(ln.includes('>crossbar</text>') && ln.includes('cpu.max_outstanding'));
  const one = svg.withCharts('run', '# r\n\n## Where an access spends its time\n\ntable\n\n## Buses\n', run(), 'soc.report');
  assert.deepStrictEqual(Object.keys(one.images), ['soc.report-time.svg']);
  assert.ok(one.md.includes('## Where an access spends its time\n\n![Where an access spends its time](soc.report-time.svg)\n\ntable'));
  wellFormed(one.images['soc.report-time.svg']);
  assert.deepStrictEqual(svg.withCharts('run', '# r\n\nno such heading\n', run(), 'x').images, {});
  const sweep = { sweep: [{ param: 'bus.topology' }, { param: 'cpu.max_outstanding' }], runs: [
    { ok: true, values: { 'bus.topology': 'shared', 'cpu.max_outstanding': 4 }, metrics: { 'initiators.cpu.bandwidthMBps': 100 } },
    { ok: true, values: { 'bus.topology': 'crossbar', 'cpu.max_outstanding': 4 }, metrics: { 'initiators.cpu.bandwidthMBps': 200 } }] };
  assert.ok(wellFormed(svg.ofSweep(sweep).sweep).includes('a line for each bus.topology'));
  assert.deepStrictEqual(svg.ofSweep({ scenarios: [{}], sweep: [], runs: [] }), {});
  // pictures written next to the Markdown and put into the page
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-svg-'));
  try {
    const w = cmp.write(path.join(dir, 'soc.report'), one.md, 'soc', one.images);
    assert.ok(fs.existsSync(path.join(dir, 'soc.report-time.svg')));
    const html = fs.readFileSync(w.html, 'utf8');
    assert.ok(html.includes('<div class="fig" role="img" aria-label="Where an access spends its time"><svg xmlns') && !html.includes('<img'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('perfhistory: runs are recorded with the platform as it was, and read back as what changed and what moved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-hist-'));
  try {
    const pf = path.join(dir, 'soc.platform.json');
    const doc = load('ddr-contention.platform.json');
    assert.strictEqual(hist.fileFor(pf), path.join(dir, 'soc.perf-history.jsonl'));
    assert.deepStrictEqual(hist.read(hist.fileFor(pf)), []);
    assert.deepStrictEqual([hist.record(pf, run(), doc, core.modulesOf, { time: '2026-01-01T00:00:00Z' }).added, hist.record(pf, run(), doc, core.modulesOf).added], [true, false]);
    assert.strictEqual(hist.record(pf, run(), doc, core.modulesOf, { note: 'again, for the record', time: '2026-01-02T00:00:00Z' }).entries, 2);
    doc.modules.bus.params.clock_mhz = 500;
    doc.modules.stats.params.output = 'elsewhere.json'; // where the statistics go is not a change
    hist.record(pf, run({ cpu: 5000, p99: 900, fail: true }), doc, core.modulesOf, { time: '2026-01-03T00:00:00Z' });
    fs.appendFileSync(hist.fileFor(pf), 'not json\n');
    const entries = hist.read(hist.fileFor(pf));
    assert.strictEqual(entries.length, 3);
    assert.ok(!('stats' in entries[0].modules) && entries[0].hash === entries[1].hash && entries[1].hash !== entries[2].hash);
    const a = hist.analyze(entries);
    assert.deepStrictEqual(a.rows.map((r) => [r.n, r.verdict, r.changed, r.note]), [[1, 'pass', 'first run', ''], [2, 'pass', '', 'again, for the record'], [3, 'fail', 'bus: clock_mhz 1000 → 500', '']]);
    assert.deepStrictEqual(a.rows[2].moved.map((m) => [m.metric, Math.round(m.percent)]), [['initiators.cpu.latencyNs.p99', 125], ['initiators.cpu.bandwidthMBps', -37]]);
    assert.deepStrictEqual(a.series['initiators.cpu.bandwidthMBps'], [8000, 8000, 5000]);
    const rep = hist.report(entries, { name: 'soc', prefix: 'soc.history' });
    assert.ok(rep.md.includes('3 runs from 2026-01-01T00:00:00Z to 2026-01-03T00:00:00Z') && rep.md.includes('**cpu does not get what it needs**'));
    assert.ok(rep.md.includes('| 3 | 2026-01-03 00:00:00 | **FAIL** cpu | bus: clock_mhz 1000 → 500 | cpu latency p99 400 → 900 (+125%); cpu MB/s 8000 → 5000 (-38%) |  |'));
    assert.deepStrictEqual(Object.keys(rep.images), ['soc.history-bandwidth.svg', 'soc.history-latency.svg']);
    wellFormed(rep.images['soc.history-bandwidth.svg']);
    assert.ok(hist.report([], { name: 'soc' }).md.includes('No run of this platform has been recorded yet'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('perffiles: names in a sweep file and in a study are checked against the platform', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-files-'));
  try {
    fs.copyFileSync(path.join(templates, 'mau-sysbus.platform.json'), path.join(dir, 'soc.platform.json'));
    const sweepFile = path.join(dir, 'soc.perfsweep.json');
    const good = fs.readFileSync(path.join(templates, 'mau-sysbus.perfsweep.json'), 'utf8').replace('mau-sysbus.platform.json', 'soc.platform.json');
    fs.writeFileSync(sweepFile, good);
    assert.deepStrictEqual(files.problems(sweepFile, good, { catalog }), []);
    const bad = JSON.stringify({ platform: 'soc.platform.json', sweep: [{ param: 'sysbus.clok_mhz', values: [1, 2] }, { param: 'nobus.clock_mhz', values: [1] }],
      metrics: ['initiators.gpu.bandwidthMBps', 'masters.cpu.x', 'memories.ddr0.bandwidthMBps'], checks: [{ metric: 'buses.sysbus', min: 1 }] }, null, 2);
    const found = files.problems(sweepFile, bad, { catalog });
    const msgs = found.map((p) => `${p.severity}: ${p.message}`);
    assert.ok(msgs.some((m) => /^warning: sweep: sysbus\.clok_mhz: at_bus has no parameter clok_mhz/.test(m)), msgs.join('\n'));
    assert.ok(msgs.some((m) => /^error: sweep\[1\]: the platform has no module nobus/.test(m)));
    assert.ok(msgs.some((m) => /metrics: the metric initiators\.gpu\.bandwidthMBps names gpu, which is not one of the platform's initiators \(display, cpu, dma\)/.test(m)));
    assert.ok(msgs.some((m) => /the metric masters\.cpu\.x must begin with initiators/.test(m)));
    assert.ok(msgs.some((m) => /checks: the metric buses\.sysbus is <section>\.<module>\.<figure>/.test(m)));
    assert.ok(!msgs.some((m) => /memories\.ddr0/.test(m)));
    const where = files.locate(bad, found.find((p) => /clok/.test(p.message)).find);
    assert.deepStrictEqual([bad.split('\n')[where.line].slice(where.start, where.end)], ['sysbus.clok_mhz']);
    assert.deepStrictEqual(files.locate(bad, undefined), { line: 0, start: 0, end: 1 });
    assert.ok(/cannot be read \(no such file next to this one\)/.test(files.problems(sweepFile, '{"platform":"gone.platform.json","sweep":[{"param":"a.b","values":[1]}]}')[0].message));
    assert.deepStrictEqual(files.problems(sweepFile, '{ not json'), []);
    // a study
    const studyFile = path.join(dir, 'soc.perfstudy.json');
    const study = { platform: 'soc.platform.json', steps: [{ run: true }, { sweep: 'soc.perfsweep.json' }, { limit: { param: 'sysbus.clock_mhz', from: 200, to: 1000 } },
      { sensitivity: { params: ['sysbus.clock_mhz', 'ddr0.tCL'] } }, { uncertainty: { ranges: { 'mau0.clock_mhz': [500, 1500] } } }, { architecture: true }] };
    assert.deepStrictEqual(files.problems(studyFile, JSON.stringify(study), { catalog }), []);
    study.steps[1].sweep = 'gone.perfsweep.json';
    study.steps[2].limit.param = 'sysbus.topology';
    study.steps[3].sensitivity.params.push('ddr9.tCL');
    study.steps[2].limit.checks = [{ metric: 'initiators.nobody.bandwidthMBps', min: 1 }];
    study.steps.push({ run: { baseline: 'gone.json' } }, { nothing: 1 });
    const sm = files.problems(studyFile, JSON.stringify(study), { catalog }).map((p) => p.message);
    assert.ok(sm.some((m) => /step 2: the sweep file gone\.perfsweep\.json does not exist/.test(m)), sm.join('\n'));
    assert.ok(sm.some((m) => /step 3 \(limit\): sysbus\.topology: topology is not a number set for sysbus in the platform/.test(m)));
    assert.ok(sm.some((m) => /step 4 \(sensitivity\): ddr9\.tCL: the platform has no module ddr9/.test(m)));
    assert.ok(sm.some((m) => /step 3 \(limit\): the metric initiators\.nobody\.bandwidthMBps names nobody/.test(m)));
    assert.ok(sm.some((m) => /step 7: the baseline gone\.json does not exist/.test(m)));
    assert.ok(sm.some((m) => /step 8: needs exactly one of/.test(m)));
    assert.strictEqual(files.kindOf('a.platform.json'), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('schemas: the study schema accepts a study and says what is wrong in one', () => {
  let Ajv;
  try { Ajv = require('ajv'); } catch (e) { return; } // the development dependencies are not installed
  const validate = new Ajv({ allErrors: true, strict: false }).compile(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', 'vp-perfstudy.schema.json'), 'utf8')));
  const study = require('../lib/analysis/perfstudy');
  assert.ok(validate(study.template('soc.platform.json', 'soc.perfsweep.json')), JSON.stringify(validate.errors));
  assert.ok(validate({ platform: 'p', steps: [{ run: { baseline: false } }, { limit: { param: 'a.b', from: 1, to: 2, checks: [{ metric: 'm', min: 1 }] }, optional: true, name: 'x' }, { uncertainty: { ranges: { 'a.b': [1, 2] }, minPass: 90 } }, { sensitivity: true }] }));
  assert.ok(!validate({ platform: 'p', steps: [] }));
  assert.ok(!validate({ platform: 'p', steps: [{ limit: { param: 'a.b' } }] }));
  assert.ok(!validate({ platform: 'p', steps: [{ sensitivity: { percent: 500 } }] }));
  assert.ok(!validate({ platform: 'p', steps: [{ sweeps: 'x' }] }));
});

test('vp-run: the options of --perf-compare-platforms, --history and --perf-history', () => {
  assert.deepStrictEqual(vprun.parseArgs(['--perf-compare-platforms', 'a.platform.json', 'b.platform.json', '--out', 'x']).comparePlatforms, ['a.platform.json', 'b.platform.json']);
  assert.throws(() => vprun.parseArgs(['--perf-compare-platforms', 'a.platform.json', 'b.platform.json', 'c.platform.json']), /its two platform files only/);
  const h = vprun.parseArgs(['--perf', '--history', '--note', 'wider bus', 'p.platform.json']);
  assert.deepStrictEqual([h.history, h.note], [true, 'wider bus']);
  assert.throws(() => vprun.parseArgs(['--history', 'p.platform.json']), /go with --perf/);
  assert.strictEqual(vprun.parseArgs(['--perf-history', 'p.platform.json']).perfHistory, true);
});

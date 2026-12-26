'use strict';
// A platform from a table and back, recorded traffic in place of a master's, parameters two at a time, and a study.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, testAsync } = require('./harness');
const { catalog } = require('./helpers');
const core = require('../lib/platform/core');
const perf = require('../lib/analysis/perf');
const qos = require('../lib/analysis/qos');
const table = require('../lib/generate/perftable');
const traffic = require('../lib/analysis/perftraffic');
const sens = require('../lib/analysis/perfsensitivity');
const study = require('../lib/analysis/perfstudy');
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
const templates = path.join(__dirname, '..', 'templates', 'perf');

test('perftable: every example platform goes to a table and comes back the same', () => {
  for (const f of fs.readdirSync(templates).filter((x) => x.endsWith('.platform.json'))) {
    const d = JSON.parse(fs.readFileSync(path.join(templates, f), 'utf8'));
    const t = table.toTable(d, core.modulesOf);
    assert.deepStrictEqual(t.left, [], f);
    const back = table.fromTable(t.text, { name: d.name }).doc;
    assert.deepStrictEqual(Object.keys(back.modules), Object.keys(d.modules), f);
    for (const [n, m] of Object.entries(d.modules)) {
      const o = back.modules[n];
      assert.strictEqual(o.type, m.type, `${f} ${n}`);
      assert.deepStrictEqual(o.ports, m.ports, `${f} ${n} ports`);
      const pa = Object.assign({}, m.params);
      const pb = Object.assign({}, o.params);
      // The QoS of a bus is the same settings, whatever the order of its masters.
      const sorted = (text) => qos.parseMasters(text || '').entries.sort((x, y) => x.name.localeCompare(y.name));
      if (pa.masters || pb.masters) { assert.deepStrictEqual(sorted(pb.masters), sorted(pa.masters), `${f} ${n} masters`); delete pa.masters; delete pb.masters; }
      assert.deepStrictEqual(pb, pa, `${f} ${n} params`);
    }
    assert.deepStrictEqual(core.analyze(back, { catalog }).problems, [], f);
  }
});

test('perftable: a table as a spreadsheet writes it becomes a platform, and what is wrong is said by line', () => {
  const made = table.fromTable(table.template(), { name: 'soc', source: 'soc.table.csv' });
  assert.deepStrictEqual(Object.keys(made.doc.modules), ['display', 'cpu', 'dma', 'bus', 'ddr', 'stats']);
  assert.deepStrictEqual(made.doc.modules.display, { type: 'traffic_gen', dylib: 'perf', description: 'Display: reads its frame buffer',
    params: { rate_mbps: 6000, burst_bytes: 64, read_ratio: 1, pattern: 'sequential', max_outstanding: 16, address: '0x0', size: '0x2000000', min_required_mbps: 6000, duration_ns: 500000, count: 0 },
    ports: { initiator_socket: { bind: 'bus.target_socket' } } });
  assert.strictEqual(made.doc.modules.cpu.params.read_ratio, 0.7);
  assert.strictEqual(made.doc.modules.cpu.params.address, '0x1000_0000'.replace(/_/g, ''));
  assert.strictEqual(made.doc.modules.bus.params.masters, 'display: min_mbps=6000; cpu: priority=3');
  assert.deepStrictEqual(made.doc.modules.ddr.ports, { target_socket: { address: '0x0', size: '0x40000000', bind: 'bus.initiator_socket' } });
  assert.strictEqual(made.doc.modules.ddr.params.tCL, 22); // the name as written, not lower case
  assert.deepStrictEqual(made.notes, ['Every master runs for 500 µs: the table gives no duration_us.']);
  assert.deepStrictEqual(core.analyze(made.doc, { catalog }).problems, []);
  assert.strictEqual(made.doc.modules.stats.params.output, 'soc.perf.json');
  // tab-separated, as copied from a spreadsheet; a bus behind buses; a cache; quotes
  const tsv = ['kind\tname\tto\taddress\tsize\tsize_bytes\tbus_qos\tduration_us\tdescription',
    'master\tgpu\tllc\t\t\t\t"mau: min_mbps=100"\t200\t"says ""hello"", twice"', 'cache\tllc\taxi0\t\t\t1M', 'bus\taxi0', 'bus\taxi1', 'bus\tmau\taxi0 axi1\t0\t2G', 'memory\tddr\tmau\t0\t2G'].join('\n');
  const m2 = table.fromTable(tsv, { name: 'x' }).doc.modules;
  assert.deepStrictEqual(m2.mau.ports.target_socket, { address: '0x0', size: '0x80000000', relative_addresses: false, bind: ['axi0.initiator_socket', 'axi1.initiator_socket'] });
  assert.strictEqual(m2.mau.params.masters, 'gpu: min_mbps=100');
  assert.strictEqual(m2.llc.params.size_bytes, 1048576);
  assert.strictEqual(m2.gpu.description, 'says "hello", twice');
  assert.deepStrictEqual([m2.gpu.params.duration_ns, m2.gpu.params.count], [200000, 0]);
  assert.strictEqual(table.bytes('1.5G'), 1610612736n);
  assert.strictEqual(table.bytes('three'), null);
  try { table.fromTable('kind,name,to,rate_mbps\nmaster,cpu,nobus,100\nmaster,2bad,bus,1\nwidget,w,bus,\nbus,bus,,\nmemory,ddr,bus,\n'); assert.fail('made'); } catch (e) {
    const lines = e.message.split('\n');
    assert.ok(lines.includes('line 3: the name "2bad" must be letters, digits and _ and not begin with a digit'));
    assert.ok(lines.includes('line 4: kind "widget" is not master, bus, memory, cache or translation'));
    assert.ok(lines.includes('line 2: "to" names nobus, which is not a row of the table'));
    assert.ok(lines.some((l) => /^line 6: ddr needs an address and a size/.test(l)));
  }
  assert.throws(() => table.fromTable('kind,name\nmaster,a\n'), /no "to" column/);
});

test('perftraffic: a recorded replay file takes a master\'s place for as long as the others run, its busiest part', () => {
  const d = JSON.parse(fs.readFileSync(path.join(templates, 'ddr-contention.platform.json'), 'utf8'));
  const all = traffic.masters(d, core.modulesOf);
  assert.deepStrictEqual(all.map((m) => m.name), ['display', 'dma', 'cpu']);
  const cpu = traffic.likelyMaster(all);
  assert.deepStrictEqual([cpu.name, cpu.rateMBps, cpu.address, cpu.durationNs], ['cpu', null, 0x10000000n, 200000]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-traffic-'));
  try {
    // 1 ms of accesses every 10 µs, and a burst of 100 accesses from 500 µs on
    const rows = ['# traffic_gen replay file: time_ns,R|W,address,length'];
    for (let i = 0; i < 100; i++) rows.push(`${i * 10000}.0,R,0x${(0x1000 + i * 64).toString(16)},64`);
    for (let i = 0; i < 100; i++) rows.push(`${500000 + i * 1000}.0,W,0x${(0x8000 + i * 64).toString(16)},64`);
    const file = path.join(dir, 'sw.replay.csv');
    fs.writeFileSync(file, rows.join('\n') + '\n');
    assert.deepStrictEqual(traffic.replayFigures(fs.readFileSync(file, 'utf8')).lines, 200);
    const p = traffic.prepare({ file, master: cpu, others: all.filter((m) => m !== cpu) });
    assert.strictEqual(p.kind, 'replay');
    assert.strictEqual(p.windowNs, 200000);
    assert.ok(p.fromNs >= 400000 && p.fromNs <= 500000, String(p.fromNs)); // the part that holds the burst
    assert.ok(p.figures.lines >= 100 && p.figures.lines <= 121, String(p.figures.lines));
    assert.ok(p.text.split('\n').find((l) => l && l[0] !== '#').startsWith('0.0,'));
    assert.strictEqual(p.figures.writes, 100);
    assert.ok(/^The busiest \d+ µs of its 990 µs are used \(\d+%, from [45]00 µs on\)/.test(p.note), p.note);
    const start = traffic.prepare({ file, master: cpu, others: all.filter((m) => m !== cpu), at: 'start' });
    assert.deepStrictEqual([start.fromNs, start.figures.lines], [0, 21]);
    assert.strictEqual(traffic.prepare({ file, master: cpu, others: [], windowNs: 0 }).figures.lines, 200);
    assert.deepStrictEqual(traffic.overrides('cpu', '/x/cpu.replay.csv'), [{ instance: 'cpu', param: 'replay', value: '/x/cpu.replay.csv' }, { instance: 'cpu', param: 'min_required_mbps', value: 0 }]);
    const pre = traffic.preface(Object.assign({}, cpu, { rateMBps: 6000 }), p, file, { assumed: 5990, recorded: 60 });
    assert.ok(pre.includes('`cpu` as the platform has it: 6,000 MB/s; it got 5,990 MB/s.') && /times lighter than what was assumed/.test(pre));
    fs.writeFileSync(path.join(dir, 'empty.csv'), '# nothing\n');
    assert.throws(() => traffic.prepare({ file: path.join(dir, 'empty.csv'), master: cpu, others: [] }), /has no accesses/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('perfsensitivity: two parameters together, beyond what each does alone', () => {
  const params = [{ param: 'bus.clock_mhz', value: 1000 }, { param: 'ddr.data_bytes', value: 8 }, { param: 'ddr.tCL', value: 20 }];
  const planned = sens.plan(params, 20);
  // each alone costs the cpu 10%; the first two together cost 50% and fail; tCL does nothing
  const stat = (v) => run({ cpu: v, fail: v < 5000 });
  const results = new Map([[0, { ok: true, stats: stat(8000) }]]);
  for (const r of planned.runs.slice(1)) results.set(r.index, { ok: true, stats: stat(r.param !== 'ddr.tCL' && r.side === 'low' ? 7200 : 8000) });
  const a = sens.analyze(planned, results, undefined, 20);
  const pairs = sens.planPairs(a, planned, 3);
  assert.strictEqual(pairs.runs.length, 12);
  assert.deepStrictEqual(pairs.runs[0], { index: planned.runs.length, pair: [a.params[0].param, a.params[1].param], sides: ['low', 'low'], values: [planned.runs.find((r) => r.param === a.params[0].param && r.side === 'low').value, planned.runs.find((r) => r.param === a.params[1].param && r.side === 'low').value] });
  const both = (p) => p.pair.includes('bus.clock_mhz') && p.pair.includes('ddr.data_bytes') && p.sides[0] === 'low' && p.sides[1] === 'low';
  const pr = new Map(pairs.runs.map((p) => [p.index, { ok: true, stats: stat(both(p) ? 4000 : p.sides.some((s, k) => s === 'low' && p.pair[k] !== 'ddr.tCL') ? 7200 : 8000) }]));
  const pa = sens.analyzePairs(planned, results, pairs, pr);
  assert.strictEqual(pa.surprises.length, 1);
  const top = pa.pairs[0];
  assert.deepStrictEqual([top.verdict, top.failed, top.metric, top.alone, top.sum, top.together, top.beyond], ['together', ['cpu'], 'initiators.cpu.bandwidthMBps', [-10, -10], -20, -50, -30]);
  const md = sens.pairsMarkdown(pa, { percent: 20 });
  assert.ok(md.includes('cpu no longer gets what it needs, though neither change alone does that'));
  assert.ok(/\| −20%, −20% \| initiators\.cpu\.bandwidthMBps \| −10, −10 \| −20 \| −50 \| \*\*−30\*\* \|/.test(md));
  assert.strictEqual(sens.pairFiles(pairs.runs[0], '/o').overrides.length, 2);
  // one that makes up for the other
  const kind = new Map(pairs.runs.map((p) => [p.index, { ok: true, stats: stat(8000) }]));
  const single = new Map(results);
  const low0 = planned.runs.find((r) => r.param === a.params[0].param && r.side === 'low');
  single.set(low0.index, { ok: true, stats: stat(4000) });
  assert.ok(sens.analyzePairs(planned, single, pairs, kind).surprises.some((s) => s.verdict === 'offset' && s.failed[0] === 'cpu'));
  assert.throws(() => sens.planPairs(a, planned, 1), /2 or more/);
});

testAsync('perfstudy: the steps of an evaluation run into one report, and a step that does not hold fails it', async () => {
  assert.deepStrictEqual(study.check({ platform: 'p.platform.json', steps: [{ run: true }, { sweep: 's.perfsweep.json' }, { limit: { param: 'a.b', from: 1, to: 8 } }, { sensitivity: true }, { uncertainty: { runs: 10, ranges: { 'a.b': [1, 2] } } }, { architecture: true }] }), []);
  const bad = study.check({ steps: [{}, { run: true, sweep: 'x' }, { limit: { param: 'x', from: 1, to: 2 } }, { limit: { param: 'a.b', from: 3, to: 2 } }, { uncertainty: { runs: 1, ranges: { 'a.b': [2, 1] } } }, { sensitivity: { percent: 500 } }] });
  assert.strictEqual(bad.length, 8);
  assert.ok(bad[0].includes('"platform"') && bad.some((b) => /step 1: needs exactly one of/.test(b)) && bad.some((b) => /step 3: limit.param is MODULE.PARAM/.test(b)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-study-'));
  try {
    const platformFile = path.join(dir, 'soc.platform.json');
    const doc = { description: 'A chip.', modules: {} };
    fs.writeFileSync(platformFile, JSON.stringify(doc));
    const cands = [{ param: 'bus.clock_mhz', value: 1000, type: 'at_bus' }, { param: 'cpu.max_outstanding', value: 8, type: 'traffic_gen' }];
    // holds while the clock is at least 600
    const model = async (overrides) => {
      const mhz = (overrides.find((o) => o.instance === 'bus' && o.param === 'clock_mhz') || { value: 1000 }).value;
      return { ok: true, seconds: 0.01, stats: run({ cpu: 8 * mhz, fail: mhz < 600 }) };
    };
    const spec = { platform: 'soc.platform.json', steps: [
      { run: true },
      { sweep: 's.perfsweep.json', name: 'Use cases' },
      { limit: { param: 'bus.clock_mhz', from: 200, to: 1000, step: 100 } },
      { sensitivity: { percent: 20 } },
      { uncertainty: { runs: 20, percent: 50, minPass: 95 }, optional: true },
      { architecture: true },
    ] };
    const seen = [];
    const r = await study.run({ spec, doc, platformFile, studyFile: path.join(dir, 'soc.perfstudy.json'), outDir: path.join(dir, 'out'), candidates: cands, run: model,
      runSweep: async () => ({ format: 'vp-perf-sweep', platform: 'soc.platform.json', sweep: [], runs: [{ index: 0, ok: true, values: {}, label: 'default', verdict: 'pass', failed: [], metrics: {} }], checkResults: [{ name: 'x (default)', ok: true, message: '' }] }),
      architecture: () => ({ md: '# soc\n\n![Block diagram](a.svg)\n\n## Masters\n\ntext\n', images: { 'a.svg': '<svg/>' } }),
      onStep: (s) => seen.push(`${s.index}:${s.state}`) });
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.steps.map((s) => [s.kind, s.ok]), [['run', true], ['sweep', true], ['limit', true], ['sensitivity', true], ['uncertainty', false], ['architecture', true]]);
    assert.strictEqual(seen.length, 12);
    assert.ok(/bus\.clock_mhz can go down to 600/.test(r.steps[2].headline));
    assert.ok(/1 parameters moved 20%: none changes/.test(r.steps[3].headline)); // the masters' own traffic is left out
    assert.ok(/at least 95% asked for/.test(r.steps[4].headline), r.steps[4].headline);
    assert.ok(r.markdown.startsWith('# Evaluation of soc\n\nA chip.\n\n**PASS**: every required step holds; 1 optional step does not.'));
    assert.ok(r.markdown.includes('| 5 | Uncertainty | does not hold (optional) |') && r.markdown.includes('| 2 | Use cases | ok | 1 runs; all 1 checks passed |'));
    const heads = r.markdown.split('\n').filter((l) => /^## /.test(l));
    assert.deepStrictEqual(heads, ['## The platform as it is', '## Use cases', '## Limit of bus.clock_mhz', '## Sensitivity', '## Uncertainty', '## Architecture']);
    assert.ok(r.markdown.includes('\n### Masters\n') && !/^# /m.test(r.markdown.split('\n').slice(1).join('\n')));
    assert.ok(cmp.html(r.markdown, r.title, { images: r.images }).includes('<div class="fig" role="img" aria-label="Block diagram"><svg/></div>'));
    assert.ok(fs.existsSync(path.join(dir, 'out', '5-uncertainty', 'uncertainty.csv')));
    // against a baseline, and a required step that fails
    const base = require('../lib/analysis/perfbaseline');
    base.save(base.fileFor(platformFile), base.make(run({ cpu: 9000 })));
    const off = await study.run({ spec: { platform: 'soc.platform.json', steps: [{ run: true }, { limit: { param: 'bus.clock_mhz', from: 100, to: 500 } }] }, doc, platformFile, outDir: path.join(dir, 'out2'), candidates: cands, run: model });
    assert.strictEqual(off.ok, false);
    assert.ok(/1 figure is off the baseline/.test(off.steps[0].headline) && off.markdown.includes('### Against the baseline') && off.markdown.includes('#### Off the baseline'));
    assert.ok(/Nothing holds/.test(off.steps[1].headline));
    assert.ok(off.markdown.includes('**FAIL**: 2 of 2 steps do not hold.'));
    const none = await study.run({ spec: { platform: 'soc.platform.json', steps: [{ run: { baseline: false } }, { architecture: true }] }, doc, platformFile, outDir: path.join(dir, 'out3'), candidates: cands, run: model });
    assert.deepStrictEqual(none.steps.map((s) => s.ok), [true, false]);
    assert.ok(/could not be done: the architecture document is not available here/.test(none.steps[1].headline));
    fs.writeFileSync(path.join(dir, 'soc.perfstudy.json'), JSON.stringify(spec));
    assert.strictEqual(study.load(path.join(dir, 'soc.perfstudy.json')).platformFile, platformFile);
    assert.deepStrictEqual(study.template('soc.platform.json', 'soc.perfsweep.json').steps.map((s) => Object.keys(s)[0]), ['run', 'sweep', 'sensitivity', 'uncertainty', 'architecture']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('vp-run: the options of the table, --perf-with-traffic, --pairs and --perf-study', () => {
  assert.strictEqual(vprun.parseArgs(['--from-table', 't.csv', '--out', 'p.platform.json']).fromTable, 't.csv');
  assert.throws(() => vprun.parseArgs(['--from-table', 't.csv', 'p.platform.json']), /takes no platform file/);
  assert.strictEqual(vprun.parseArgs(['--to-table', 'p.platform.json']).toTable, true);
  const t = vprun.parseArgs(['--perf-with-traffic', 'r.memtraffic', '--master', 'cpu', '--mips', '2000', '--part', 'start', 'p.platform.json']);
  assert.deepStrictEqual([t.withTraffic, t.master, t.mips, t.part], ['r.memtraffic', 'cpu', 2000, 'start']);
  assert.throws(() => vprun.parseArgs(['--perf-with-traffic', 'r', '--part', 'middle', 'p.platform.json']), /busiest or start/);
  assert.strictEqual(vprun.parseArgs(['--perf-sensitivity', '--pairs', '4', 'p.platform.json']).pairs, 4);
  assert.throws(() => vprun.parseArgs(['--perf-sensitivity', '--pairs', '1', 'p.platform.json']), /2 to 12/);
  assert.strictEqual(vprun.parseArgs(['--perf-study', 's.perfstudy.json', '--junit', 'j.xml']).perfStudy, 's.perfstudy.json');
  assert.throws(() => vprun.parseArgs(['--perf-study', 's.perfstudy.json', 'p.platform.json']), /give no platform file/);
});

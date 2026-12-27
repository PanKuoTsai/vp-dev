'use strict';
// Run with: node test/perf.test.js (every file: npm test)
const { test, testAsync } = require('./harness');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const core = require('../lib/platform/core');
const os = require('os');
const { load, extensionSource, extensionFiles } = require('./helpers');

const PERF_STATS = {
  format: 'vp-perf-stats', version: 1, complete: true, simTimeNs: 1000000,
  initiators: [
    { name: 'platform.cpu', label: 'cpu', issued: 10, reads: 7, writes: 3, bytes: 640, bandwidthMBps: 812.5, latencyNs: { count: 10, mean: 95, p50: 90, p99: 180, max: 200, histogram: { upperNs: [100, 200], counts: [8, 2] } }, done: true },
    { name: 'platform.sub.display', label: 'display', issued: 4, reads: 4, writes: 0, bytes: 256, bandwidthMBps: 3000, latencyNs: { count: 4, mean: 50, p50: 50, p99: 60, max: 60 }, done: true },
  ],
  buses: [{ name: 'platform.bus', requestBusyNs: 10, responseBusyNs: 20, requestUtilization: 0.01, responseUtilization: 0.02, waitNs: { cpu: { count: 10, mean: 3, p99: 9 } } }],
  memories: [{ name: 'platform.ddr', reads: 11, writes: 3, bytes: 896, rowHits: 6, rowMisses: 4, rowConflicts: 4, rowHitRate: 0.43, refreshes: 128, dataBusyNs: 50, dataBusUtilization: 0.25, bandwidthMBps: 0.9, serviceNs: { count: 14, mean: 40, p99: 70 } }],
};

test('perf: at_bus is a bus for the view, not for the agent and probes; only traffic_gen may bind to it', () => {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'ddr-contention.platform.json'), 'utf8'));
  const a = core.analyze(d);
  assert.deepStrictEqual(a.buses, ['bus']);
  assert.deepStrictEqual(a.routers, []);
  assert.deepStrictEqual(a.problems, []);
  assert.deepStrictEqual(a.memoryMap.map((r) => [r.instance, r.bus]), [['ddr', 'bus']]);
  assert.strictEqual(require('../lib/analysis/trace').tracePoints(d).length, 0);
  assert.strictEqual(require('../lib/platform/dataflow').hasDataFlow(a, 'cpu'), true);
  // The connect flow treats at_bus like a router: the device end writes the binding.
  assert.strictEqual(require('../lib/platform/connect').declaringEnd(d, 'ddr', 'bus'), 'a');
  // A QEMU-style initiator on an at_bus is flagged.
  const bad = JSON.parse(JSON.stringify(d));
  bad.modules.load = { type: 'loader', ports: { initiator_socket: { bind: 'bus.target_socket' } } };
  assert.ok(core.analyze(bad).problems.some((p) => /takes approximately-timed initiators only/.test(p.message) && p.severity === 'warning'));
  // The two-channel example: two DRAM controllers, each 512 MiB, on the same bus; its sweep fits it.
  const d2 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'ddr-2ch.platform.json'), 'utf8'));
  const a2 = core.analyze(d2, { catalog: JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8')) });
  assert.deepStrictEqual(a2.problems, []);
  assert.deepStrictEqual(a2.memoryMap.map((r) => [r.instance, Number(r.start), Number(r.size)]), [['ddr0', 0, 0x20000000], ['ddr1', 0x20000000, 0x20000000]]);
  const sw2 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'ddr-2ch.perfsweep.json'), 'utf8'));
  assert.deepStrictEqual(require('../lib/analysis/perf').checkSweep(sw2, d2), []);
  // Each generator stays in its channel.
  const inCh = (g, base) => { const p = d2.modules[g].params; return Number(p.address) >= base && Number(p.address) + Number(p.size) <= base + 0x20000000; };
  assert.ok(inCh('display', 0) && inCh('dma', 0x20000000) && inCh('cpu', 0x20000000));
  // Two DDRs, each behind its own MAU with QoS; every example file is copied by Create Performance Example.
  const cat = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8'));
  const d3 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'mau-2ddr.platform.json'), 'utf8'));
  const a3 = core.analyze(d3, { catalog: cat });
  assert.deepStrictEqual(a3.problems, []);
  assert.deepStrictEqual(a3.memoryMap.map((r) => [r.instance, Number(r.start), Number(r.size)]), [['ddr0', 0, 0x80000000], ['ddr1', 0x80000000, 0x60000000]]);
  assert.deepStrictEqual(a3.buses.map((b) => b.name || b).sort(), ['mau0', 'mau1']);
  const sw3 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'mau-qos.perfsweep.json'), 'utf8'));
  assert.deepStrictEqual(require('../lib/analysis/perf').checkSweep(sw3, d3), []);
  const ext = extensionSource();
  const listed = JSON.parse(/const PERF_EXAMPLES = (\[[^\]]*\]);/.exec(ext)[1].replace(/'/g, '"'));
  assert.deepStrictEqual(listed.slice().sort(), fs.readdirSync(path.join(__dirname, '..', 'templates', 'perf')).filter((f) => f.endsWith('.json')).sort());
  // The Ubuntu example: routers and buses are the same.
  const u = core.analyze(load());
  assert.deepStrictEqual(u.routers, u.buses);
  // The generated Lua loads the perf library for every perf module.
  const lua = core.generate(d);
  assert.strictEqual((lua.match(/dylib_path = "perf"/g) || []).length, 6);
  // The schema accepts the example and the sweep.
  // Only when ajv is installed (npm install); both schemas are draft-07.
  const Ajv = (() => { try { return require('ajv'); } catch (e) { return null; } })();
  if (Ajv) {
    const ajv = new Ajv({ allErrors: true, strict: false });
    assert.ok(ajv.validate(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', 'qbox-platform.schema.json'), 'utf8')), d), JSON.stringify(ajv.errors));
    const sw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'cpu-outstanding.perfsweep.json'), 'utf8'));
    assert.ok(ajv.validate(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', 'vp-perfsweep.schema.json'), 'utf8')), sw), JSON.stringify(ajv.errors));
  }
});

test('perf: statistics, metric paths, sweeps, checks and CSV', () => {
  const perf = require('../lib/analysis/perf');
  assert.throws(() => perf.parseStats('{"a":1}'), /not a VP Studio perf statistics file/);
  const st = perf.parseStats(JSON.stringify(PERF_STATS));
  assert.strictEqual(perf.metric(st, 'initiators.cpu.latencyNs.p99'), 180);
  assert.strictEqual(perf.metric(st, 'initiator.display.bandwidthMBps'), 3000);       // singular section name
  assert.strictEqual(perf.metric(st, 'initiators.sub.display.bandwidthMBps'), 3000);  // a name with a dot
  assert.strictEqual(perf.metric(st, 'memories.ddr.rowHitRate'), 0.43);
  assert.strictEqual(perf.metric(st, 'buses.bus.waitNs.cpu.p99'), 9);
  assert.strictEqual(perf.metric(st, 'simTimeNs'), 1000000);
  assert.strictEqual(perf.metric(st, 'initiators.gpu.bandwidthMBps'), undefined);
  assert.strictEqual(perf.metric(st, 'initiators.cpu.latencyNs'), undefined); // not a number
  const all = perf.listMetrics(st);
  assert.ok(all.includes('initiators.cpu.latencyNs.p99') && all.includes('memories.ddr.dataBusUtilization') && all.includes('buses.bus.waitNs.cpu.p99'));
  assert.ok(!all.some((m) => /histogram|\.name$|\.label$/.test(m)));
  const sm = perf.summary(st);
  assert.deepStrictEqual(sm.initiators.map((g) => [g.label, g.p99]), [['cpu', 180], ['display', 60]]);
  assert.deepStrictEqual(sm.memories[0].label, 'ddr');
  assert.match(perf.runCsv(st), /^kind,name,.*\ninitiator,cpu,7,3,640,812\.5,95,90,180,200,,\n/);

  // Sweeps.
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'ddr-contention.platform.json'), 'utf8'));
  const spec = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'cpu-outstanding.perfsweep.json'), 'utf8'));
  assert.deepStrictEqual(perf.checkSweep(spec, d), []);
  assert.strictEqual(perf.runCount(spec), 12);
  const runs = perf.expandSweep(spec);
  assert.strictEqual(runs.length, 12);
  assert.deepStrictEqual(runs[0].values, { 'ddr.scheduler': 'fr_fcfs', 'cpu.max_outstanding': 1 });
  assert.deepStrictEqual(runs[10].overrides, [{ instance: 'ddr', param: 'scheduler', value: 'fcfs' }, { instance: 'cpu', param: 'max_outstanding', value: 16 }]);
  assert.strictEqual(perf.runLabel(runs[10].values), 'ddr.scheduler=fcfs, cpu.max_outstanding=16');
  assert.deepStrictEqual(perf.splitParam('periph.dma.rate_mbps'), { instance: 'periph.dma', param: 'rate_mbps' });
  assert.throws(() => perf.splitParam('rate'), /<module>\.<parameter>/);
  const bad = perf.checkSweep({ sweep: [{ param: 'gpu.x', values: [] }], checks: [{ metric: 'a' }, { metric: 'b', min: 1, where: { 'z.y': 1 } }] }, d);
  assert.ok(bad.some((p) => /no module gpu/.test(p)) && bad.some((p) => /non-empty list/.test(p)) && bad.some((p) => /give "min", "max"/.test(p)) && bad.some((p) => /does not vary/.test(p)));
  assert.match(perf.checkSweep({}, d)[0], /"sweep" must list/);

  // Lua for one run: the overrides and the statistics file; a perf_stats is added when there is none.
  const lua = perf.runLua(d, { overrides: runs[10].overrides, outFile: '/tmp/x/run-9.json' });
  assert.ok(lua.includes('platform["ddr"]["scheduler"] = "fcfs"') && lua.includes('platform["cpu"]["max_outstanding"] = 16'));
  assert.ok(lua.includes('platform["stats"]["output"] = "/tmp/x/run-9.json"') && lua.includes('platform["stats"]["stop_when_done"] = true'));
  const noStats = JSON.parse(JSON.stringify(d));
  delete noStats.modules.stats;
  assert.match(perf.runLua(noStats, { outFile: '/o.json' }), /platform\["perf_stats"\] = \{ moduletype = "perf_stats"; dylib_path = "perf"; output = "\/o\.json"; stop_when_done = true \}/);

  // Checks and CSV over results.
  const results = {
    sweep: [{ param: 'bus.arbitration', values: ['round_robin', 'priority'] }, { param: 'cpu.max_outstanding', values: [1, 2, 4] }],
    runs: [
      { index: 0, values: { 'bus.arbitration': 'priority', 'cpu.max_outstanding': 1 }, label: 'p1', ok: true, metrics: { 'initiators.display.bandwidthMBps': 2950.5 } },
      { index: 1, values: { 'bus.arbitration': 'priority', 'cpu.max_outstanding': 2 }, label: 'p2', ok: true, metrics: { 'initiators.display.bandwidthMBps': 2800 } },
      { index: 2, values: { 'bus.arbitration': 'round_robin', 'cpu.max_outstanding': 2 }, label: 'r2', ok: true, metrics: { 'initiators.display.bandwidthMBps': 100 } },
      { index: 3, values: { 'bus.arbitration': 'priority', 'cpu.max_outstanding': 4 }, label: 'p4', ok: false, error: 'timed out', metrics: {} },
    ],
  };
  const cr = perf.evaluateChecks(results, [{ metric: 'initiators.display.bandwidthMBps', min: 2900, where: { 'bus.arbitration': 'priority' } }]);
  assert.deepStrictEqual(cr.map((c) => c.ok), [true, false, false]); // round_robin is skipped by "where"
  assert.match(cr[1].message, /2800 \(expected >= 2900\)/);
  assert.match(cr[2].message, /run failed: timed out/);
  const csv = perf.resultsCsv(results).split('\n');
  assert.strictEqual(csv[0], 'run,bus.arbitration,cpu.max_outstanding,ok,initiators.display.bandwidthMBps,error');
  assert.strictEqual(csv[4], '3,priority,4,false,,timed out');
  assert.strictEqual(perf.fmt(2950.5), '2951');
  assert.strictEqual(perf.fmt(0.4321), '0.432');
  assert.match(perf.resultsDir('/w/a.perfsweep.json', new Date('2026-11-21T08:09:10Z')), /\/w\/perf-results\/a-20261121-080910$/);
  const tpl = perf.sweepTemplate(d, 'ddr-contention.platform.json');
  assert.deepStrictEqual(tpl.sweep.map((s) => s.param), ['cpu.max_outstanding', 'bus.arbitration']);
  assert.deepStrictEqual(perf.checkSweep(tpl, d), []);
});

test('perf: at_bus QoS per master (masters): parsing, checks, sweeps and statistics', () => {
  const qos = require('../lib/analysis/qos');
  const perf = require('../lib/analysis/perf');
  const core = require('../lib/platform/core');
  // The text perf.so reads.
  const p = qos.parseMasters('display: priority=3 min_mbps=6000;\n cpu@ddr0: max_mbps=8000, outstanding=8 ; ');
  assert.deepStrictEqual(p.errors, []);
  assert.deepStrictEqual(p.entries, [
    { name: 'display', settings: { priority: 3, min_mbps: 6000 } },
    { name: 'cpu@ddr0', settings: { max_mbps: 8000, outstanding: 8 } }]);
  assert.strictEqual(qos.formatMasters(p.entries), 'display: priority=3 min_mbps=6000; cpu@ddr0: max_mbps=8000 outstanding=8');
  assert.deepStrictEqual(qos.parseMasters('a: speed=1; b min=2; c: max_mbps=x; d: outstanding=-1').errors, [
    'a: unknown key speed (priority, max_mbps, min_mbps, outstanding, window_ns, ids)', '"b min=2" is not <master>: key=value ...',
    'c: max_mbps needs a number, got "x"', 'd: outstanding cannot be negative']);
  assert.strictEqual(qos.setMaster('display: priority=3', 'display', 'min_mbps', 6000), 'display: priority=3 min_mbps=6000');
  assert.strictEqual(qos.setMaster('display: priority=3', 'cpu', 'max_mbps', '7000'), 'display: priority=3; cpu: max_mbps=7000');
  assert.throws(() => qos.setMaster('', 'cpu', 'speed', 1), /unknown QoS key speed/);
  assert.deepStrictEqual(qos.qosPath('mau0.masters.display.min_mbps'), { instance: 'mau0', master: 'display', key: 'min_mbps' });
  assert.deepStrictEqual(qos.qosPath('soc.mau0.masters.cpu@ddr0.priority'), { instance: 'soc.mau0', master: 'cpu@ddr0', key: 'priority' });
  assert.strictEqual(qos.qosPath('mau0.masters'), null);
  assert.strictEqual(qos.qosPath('mau0.masters.display.speed'), null);
  assert.ok(qos.matches('dma', 'periph.dma', 'dma') && qos.matches('periph.dma', 'periph.dma', 'x') && !qos.matches('ma', 'periph.dma', 'x'));

  // Two DDRs behind their own MAU (at_bus + dram_ctrl).
  const gen = (address, bus, extra) => ({ type: 'traffic_gen', dylib: 'perf', params: Object.assign({ address, count: 0, duration_ns: 1000 }, extra), ports: { initiator_socket: { bind: bus + '.target_socket' } } });
  const doc = { schemaVersion: '0.2', name: 'mau', platform: { moduletype: 'Container' }, modules: {
    display: gen('0x0', 'mau0'), cpu_ddr0: gen('0x40000000', 'mau0', { label: 'cpu@ddr0' }), dma: gen('0x80000000', 'mau1'),
    mau0: { type: 'at_bus', dylib: 'perf', params: { arbitration: 'priority', masters: 'display: min_mbps=6000; cpu@ddr0: max_mbps=7000' } },
    mau1: { type: 'at_bus', dylib: 'perf', params: {} },
    ddr0: { type: 'dram_ctrl', dylib: 'perf', params: { qos: true }, ports: { target_socket: { address: '0x0', size: '0x80000000', bind: 'mau0.initiator_socket' } } },
    ddr1: { type: 'dram_ctrl', dylib: 'perf', ports: { target_socket: { address: '0x80000000', size: '0x60000000', bind: 'mau1.initiator_socket' } } },
  } };
  const cat = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8'));
  assert.deepStrictEqual(core.analyze(doc, { catalog: cat }).problems, []);
  const bad = JSON.parse(JSON.stringify(doc));
  bad.modules.mau0.params = { masters: 'display: priority=2 bogus=1; dma: max_mbps=1; cpu_ddr0: outstanding=4; cpu@ddr0: priority=1' };
  assert.deepStrictEqual(core.analyze(bad).problems.map((x) => `${x.severity} ${x.module}: ${x.message}`), [
    'error mau0: mau0.masters: display: unknown key bogus (priority, max_mbps, min_mbps, outstanding, window_ns, ids)',
    'warning mau0: mau0.masters: display has a priority, which is used only with "arbitration": "priority"',
    'warning mau0: mau0.masters: dma is not a traffic_gen whose accesses reach mau0 (display, cpu_ddr0); its settings are not used',
    'warning mau0: mau0.masters: cpu@ddr0 has a priority, which is used only with "arbitration": "priority"',
    'warning mau0: mau0.masters: cpu_ddr0 matches cpu_ddr0 and cpu@ddr0; only the first is used']);

  // Sweeping one QoS value: folded into the bus's masters text, starting from the platform's.
  const spec = { platform: 'x', sweep: [{ param: 'mau0.masters.cpu@ddr0.max_mbps', values: [4000, 8000] }, { param: 'mau0.masters.dma2.priority', values: [1] }] };
  assert.deepStrictEqual(perf.checkSweep(spec, doc), []);
  assert.deepStrictEqual(perf.checkSweep({ platform: 'x', sweep: [{ param: 'ddr0.masters.display.priority', values: [1] }, { param: 'nope.masters.a.priority', values: [1] }] }, doc), [
    'sweep[0]: ddr0 is a dram_ctrl; QoS settings (masters) belong to an at_bus', 'sweep[1]: the platform has no module nope']);
  const run = perf.expandSweep(spec)[1];
  assert.deepStrictEqual(perf.foldQos(doc, run.overrides), [
    { instance: 'mau0', param: 'masters', value: 'display: min_mbps=6000; cpu@ddr0: max_mbps=8000; dma2: priority=1' }]);
  // vp-run --param: a plain masters text first, then one value; other parameters pass through.
  assert.deepStrictEqual(perf.foldQos(doc, [{ instance: 'mau0', param: 'masters', value: 'display: priority=1' }, { instance: 'mau0.masters.display', param: 'max_mbps', value: 100 }, { instance: 'ddr0', param: 'qos', value: false }]), [
    { instance: 'mau0', param: 'masters', value: 'display: priority=1 max_mbps=100' }, { instance: 'ddr0', param: 'qos', value: false }]);
  const lua = perf.runLua(doc, { overrides: run.overrides, outFile: '/tmp/s.json' });
  assert.ok(lua.includes('platform["mau0"]["masters"] = "display: min_mbps=6000; cpu@ddr0: max_mbps=8000; dma2: priority=1"'), lua);

  // Statistics from perf 1.1.0 carry each master's bandwidth, settings and effect per bus.
  const stats = { format: 'vp-perf-stats', version: 1, complete: true, simTimeNs: 1000, initiators: [], memories: [], buses: [{
    name: 'platform.mau0', requestUtilization: 0.4, responseUtilization: 0.97, waitNs: { display: { count: 2, mean: 1, p99: 3 } },
    masters: { display: { bytes: 128, bandwidthMBps: 6000, grants: 2, urgentGrants: 2, limitedGrants: 0, limitWaitNs: 0, responseWaitNs: { count: 2, mean: 5, p99: 53.75 }, qos: 'min_mbps=6000' } } }] };
  assert.deepStrictEqual(perf.summary(stats).buses[0].masters, [{ label: 'display', qos: 'min_mbps=6000', bandwidthMBps: 6000, grants: 2, failed: 0, urgentGrants: 2, limitedGrants: 0, limitWaitNs: 0, waitP99: 3, responseWaitP99: 53.75, split: 0, pieces: 0, orderHeld: 0, orderWaitNs: 0 }]);
  assert.strictEqual(perf.metric(stats, 'buses.mau0.masters.display.urgentGrants'), 2);
  assert.strictEqual(perf.metric(stats, 'buses.mau0.masters.display.responseWaitNs.p99'), 53.75);
  assert.ok(perf.listMetrics(stats).includes('buses.mau0.masters.display.bandwidthMBps'));
});

test('perf: a system bus (crossbar) in front of two MAUs: relative_addresses, QoS behind a bus, data flow, statistics', () => {
  const core = require('../lib/platform/core');
  const perf = require('../lib/analysis/perf');
  const dataflow = require('../lib/platform/dataflow');
  const cat = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8'));
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'mau-sysbus.platform.json'), 'utf8'));
  const a = core.analyze(d, { catalog: cat });
  assert.deepStrictEqual(a.problems, []);
  assert.deepStrictEqual(a.buses.slice().sort(), ['mau0', 'mau1', 'sysbus']);
  const sw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'mau-sysbus.perfsweep.json'), 'utf8'));
  assert.deepStrictEqual(perf.checkSweep(sw, d), []);
  // The MAUs decode the same absolute addresses: the system bus passes them on unchanged.
  const lua = core.generate(d);
  assert.ok(lua.includes('target_socket = {address = 0x80000000, size = 0x60000000, relative_addresses = false, bind = "&sysbus.initiator_socket"};'), lua);
  assert.ok(lua.includes('topology = "crossbar";'));
  // The Ubuntu example has no such port: its Lua is unchanged (no relative_addresses anywhere).
  assert.ok(!core.generate(load()).includes('relative_addresses'));
  // Data flow from the CPU: DDR1 at its own address behind MAU1, not at 0x8000_0000 + 0x8000_0000.
  const reach = dataflow.reachFrom(a, 'cpu')[0].targets.map((t) => [t.instance, t.depth, '0x' + t.start.toString(16)]);
  assert.deepStrictEqual(reach, [['mau0', 0, '0x0'], ['ddr0', 1, '0x0'], ['mau1', 0, '0x80000000'], ['ddr1', 1, '0x80000000']]);
  const by = dataflow.reachedBy(a, 'ddr1').map((r) => [r.bus, '0x' + r.start.toString(16), r.path.join('>'), r.initiators.map((i) => i.base).join(',')]);
  assert.deepStrictEqual(by, [['sysbus', '0x80000000', 'sysbus>mau1', 'cpu,dma']]); // display's addresses are in DDR0
  assert.deepStrictEqual(dataflow.reachedBy(a, 'ddr1', { wired: true })[0].initiators.map((i) => i.base), ['display', 'cpu', 'dma']);
  // With relative addresses (the default) the window start is added, as on QBox's router.
  const rel = JSON.parse(JSON.stringify(d));
  delete rel.modules.mau1.ports.target_socket.relative_addresses;
  assert.strictEqual(dataflow.decode(core.analyze(rel), 'sysbus').find((t) => t.instance === 'ddr1').start, 0x100000000n);
  // QoS on a MAU names the masters behind the system bus.
  const bad = JSON.parse(JSON.stringify(d));
  bad.modules.mau0.params.masters = 'cpu: priority=3; dma: min_mbps=1';
  // Every master on the system bus counts as reaching each MAU behind it (the check does not decode addresses).
  assert.deepStrictEqual(core.analyze(bad).problems, []);
  bad.modules.mau0.params.masters = 'cpu: priority=3; gpu: min_mbps=1';
  assert.deepStrictEqual(core.analyze(bad).problems.map((x) => x.message), [
    'mau0.masters: gpu is not a traffic_gen whose accesses reach mau0 (display, cpu, dma); its settings are not used']);
  // The schema takes relative_addresses only with an address.
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', 'qbox-platform.schema.json'), 'utf8'));
  assert.strictEqual(schema.definitions.port.properties.relative_addresses.type, 'boolean');
  assert.deepStrictEqual(schema.definitions.port.dependencies.relative_addresses, ['address']);
  // Statistics of a crossbar: topology and each channel.
  const stats = { format: 'vp-perf-stats', version: 1, complete: true, simTimeNs: 1000, initiators: [], memories: [], buses: [{
    name: 'platform.sysbus', topology: 'crossbar', requestUtilization: 0.65, responseUtilization: 0.89, waitNs: {}, masters: {},
    channels: { request: { 'to mau0': 0.35, 'to mau1': 0.65 }, response: { 'to cpu': 0.89, 'to display': 0.47 } } }] };
  const b = perf.summary(stats).buses[0];
  assert.strictEqual(b.topology, 'crossbar');
  assert.deepStrictEqual(b.channels.request, { 'to mau0': 0.35, 'to mau1': 0.65 });
  assert.strictEqual(perf.metric(stats, 'buses.sysbus.channels.response.to cpu'), 0.89);
  assert.strictEqual(perf.summary({ initiators: [], memories: [], buses: [{ name: 'platform.bus', requestUtilization: 0.1, responseUtilization: 0.2 }] }).buses[0].topology, 'shared');
  // Failed accesses (perf 1.2.0) are counted apart and fail the run: a missing relative_addresses made them look like bandwidth.
  const lat = { count: 1, mean: 1, p50: 1, p99: 1, max: 1 };
  const failed = { initiators: [
    { name: 'platform.cpu', label: 'cpu', reads: 17153, writes: 7327, errors: 24098, firstError: 'access at 0x959f1e40 failed: TLM_ADDRESS_ERROR_RESPONSE', latencyNs: lat },
    { name: 'platform.display', label: 'display', reads: 10, writes: 0, errors: 0, latencyNs: lat }], buses: [], memories: [] };
  assert.deepStrictEqual(perf.failures(failed), ['cpu: 24098 of 48578 accesses failed (access at 0x959f1e40 failed: TLM_ADDRESS_ERROR_RESPONSE)']);
  assert.deepStrictEqual(perf.summary(failed).initiators.map((g) => g.errors), [24098, 0]);
  assert.deepStrictEqual(perf.failures({ initiators: [{ name: 'platform.x', reads: 1, writes: 0, latencyNs: lat }] }), []);
  // An address error gets the advice about addresses; a memory model that refused accesses says why itself.
  assert.match(perf.failureHint(failed), /^An address error means/);
  const refused = { initiators: [{ name: 'platform.dma', reads: 0, writes: 0, errors: 9, firstError: 'access at 0x8000000 failed: TLM_BURST_ERROR_RESPONSE', latencyNs: lat }],
    memories: [{ name: 'platform.ddr', model: 'DRAMSys 5.7.0 LPDDR4', rejected: 9, firstRejection: 'access at 0x8000000, 256 bytes: it is more bursts than the request buffer holds (request_buffer_size)' }] };
  assert.strictEqual(perf.failureHint(refused), 'ddr (DRAMSys 5.7.0 LPDDR4) refused 9 accesses, the first one the access at 0x8000000, 256 bytes: it is more bursts than the request buffer holds (request_buffer_size).');
  refused.initiators[0].firstError = 'access at 0x90000000 failed: TLM_ADDRESS_ERROR_RESPONSE';
  assert.match(perf.failureHint(refused), /refused 9 accesses.*An address error means/);
});

test('perf: the Performance panel has no style attributes and its script compiles', () => {
  const pv = require('../lib/webview/perfview');
  const html = pv.render('N3', 'x', 'Performance: t');
  assert.ok(!/<[a-z]+ [^>]*style="/.test(html.replace(/<style[\s\S]*?<\/style>/, '')));
  const scripts = [...html.matchAll(/<script nonce="N3">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.strictEqual(scripts.length, 1);
  assert.doesNotThrow(() => new Function(scripts[0]));
  for (const id of ['rerun', 'stop', 'csv', 'reveal', 'stats', 'body', 'tip', 'state-t']) assert.ok(html.includes(`id="${id}"`), id);
});

testAsync('perf: a sweep runs every combination with a stand-in simulator and keeps going after a failed run', async () => {
  const perf = require('../lib/analysis/perf');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-perf-'));
  // The stand-in reads the Lua, writes statistics where it is told, bandwidth = 100 x max_outstanding;
  // max_outstanding 3 "crashes" without statistics.
  const js = path.join(dir, 'fake.js');
  fs.writeFileSync(js, `const fs=require('fs');const lua=fs.readFileSync(process.argv[3],'utf8');
const out=/\\["output"\\] = "([^"]+)"/.exec(lua)[1];const n=Number((/\\["max_outstanding"\\] = (\\d+)/.exec(lua)||[0,1])[1]);
if(n===3){console.log('boom');process.exit(7)}
fs.writeFileSync(out,JSON.stringify({format:'vp-perf-stats',version:1,complete:true,simTimeNs:1000,initiators:[{name:'platform.cpu',label:'cpu',reads:1,writes:0,bytes:64,bandwidthMBps:100*n,latencyNs:{count:1,mean:10,p50:10,p99:10,max:10}}],buses:[],memories:[]}));console.log('perf: done');`);
  const exe = path.join(dir, 'fake-sim');
  fs.writeFileSync(exe, `#!/bin/sh\nexec "$VP_TEST_NODE" "${js}" "$@"\n`, { mode: 0o755 });
  process.env.VP_TEST_NODE = process.execPath;
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'ddr-contention.platform.json'), 'utf8'));
  const platformFile = path.join(dir, 'p.platform.json');
  fs.writeFileSync(platformFile, JSON.stringify(d));
  const spec = { platform: 'p.platform.json', sweep: [{ param: 'cpu.max_outstanding', values: [1, 2, 3, 4] }], metrics: ['initiators.cpu.bandwidthMBps'], checks: [{ metric: 'initiators.cpu.bandwidthMBps', min: 150 }] };
  const seen = [];
  const r = await perf.runSweep({ spec, doc: d, platformFile, exe, cwd: dir, outDir: path.join(dir, 'out'), jobs: 2, onProgress: (p) => seen.push(p.done) });
  assert.deepStrictEqual(seen, [1, 2, 3, 4]);
  assert.deepStrictEqual(r.runs.map((x) => [x.index, x.ok, x.metrics['initiators.cpu.bandwidthMBps']]), [[0, true, 100], [1, true, 200], [2, false, undefined], [3, true, 400]]);
  assert.match(r.runs[2].error, /no statistics were written \(exit 7\): boom/);
  assert.deepStrictEqual(r.checkResults.map((c) => c.ok), [false, true, false, true]);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'results.json'), 'utf8'));
  assert.strictEqual(saved.format, 'vp-perf-sweep');
  assert.ok(fs.existsSync(path.join(dir, 'out', 'results.csv')) && fs.existsSync(path.join(dir, 'out', 'run-3.json')));
  // The Lua files next to the platform are removed.
  assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.lua')), []);
  // One experiment; a timeout stops the simulator.
  const one = await perf.runExperiment({ doc: d, platformFile, exe, cwd: dir, outFile: path.join(dir, 'one.json') });
  assert.ok(one.ok && one.stats.initiators[0].bandwidthMBps === 100, JSON.stringify(one.error)); // no override: the stand-in's default
  const hang = path.join(dir, 'hang-sim');
  fs.writeFileSync(hang, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const t = await perf.runExperiment({ doc: d, platformFile, exe: hang, cwd: dir, outFile: path.join(dir, 'h.json'), timeoutMs: 300 });
  assert.ok(!t.ok && /timed out/.test(t.error));
  // vp-run --perf-sweep with JUnit: a failed check exits with 1.
  const vprun = require('../bin/vp-run.js');
  const specFile = path.join(dir, 's.perfsweep.json');
  fs.writeFileSync(specFile, JSON.stringify(spec));
  fs.writeFileSync(path.join(dir, 'perf.so'), '');
  const o = vprun.parseArgs(['--perf-sweep', specFile, '--exe', exe, '--qbox', dir, '--out', path.join(dir, 'o2'), '--junit', path.join(dir, 'j.xml'), '--quiet']);
  const logs = [];
  const code = await vprun.perfSweepCmd(o, (x) => logs.push(x));
  assert.strictEqual(code, vprun.EXIT.FAIL, logs.join('\n'));
  const xml = fs.readFileSync(path.join(dir, 'j.xml'), 'utf8');
  assert.match(xml, /tests="5" failures="3"/); // 4 checks (2 fail) + the failed run
  // --param reaches perf runs: max_outstanding 3 makes the stand-in fail.
  const po = vprun.parseArgs(['--perf', '--exe', exe, '--qbox', dir, '--out', path.join(dir, 'p3.json'), '--param', 'cpu.max_outstanding=3', '--quiet', platformFile]);
  assert.strictEqual(await vprun.perfCmd(po, () => {}), vprun.EXIT.SIM);
  const po2 = vprun.parseArgs(['--perf', '--exe', exe, '--qbox', dir, '--out', path.join(dir, 'p2.json'), '--param', 'cpu.max_outstanding=2', '--quiet', platformFile]);
  assert.strictEqual(await vprun.perfCmd(po2, () => {}), vprun.EXIT.PASS);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'p2.json'), 'utf8')).initiators[0].bandwidthMBps, 200);
  assert.throws(() => vprun.parseArgs(['--perf-sweep', specFile, 'p.platform.json']), /give no platform file/);
  assert.throws(() => vprun.parseArgs(['--perf', '--expect', 'x', 'p.platform.json']), /takes no steps/);
  fs.rmSync(dir, { recursive: true, force: true });
});

testAsync('perf: how a run that can be stopped ended (done, stopped, could not be made), and the panel\'s use of it', async () => {
  const perf = require('../lib/analysis/perf');
  // Done.
  assert.deepStrictEqual(await perf.outcome(async () => ({ ok: true }), { aborted: false }), { stopped: false, value: { ok: true }, error: undefined });
  // Stopped while it ran: the run still resolves, with what the stopped simulator left.
  const signal = { aborted: false };
  const stopped = await perf.outcome(async () => { signal.aborted = true; return { ok: false, error: 'no statistics were written (exit SIGHUP)' }; }, signal);
  assert.strictEqual(stopped.stopped, true);
  assert.strictEqual(stopped.value.ok, false);
  // Could not be made: the error is given, not thrown, so the caller can set its status first.
  const failed = await perf.outcome(() => { throw new Error('EACCES: permission denied, mkdir perf-results'); }, { aborted: false });
  assert.ok(!failed.stopped && failed.value === undefined && /EACCES/.test(failed.error.message));
  const rejected = await perf.outcome(() => Promise.reject(new Error('gone')), undefined);
  assert.ok(!rejected.stopped && rejected.error.message === 'gone');
  // A real case of "could not be made": the results folder is a file.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-perf-outcome-'));
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'ddr-contention.platform.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'perf-results'), 'not a folder');
  const made = await perf.outcome(() => perf.runExperiment({ doc: d, platformFile: path.join(dir, 'p.platform.json'), exe: 'none', cwd: dir, outFile: path.join(dir, 'perf-results', 'p.perf.json') }), { aborted: false });
  assert.ok(made.error && !made.stopped, 'runExperiment rejects when it cannot make the results folder');
  fs.rmSync(dir, { recursive: true, force: true });
  // The panel (src/perfUi.js): after either kind of run the Stop state is cleared, a stopped run says
  // "Stopped", and a run that could not be made says "Failed" before the error goes to the caller,
  // so the panel does not stay on "Running". No return inside a finally block.
  const ui = extensionFiles().find(([name]) => name.replace(/\\/g, '/') === 'src/perfUi.js')[1];
  assert.strictEqual((ui.match(/const end = await perf\.outcome\(/g) || []).length, 2);
  assert.strictEqual((ui.match(/\), shared\.perfAbort\);\r?\n {2}shared\.perfAbort = undefined;/g) || []).length, 2);
  assert.match(ui, /if \(end\.stopped\) \{ perfStatus\('idle', 'Stopped', false\); return; \}\r?\n(?: {2}\/\/[^\n]*\n)* {2}if \(end\.error\) \{ perfStatus\('bad', 'Failed', false, end\.error\.message\); throw end\.error; \}/);
  assert.ok(!/finally/.test(ui) && !/no-unsafe-finally/.test(ui));
});

test('perf: dramsys_ctrl is a DRAM model in a library of its own', () => {
  const perf = require('../lib/analysis/perf');
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'ddr-contention.platform.json'), 'utf8'));
  assert.deepStrictEqual(perf.missingLibraries(d, '/qbox/build', () => false), []);
  d.modules.ddr = { type: 'dramsys_ctrl', params: { config: 'lpddr4-example.json', scheduler: 'FrFcfs' }, ports: d.modules.ddr.ports };
  assert.ok(perf.isPerfPlatform({ modules: { ddr: d.modules.ddr } }));
  // The catalog knows the type, its socket and its parameters: no problems, and at_bus is its bus.
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8'));
  assert.deepStrictEqual(catalog.modules.dramsys_ctrl.introspection.ports.map((p) => p.name), ['target_socket']);
  assert.deepStrictEqual(core.analyze(d, { catalog }).problems.filter((p) => p.severity === 'error'), []);
  const bad = JSON.parse(JSON.stringify(d));
  bad.modules.ddr.params.sheduler = 'Fifo';
  assert.ok(core.analyze(bad, { catalog }).problems.some((p) => /sheduler/.test(p.message)));
  // Its library is checked before the simulator starts.
  const seen = [];
  const missing = perf.missingLibraries(d, '/qbox/build', (f) => { seen.push(f); return false; });
  assert.strictEqual(missing.length, 1);
  assert.ok(/dramsys_ctrl\.so/.test(missing[0].text) && /ENABLE_DRAMSYS=ON/.test(missing[0].text));
  assert.deepStrictEqual(seen, [path.join('/qbox/build', 'dramsys_ctrl.so')]);
  assert.deepStrictEqual(perf.missingLibraries(d, '/qbox/build', () => true), []);
  // The sweep template offers its metrics, and the summary carries the model's name.
  assert.ok(perf.sweepTemplate(d, 'x.platform.json').metrics.includes('memories.ddr.rowHitRate'));
  const stats = perf.parseStats(JSON.stringify({ format: 'vp-perf-stats', simTimeNs: 1000, initiators: [], buses: [],
    memories: [{ name: 'platform.ddr', bandwidthMBps: 3867, dataBusUtilization: 0.6, rowHitRate: 0.9, rowHits: 9, rowMisses: 1, rowConflicts: 0, refreshes: 0, serviceNs: { mean: 1, p99: 2 }, model: 'DRAMSys 5.7.0 LPDDR4', rejected: 3, detail: { statistics: {} } }] }));
  const m = perf.summary(stats).memories[0];
  assert.strictEqual(m.model, 'DRAMSys 5.7.0 LPDDR4');
  assert.strictEqual(m.rejected, 3);
  assert.strictEqual(m.setup, null); // nothing in the detail about what ran
  const run = perf.summary({ memories: [{ name: 'platform.ddr', serviceNs: {}, detail: { memspec: 'MICRON_4Gb_DDR4-1866_8bit_A', config: '/x/configs/ddr4-example.json', memoryBytes: 4294967296, maxBandwidthMBps: 14925.4, statistics: {} } }] }).memories[0];
  assert.deepStrictEqual(run.setup, { part: 'MICRON_4Gb_DDR4-1866_8bit_A', config: 'ddr4-example.json', bytes: 4294967296, maxMBps: 14925.4 });
  assert.strictEqual(perf.summary({ memories: [{ name: 'platform.ddr', serviceNs: {} }] }).memories[0].setup, null); // dram_ctrl
});

test('perf: several at_bus into one at_bus (AXI channels into an arbiter) raise no warning, and QoS sees their masters', () => {
  const gen = (bus) => ({ type: 'traffic_gen', dylib: 'perf', params: {}, ports: { initiator_socket: { bind: bus + '.target_socket' } } });
  const doc = {
    schemaVersion: '0.2', name: 'x', platform: { moduletype: 'Container' },
    modules: {
      a: gen('axi0'), b: gen('axi1'),
      axi0: { type: 'at_bus', dylib: 'perf' },
      axi1: { type: 'at_bus', dylib: 'perf', ports: { initiator_socket: { bind: 'arb.target_socket' } } },
      arb: { type: 'at_bus', dylib: 'perf', params: { arbitration: 'priority', masters: 'a: priority=2; b: min_mbps=100' },
        ports: { target_socket: { address: '0x0', size: '0x1000', relative_addresses: false, bind: 'axi0.initiator_socket' } } },
    },
  };
  const messages = core.analyze(doc).problems.map((p) => p.message);
  assert.ok(!messages.some((m) => /approximately-timed initiators only/.test(m)), messages.join('\n'));
  assert.ok(!messages.some((m) => /whose accesses reach/.test(m)), messages.join('\n'));
  // every channel reaches the arbiter through the window it declared once
  const an = core.analyze(doc);
  assert.deepStrictEqual(an.memoryMap.filter((r) => r.instance === 'arb').map((r) => r.bus).sort(), ['axi0', 'axi1']);
  assert.ok(!an.connections.some((c) => c.from === 'axi1'));
  const html = require('../lib/webview/view').render(doc, an);
  assert.ok(/<title>axi1 → arb<\/title>/.test(html) && /<title>axi0 → arb<\/title>/.test(html));
  assert.ok(/from axi0, axi1/.test(html));
  // a route: with an initiator it takes that master's channel; from a bus's own table it starts at that bus
  doc.modules.mem = { type: 'dram_ctrl', dylib: 'perf', ports: { target_socket: { address: '0x0', size: '0x1000', bind: 'arb.initiator_socket' } } };
  const df = require('../lib/platform/dataflow');
  const table = df.routeTable(core.analyze(doc));
  assert.deepStrictEqual(df.routeFor(table, { region: 'mem.target_socket', from: 'b' }).buses, ['axi1', 'arb']);
  assert.deepStrictEqual(df.routeFor(table, { region: 'mem.target_socket', bus: 'arb' }).buses, ['arb']);
  // the data-flow lists follow a traffic_gen's address range (address, size); a replayed one has none
  doc.modules.mem2 = { type: 'dram_ctrl', dylib: 'perf', ports: { target_socket: { address: '0x800', size: '0x800', bind: 'arb.initiator_socket' } } };
  doc.modules.mem.ports.target_socket.size = '0x800';
  doc.modules.a.params = { address: '0x0', size: '0x400' };
  doc.modules.b.params = { address: 2048, size: 16 };
  let an2 = core.analyze(doc);
  assert.deepStrictEqual(df.initiatorRange(an2, 'b'), { start: 2048n, end: 2063n });
  assert.deepStrictEqual(df.reachedBy(an2, 'mem').flatMap((r) => r.initiators.map((x) => x.base)), ['a']);
  assert.deepStrictEqual(df.reachedBy(an2, 'mem2').flatMap((r) => r.initiators.map((x) => x.base)), ['b']);
  assert.deepStrictEqual(df.reachedBy(an2, 'mem', { wired: true }).flatMap((r) => r.initiators.map((x) => x.base)).sort(), ['a', 'b']);
  assert.deepStrictEqual(df.reachFrom(an2, 'b')[0].targets.map((t) => t.instance), ['arb', 'mem2']);
  assert.ok(df.routeFor(df.routeTable(an2), { region: 'mem.target_socket', from: 'b' }).buses.includes('axi1')); // a route is still by the wiring
  doc.modules.b.params.replay = 'x.csv';
  an2 = core.analyze(doc);
  assert.strictEqual(df.initiatorRange(an2, 'b'), null);
  assert.deepStrictEqual(df.reachedBy(an2, 'mem').flatMap((r) => r.initiators.map((x) => x.base)).sort(), ['a', 'b']);
  doc.modules.a.params = {}; doc.modules.b.params = {};
  delete doc.modules.mem2;
  delete doc.modules.mem;
  doc.modules.arb.params.masters = 'nobody: priority=2';
  assert.ok(core.analyze(doc).problems.some((p) => /nobody is not a traffic_gen whose accesses reach arb \(a, b\)/.test(p.message)));
});

test('perf: masters against what they need (perf 1.4.0): verdict, console lines, summary', () => {
  const perf = require('../lib/analysis/perf');
  const lat = { count: 1, mean: 1, p50: 1, p99: 2, max: 3 };
  const gen = (label, check, extra = {}) => Object.assign({ name: 'platform.' + label, label, reads: 1, writes: 0, bytes: 64, errors: 0, bandwidthMBps: 10, latencyNs: lat, check }, extra);
  const stats = {
    simTimeNs: 1000, complete: true, buses: [], memories: [],
    initiators: [
      gen('display', { result: 'fail', reasons: ['got 1862 of the 2000 MB/s it needs', 'its buffer ran empty 3 times, 90 ns in all'], requiredMBps: 2000, maxLatencyNs: 0, late: 0,
        buffer: { kind: 'sink', bytes: 32768, rateMBps: 2000, events: 3, badNs: 90, minBytes: 0, maxBytes: 16000 } },
      { lagNs: { count: 1, mean: 5, p50: 5, p99: 30000, max: 34000 }, totalNs: { count: 1, mean: 6, p50: 6, p99: 30002, max: 34003 } }),
      gen('hdmi', { result: 'pass', reasons: [], requiredMBps: 1500, maxLatencyNs: 0, late: 0 }),
      gen('cpu', { result: 'none', reasons: [], requiredMBps: 0, maxLatencyNs: 0, late: 0 }),
    ],
  };
  const v = perf.verdict(stats);
  assert.deepStrictEqual([v.result, v.failed], ['fail', ['display']]);
  assert.deepStrictEqual(perf.verdictLines(stats), [
    'FAIL display: got 1862 of the 2000 MB/s it needs; its buffer ran empty 3 times, 90 ns in all', 'PASS hdmi', '1 of 2 masters do not get what they need']);
  const sum = perf.summary(stats);
  assert.deepStrictEqual([sum.verdict, sum.failed], ['fail', ['display']]);
  const d = sum.initiators[0];
  assert.deepStrictEqual([d.check, d.requiredMBps, d.lagP99, d.lagMax, d.totalMax, d.buffer.kind], ['fail', 2000, 30000, 34000, 34003, 'sink']);
  assert.strictEqual(sum.initiators[2].check, 'none');
  // every master that asks gets it
  stats.initiators[0].check = { result: 'pass', reasons: [] };
  assert.deepStrictEqual(perf.verdictLines(stats), ['PASS display', 'PASS hdmi', 'all 2 masters get what they need']);
  // statistics from before 1.4.0 have no check: nothing to say, and the summary still works
  for (const g of stats.initiators) delete g.check;
  assert.deepStrictEqual([perf.verdict(stats).result, perf.verdictLines(stats)], ['none', []]);
  assert.deepStrictEqual([perf.summary(stats).initiators[0].check, perf.summary(stats).initiators[1].lagMax], ['none', 0]);
  // perf 1.5.0: the series over time and the measuring window pass through; older statistics have none
  assert.deepStrictEqual([sum.window, sum.binNs, sum.initiators[0].series], [null, 0, null]);
  const timed = Object.assign({}, stats, { window: { fromNs: 100, untilNs: 900 }, timeline: { binNs: 64 },
    buses: [{ name: 'platform.bus', requestUtilization: 0.1, responseUtilization: 0.2, series: { request: { shared: [0.1] }, response: { shared: [0.2] } } }],
    memories: [{ name: 'platform.ddr', serviceNs: {}, series: [5, 6] }] });
  timed.initiators = stats.initiators.map((g, i) => (i ? g : Object.assign({}, g, { series: [1, 2, 3] })));
  const st = perf.summary(timed);
  assert.deepStrictEqual([st.window, st.binNs, st.initiators[0].series, st.buses[0].series.response.shared, st.memories[0].series],
    [{ fromNs: 100, untilNs: 900 }, 64, [1, 2, 3], [0.2], [5, 6]]);
  // the numeric form for sweeps and their checks
  stats.initiators[0].check = { result: 'fail', reasons: ['x'], failedChecks: 1 };
  assert.strictEqual(perf.metric(stats, 'initiators.display.check.failedChecks'), 1);
});

test('perf: AXI read and write channels and interleaved targets on an at_bus (perf 1.6.0)', () => {
  const core = require('../lib/platform/core');
  const perf = require('../lib/analysis/perf');
  const cat = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8'));
  const fresh = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'ddr-2ch.platform.json'), 'utf8'));
  const problems = (change) => { const d = fresh(); change(d.modules.bus.params); return core.analyze(d, { catalog: cat }).problems.map((p) => p.severity + ': ' + p.message); };
  // The two memories of the example are equal and follow one another: they may share their ranges in turn.
  assert.deepStrictEqual(problems((p) => { p.channels = 'axi'; p.interleave = 'ddr0 ddr1'; p.interleave_bytes = 4096; }), []);
  const d = fresh();
  Object.assign(d.modules.bus.params, { channels: 'axi', interleave: 'ddr0 ddr1' });
  const lua = core.generate(d);
  assert.ok(lua.includes('channels = "axi";') && lua.includes('interleave = "ddr0 ddr1";'), lua);
  // The same mistakes perf.so stops on are reported before the run.
  assert.ok(/channels must be "combined" or "axi"/.test(problems((p) => { p.channels = 'ahb'; })[0]));
  assert.ok(/nope is not a target of bus/.test(problems((p) => { p.interleave = 'ddr0 nope'; })[0]));
  assert.ok(/two targets or more/.test(problems((p) => { p.interleave = 'ddr0'; })[0]));
  assert.ok(/named twice/.test(problems((p) => { p.interleave = 'ddr0 ddr0'; })[0]));
  assert.ok(/multiple of interleave_bytes \(3000\)/.test(problems((p) => { p.interleave = 'ddr0, ddr1'; p.interleave_bytes = 3000; })[0]));
  const apart = fresh();
  apart.modules.bus.params.interleave = 'ddr0 ddr1';
  apart.modules.ddr1.ports.target_socket.address = '0x40000000';
  assert.ok(core.analyze(apart, { catalog: cat }).problems.some((p) => /must be equal in size and follow one another/.test(p.message)));
  // Statistics: the mode, the interleaved targets, and a read and a write lane per channel.
  const stats = { format: 'vp-perf-stats', version: 1, initiators: [], memories: [], buses: [{
    name: 'platform.bus', topology: 'shared', channelMode: 'axi', interleave: 'ddr0, ddr1 every 4096 bytes', requestUtilization: 0.4, responseUtilization: 0.7,
    channels: { request: { read: 0.1, write: 0.4 }, response: { read: 0.7, write: 0.05 } }, waitNs: {}, masters: {} }] };
  const b = perf.summary(stats).buses[0];
  assert.strictEqual(b.channelMode, 'axi');
  assert.strictEqual(b.interleave, 'ddr0, ddr1 every 4096 bytes');
  assert.deepStrictEqual(b.channels.response, { read: 0.7, write: 0.05 });
  assert.strictEqual(perf.metric(stats, 'buses.bus.channels.response.read'), 0.7);
  // Older statistics have neither.
  assert.strictEqual(perf.summary({ ...stats, buses: [{ name: 'platform.bus', requestUtilization: 0, responseUtilization: 0 }] }).buses[0].channelMode, 'combined');
});

test('perf: where the time of an access goes, and what holds a master up (perf 1.7.0)', () => {
  const perf = require('../lib/analysis/perf');
  const lat = { mean: 300, p50: 250, p99: 900, max: 1000 };
  const time = (o) => Object.assign({ total: 0, lag: 0, arbitration: 0, limit: 0, transfer: 0, backpressure: 0, target: 0, response: 0, other: 0 }, o);
  const stats = { format: 'vp-perf-stats', version: 1, memories: [],
    initiators: [
      { name: 'platform.pq', label: 'pq', reads: 10, writes: 5, bytes: 960, bandwidthMBps: 3400, latencyNs: lat, check: { result: 'fail', reasons: ['got 3400 of the 4500 MB/s it needs'], requiredMBps: 4500 },
        timeNs: time({ total: 60000, lag: 59700, arbitration: 5, transfer: 45, target: 190, response: 60 }) },
      { name: 'platform.gpu', label: 'gpu', reads: 10, writes: 5, bytes: 960, bandwidthMBps: 800, latencyNs: lat, check: { result: 'fail', reasons: ['got 800 of the 1500 MB/s it needs'], requiredMBps: 1500 },
        timeNs: time({ total: 1000, arbitration: 700, transfer: 45, target: 200, response: 55 }) },
      { name: 'platform.old', label: 'old', reads: 1, writes: 0, bytes: 64, bandwidthMBps: 1, latencyNs: lat }],
    buses: [
      { name: 'platform.axi7', requestUtilization: 0.9, responseUtilization: 0.5, masters: {
        gpu: { bandwidthMBps: 800, timeNs: { arbitration: 650, limit: 0, backpressure: 0, target: 0, response: 50, transfer: 20 } },
        cpu: { bandwidthMBps: 2900, timeNs: { arbitration: 3 } }, osd: { bandwidthMBps: 100 } } },
      { name: 'platform.mau1', requestUtilization: 0.1, responseUtilization: 0.1, masters: {
        gpu: { bandwidthMBps: 800, timeNs: { arbitration: 50, target: 200, response: 5 } }, pq: { bandwidthMBps: 3400, timeNs: { target: 190, arbitration: 5 } } } }] };
  const a = perf.attribution(stats);
  assert.deepStrictEqual(a.map((x) => [x.label, x.top]), [['pq', 'lag'], ['gpu', 'arbitration']]); // none for statistics without the numbers
  assert.deepStrictEqual(a[0].stages.map((s) => s.key), perf.STAGES.map(([k]) => k));
  assert.ok(Math.abs(a[0].stages.reduce((n, s) => n + s.share, 0) - 1) < 1e-9);
  assert.strictEqual(a[0].inFlight, 300);
  // Waiting to issue is a symptom: the sentence says what the accesses in flight wait for.
  assert.strictEqual(a[0].text, 'waits 59.7 µs before it can issue an access: every place of its max_outstanding is taken, because an access in flight takes 300 ns, 63% of it in the memory behind mau1 (its queue and the access itself)');
  // Waiting for a grant: on which bus, and who is busy there.
  assert.strictEqual(a[1].bus.arbitration, 'axi7');
  assert.strictEqual(a[1].text, "70% of an access's 1.0 µs is waiting for a grant on axi7 (busiest there: cpu 2900 MB/s, osd 100 MB/s); it gets more only if an access takes less time or more of them are in flight (max_outstanding)");
  const lines = perf.verdictLines(stats);
  assert.strictEqual(lines[0], 'FAIL pq: got 3400 of the 4500 MB/s it needs');
  assert.ok(lines[1].startsWith('     pq waits 59.7 µs'));
  assert.strictEqual(lines.length, 5);
  const sum = perf.summary(stats);
  assert.strictEqual(sum.attribution.length, 2);
  assert.deepStrictEqual(sum.stages, perf.STAGES);
  assert.deepStrictEqual(perf.summary({ ...stats, initiators: [stats.initiators[2]] }).attribution, []);
});

test('perf: scenarios (use cases) in a sweep file: masters off, values set, one check per scenario', () => {
  const perf = require('../lib/analysis/perf');
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'mau-sysbus.platform.json'), 'utf8'));
  const spec = { platform: 'mau-sysbus.platform.json', scenarios: [
    { name: 'all on' },
    { name: 'no dma', description: 'x', off: ['dma'], set: { 'cpu.max_outstanding': 8, 'sysbus.masters.display.min_mbps': 3000 } }] };
  assert.deepStrictEqual(perf.checkSweep(spec, doc), []);
  assert.strictEqual(perf.runCount(spec), 2);
  const runs = perf.expandSweep(spec);
  assert.deepStrictEqual(runs.map((r) => [r.index, r.scenario, r.off, r.values]), [[0, 'all on', [], { scenario: 'all on' }], [1, 'no dma', ['dma'], { scenario: 'no dma' }]]);
  // A master that is off stays in the platform and is told not to run (traffic_gen "enabled", perf 1.8.0).
  assert.deepStrictEqual(runs[1].overrides, [{ instance: 'cpu', param: 'max_outstanding', value: 8 }, { instance: 'sysbus.masters.display', param: 'min_mbps', value: 3000 }, { instance: 'dma', param: 'enabled', value: false }]);
  const lua = perf.runLua(doc, { overrides: runs[1].overrides, outFile: '/tmp/x.json' });
  assert.ok(lua.includes('platform["dma"]["enabled"] = false'), lua.slice(-600));
  assert.ok(lua.includes('platform["cpu"]["max_outstanding"] = 8'), lua.slice(-600));
  assert.strictEqual(perf.runLabel(runs[1].values, runs[1].scenario), 'no dma');
  // With a sweep too: every scenario for every combination, the scenario slowest; a swept value wins over "set".
  const both = Object.assign({}, spec, { sweep: [{ param: 'cpu.max_outstanding', values: [4, 16] }] });
  assert.strictEqual(perf.runCount(both), 4);
  const b = perf.expandSweep(both);
  assert.deepStrictEqual(b.map((r) => perf.runLabel(r.values, r.scenario)), ['all on, cpu.max_outstanding=4', 'all on, cpu.max_outstanding=16', 'no dma, cpu.max_outstanding=4', 'no dma, cpu.max_outstanding=16']);
  assert.strictEqual(b[3].overrides.find((o) => o.instance === 'cpu').value, 16);
  assert.deepStrictEqual(perf.checkSweep(Object.assign({}, both, { checks: [{ metric: 'initiators.cpu.bandwidthMBps', min: 1, where: { scenario: 'no dma' } }] }), doc), []);
  // A plain sweep is as before.
  assert.deepStrictEqual(perf.expandSweep({ sweep: [{ param: 'cpu.max_outstanding', values: [4] }] })[0], { index: 0, values: { 'cpu.max_outstanding': 4 }, scenario: undefined, off: [], overrides: [{ instance: 'cpu', param: 'max_outstanding', value: 4 }] });
  // Mistakes.
  const bad = (sc) => perf.checkSweep({ platform: 'p', scenarios: sc }, doc).join(' | ');
  assert.ok(/at least one scenario/.test(bad([])));
  assert.ok(/"name" is missing/.test(bad([{}])));
  assert.ok(/used twice/.test(bad([{ name: 'a' }, { name: 'a' }])));
  assert.ok(/"off" names nope, which the platform does not have/.test(bad([{ name: 'a', off: ['nope'] }])));
  assert.ok(/"off" names sysbus, a at_bus; only a traffic_gen/.test(bad([{ name: 'a', off: ['sysbus'] }])));
  assert.ok(/every traffic_gen is off/.test(bad([{ name: 'a', off: ['cpu', 'display', 'dma'] }])));
  assert.ok(/dma is off in this scenario/.test(bad([{ name: 'a', off: ['dma'], set: { 'dma.rate_mbps': 1 } }])));
  assert.ok(/no module gpu/.test(bad([{ name: 'a', set: { 'gpu.rate_mbps': 1 } }])));
  assert.ok(/"sweep" must list|or give "scenarios"/.test(perf.checkSweep({ platform: 'p' }, doc).join(' ')));
  // What a run did, in short: every master, the busiest channel and memory, and why a master fails.
  const lat = { mean: 300, p50: 250, p99: 900, max: 1000 };
  const stats = { format: 'vp-perf-stats', version: 1, perfVersion: '1.8.0',
    initiators: [
      { name: 'platform.cpu', label: 'cpu', reads: 1, writes: 0, bytes: 64, bandwidthMBps: 900, latencyNs: lat, check: { result: 'fail', reasons: ['got 900 of the 1000 MB/s it needs'], requiredMBps: 1000 },
        timeNs: { total: 400, lag: 0, arbitration: 300, limit: 0, transfer: 40, backpressure: 0, target: 50, response: 10, other: 0 } },
      { name: 'platform.dma', label: 'dma', reads: 0, writes: 0, bytes: 0, bandwidthMBps: 0, latencyNs: lat, enabled: false, check: { result: 'none', reasons: [] } }],
    buses: [{ name: 'platform.bus', topology: 'shared', requestUtilization: 0.3, responseUtilization: 0.95, channels: { request: { shared: 0.3 }, response: { shared: 0.95 } },
      masters: { cpu: { bandwidthMBps: 900, timeNs: { arbitration: 300 } } } }],
    memories: [{ name: 'platform.ddr', bandwidthMBps: 900, dataBusUtilization: 0.4, serviceNs: lat }] };
  const d = perf.runDigest(stats);
  assert.deepStrictEqual(d.busiestBus, { text: 'bus response', use: 0.95 });
  assert.deepStrictEqual(d.busiestMemory, { text: 'ddr', use: 0.4 });
  assert.deepStrictEqual(d.masters.map((m) => [m.label, m.off, m.check, m.mbps, m.need]), [['cpu', false, 'fail', 900, 1000], ['dma', true, 'none', 0, 0]]);
  assert.ok(d.masters[0].why.includes('waiting for a grant on bus'));
  assert.strictEqual(perf.summary(stats).initiators[1].enabled, false);
  // The schema takes a file with scenarios alone, and still one with a sweep alone.
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', 'vp-perfsweep.schema.json'), 'utf8'));
  assert.deepStrictEqual(schema.required, ['platform']);
  assert.deepStrictEqual(schema.anyOf, [{ required: ['sweep'] }, { required: ['scenarios'] }]);
  assert.deepStrictEqual(Object.keys(schema.properties.scenarios.items.properties), ['name', 'description', 'set', 'off']);
});

test('perf: the power a memory model works out is a number of the memory, a metric, and adds up', () => {
  const perf = require('../lib/analysis/perf');
  const mem = (name, bytes, w) => ({ name: 'platform.' + name, reads: 1, writes: 0, bytes, rowHits: 1, rowMisses: 0, rowConflicts: 0, refreshes: 0, dataBusUtilization: 0.4, rowHitRate: 1, bandwidthMBps: 100, serviceNs: { count: 1, mean: 1, p50: 1, p99: 1, max: 1 },
    model: w ? 'DRAMSys 5.7.0 LPDDR4' : '', detail: w ? { memspec: 'X', power: { models: 1, totalEnergyJ: w.e, coreEnergyJ: w.e * 0.9, interfaceEnergyJ: w.e * 0.1, averagePowerW: w.p, dataToggling: 0.5 } } : undefined });
  const text = JSON.stringify({ format: 'vp-perf-stats', version: 1, complete: true, simTimeNs: 200000, initiators: [], buses: [],
    memories: [mem('ddr0', 1000000, { e: 50e-6, p: 0.25 }), mem('ddr1', 3000000, { e: 30e-6, p: 0.15 }), mem('plain', 500, null)] });
  const s = perf.parseStats(text);
  // 50 uJ over 8,000,000 bits is 6.25 pJ a bit.
  assert.deepStrictEqual([s.memories[0].powerMw, s.memories[0].energyUj, s.memories[0].energyPerBitPj], [250, 50, 6.25]);
  assert.strictEqual(s.memories[2].powerMw, undefined);
  assert.strictEqual(perf.metric(s, 'memories.ddr1.powerMw'), 150);
  assert.strictEqual(perf.metric(s, 'memories.ddr0.energyPerBitPj'), 6.25);
  assert.ok(perf.defaultMetrics(s).includes('memories.ddr0.powerMw') && !perf.defaultMetrics(s).includes('memories.plain.powerMw'));
  // Together: 400 mW, 80 uJ over 32,000,000 bits.
  const t = perf.totalPower(s);
  assert.deepStrictEqual([t.mW, t.energyUj, t.pJPerBit, t.memories], [400, 80, 2.5, 2]);
  const sum = perf.summary(s);
  assert.strictEqual(sum.power.mW, 400);
  assert.deepStrictEqual([sum.memories[0].power.mW, sum.memories[0].power.toggling, sum.memories[2].power], [250, 0.5, null]);
  assert.strictEqual(perf.runDigest(s).power.mW, 400);
  // A memory that moved nothing has a power but no energy per bit; a model without power gives none.
  const idle = perf.parseStats(JSON.stringify({ format: 'vp-perf-stats', version: 1, complete: true, simTimeNs: 1, initiators: [], buses: [], memories: [mem('m', 0, { e: 1e-6, p: 0.1 })] }));
  assert.strictEqual(idle.memories[0].energyPerBitPj, undefined);
  assert.strictEqual(perf.totalPower(idle).pJPerBit, null);
  assert.strictEqual(perf.totalPower(perf.parseStats(JSON.stringify({ format: 'vp-perf-stats', version: 1, initiators: [], buses: [], memories: [mem('m', 5, null)] }))), null);
  // A specification without currents: the model says why it gives no power, and that is passed on.
  const noted = mem('n', 5, null); noted.detail = { memspec: 'JEDEC', powerNote: 'the memory specification gives no currents' };
  const ns = perf.summary(perf.parseStats(JSON.stringify({ format: 'vp-perf-stats', version: 1, complete: true, simTimeNs: 1, initiators: [], buses: [], memories: [noted] })));
  assert.deepStrictEqual([ns.power, ns.memories[0].power, ns.memories[0].powerNote], [null, null, 'the memory specification gives no currents']);
});

test('perf: bursts and responses in order on an at_bus (perf 1.11.0)', () => {
  const core = require('../lib/platform/core');
  const perf = require('../lib/analysis/perf');
  const qos = require('../lib/analysis/qos');
  const cat = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8'));
  const fresh = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'ddr-2ch.platform.json'), 'utf8'));
  const problems = (change) => { const d = fresh(); change(d.modules.bus.params); return core.analyze(d, { catalog: cat }).problems.map((p) => p.severity + ': ' + p.message); };
  assert.deepStrictEqual(problems((p) => Object.assign(p, { ordering: 'id', burst_max_bytes: 4096, burst_boundary_bytes: 4096, interleave: 'ddr0 ddr1', interleave_split: true, masters: 'cpu: ids=4' })), []);
  assert.ok(/ordering must be "none" or "id"/.test(problems((p) => { p.ordering = 'strict'; })[0]));
  assert.ok(/interleave_split has no effect/.test(problems((p) => { p.interleave_split = true; })[0]));
  assert.deepStrictEqual(qos.parseMasters('cpu: ids=4'), { entries: [{ name: 'cpu', settings: { ids: 4 } }], errors: [] });
  // What the statistics say reaches the summary; statistics of an older perf.so read as "nothing cut, no order".
  const stats = {
    format: 'vp-perf-stats', perfVersion: '1.11.0', simulatedNs: 1000, initiators: [], memories: [],
    buses: [{ name: 'platform.bus', topology: 'shared', channelMode: 'axi', ordering: 'id', bursts: 'at most 4096 bytes a burst', requestUtilization: 0.1, responseUtilization: 0.2,
      channels: { request: {}, response: {} }, waitNs: {}, masters: { cpu: { bytes: 1, bandwidthMBps: 1, grants: 8, split: 2, pieces: 8, orderHeld: 3, orderWaitNs: 12.5 } } },
    { name: 'platform.old', masters: { cpu: { bytes: 1, bandwidthMBps: 1, grants: 1 } } }],
  };
  const s = perf.summary(perf.parseStats(JSON.stringify(stats)));
  assert.deepStrictEqual([s.buses[0].ordering, s.buses[0].bursts], ['id', 'at most 4096 bytes a burst']);
  assert.deepStrictEqual([s.buses[0].masters[0].split, s.buses[0].masters[0].pieces, s.buses[0].masters[0].orderHeld, s.buses[0].masters[0].orderWaitNs], [2, 8, 3, 12.5]);
  assert.deepStrictEqual([s.buses[1].ordering, s.buses[1].bursts, s.buses[1].masters[0].pieces], ['none', '', 0]);
});

test('perf: what crossing between buses of another clock or width cost reaches the summary (perf 1.13.0)', () => {
  const perf = require('../lib/analysis/perf');
  const cat = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8'));
  const names = cat.modules.at_bus.introspection.params.map((p) => p.name);
  assert.ok(names.includes('cdc_cycles') && names.includes('width_cycles'));
  const stats = {
    format: 'vp-perf-stats', perfVersion: '1.13.0', simulatedNs: 1000, initiators: [], memories: [],
    buses: [{ name: 'platform.mau0', topology: 'crossbar', clockMhz: 2000, dataBytes: 64, requestUtilization: 0.1, responseUtilization: 0.2,
      channels: { request: {}, response: {} }, waitNs: {}, masters: {},
      bridges: { 'platform.axi0': { clockMhz: 250, dataBytes: 16, accesses: 100, meanNs: 13.5 } } },
    { name: 'platform.old', masters: {} }],
  };
  const s = perf.summary(perf.parseStats(JSON.stringify(stats)));
  assert.deepStrictEqual(s.buses[0].bridges, [{ from: 'axi0', clockMhz: 250, dataBytes: 16, accesses: 100, meanNs: 13.5 }]);
  assert.deepStrictEqual([s.buses[0].clockMhz, s.buses[0].dataBytes], [2000, 64]);
  assert.deepStrictEqual([s.buses[1].bridges, s.buses[1].clockMhz], [[], 0]);
  // A FIFO between the clocks (perf 1.14.0): its figures come along, and only then.
  stats.buses[0].bridges['platform.axi0'] = { clockMhz: 250, dataBytes: 16, accesses: 100, meanNs: 13.5, fifo: 4, held: 7, fullNs: 100, fullShare: 0.1, maxFill: 4 };
  const f = perf.summary(perf.parseStats(JSON.stringify(stats))).buses[0].bridges[0];
  assert.deepStrictEqual([f.fifo, f.held, f.fullShare, f.maxFill], [4, 7, 0.1, 4]);
  assert.ok(names.includes('cdc_fifo'));
  assert.ok(/a FIFO of/.test(fs.readFileSync(path.join(__dirname, '..', 'media', 'perf.js'), 'utf8')));
});

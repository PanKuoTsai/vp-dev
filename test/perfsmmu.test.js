'use strict';
// at_smmu (perf 1.12.0): an address translation between masters and the bus, and several masters on one at_cache.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test } = require('./harness');
const core = require('../lib/platform/core');
const perf = require('../lib/analysis/perf');

const cat = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8'));
const example = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'smmu.platform.json'), 'utf8'));

test('perf: the address translation example is a perf platform without problems, its master known to the bus', () => {
  const d = example();
  assert.ok(perf.isPerfPlatform(d));
  assert.deepStrictEqual(core.analyze(d, { catalog: cat }).problems, []);
  // QoS for the master behind the translation is accepted: its accesses reach the bus under its own name
  d.modules.bus.params.masters = 'gpu: max_mbps=2000';
  assert.deepStrictEqual(core.analyze(d, { catalog: cat }).problems, []);
  d.modules.bus.params.masters = 'nobody: max_mbps=2000';
  assert.ok(/nobody is not a traffic_gen whose accesses reach bus/.test(core.analyze(d, { catalog: cat }).problems[0].message));
  const sweep = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'smmu-tlb.perfsweep.json'), 'utf8'));
  assert.deepStrictEqual(perf.checkSweep(sweep, d), []);
});

test('perf: several masters may share one cache', () => {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'cache.platform.json'), 'utf8'));
  d.modules.dma.ports.initiator_socket.bind = 'llc.target_socket';
  assert.deepStrictEqual(core.analyze(d, { catalog: cat }).problems, []);
  d.modules.bus.params.masters = 'dma: max_mbps=1000; cpu: outstanding=8';
  assert.deepStrictEqual(core.analyze(d, { catalog: cat }).problems, []);
});

test('perf: translations in the statistics, as metrics, and as a part of an access\'s time', () => {
  const stats = {
    format: 'vp-perf-stats', perfVersion: '1.12.0', simulatedNs: 1000, memories: [], buses: [],
    initiators: [{ name: 'platform.gpu', label: 'gpu', reads: 10, writes: 0, bandwidthMBps: 100, latencyNs: { mean: 150, p99: 300 },
      timeNs: { total: 150, lag: 0, arbitration: 10, limit: 0, transfer: 20, backpressure: 0, target: 40, response: 5, translation: 75, other: 0 } }],
    translations: [{ name: 'platform.mmu', tlbEntries: 128, pageBytes: 4096, walkLevels: 4, accesses: 10, hits: 6, misses: 4, hitRate: 0.6, walks: 4, shortWalks: 1, walkReads: 13,
      walkNs: { mean: 90, p99: 120 }, waitNs: { mean: 75, p99: 130 }, walkReadMBps: 0.1, masters: { gpu: { hits: 6, misses: 4, hitRate: 0.6 } } }],
  };
  const parsed = perf.parseStats(JSON.stringify(stats));
  assert.strictEqual(perf.metric(parsed, 'translations.mmu.hitRate'), 0.6);
  assert.strictEqual(perf.metric(parsed, 'translation.mmu.walkNs.mean'), 90);
  assert.ok(perf.listMetrics(parsed).includes('translations.mmu.walkNs.mean'));
  const s = perf.summary(parsed);
  assert.deepStrictEqual([s.translations[0].label, s.translations[0].tlbEntries, s.translations[0].walkMean, s.translations[0].waitP99, s.translations[0].shortWalks], ['mmu', 128, 90, 130, 1]);
  const a = s.attribution.find((x) => x.label === 'gpu');
  assert.strictEqual(a.top, 'translation');
  assert.strictEqual(a.stages.find((x) => x.key === 'translation').name, 'Address translation');
  assert.strictEqual(a.text, "50% of an access's 150 ns is in the address translation (mmu: 60% of its pages are in the TLB; a page table walk takes 90 ns, and an access spends 75 ns there on average); it gets more only if an access takes less time or more of them are in flight (max_outstanding)");
  // statistics of an older perf.so: no translations, no such part
  const old = perf.summary(perf.parseStats(JSON.stringify(Object.assign({}, stats, { translations: undefined }))));
  assert.deepStrictEqual(old.translations, []);
});

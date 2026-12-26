'use strict';
// at_cache (perf 1.10.0): a cache between masters and what is behind them.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test } = require('./harness');
const { catalog } = require('./helpers');
const core = require('../lib/platform/core');
const perf = require('../lib/analysis/perf');

const dir = path.join(__dirname, '..', 'templates', 'perf');
const example = () => JSON.parse(fs.readFileSync(path.join(dir, 'cache.platform.json'), 'utf8'));

test('cache example: a cache on an at_bus is no problem, and the bus behind it still knows the masters in front', () => {
  const doc = example();
  assert.ok(perf.isPerfPlatform({ schemaVersion: '0.2', name: 'x', modules: { c: { type: 'at_cache', dylib: 'perf' } } }));
  assert.deepStrictEqual(core.analyze(doc, { catalog }).problems.filter((p) => p.severity !== 'info'), []);
  // QoS for the CPU on the bus behind its cache: found through the cache.
  doc.modules.bus.params.masters = 'cpu: max_mbps=4000; display: min_mbps=6000';
  assert.deepStrictEqual(core.analyze(doc, { catalog }).problems.filter((p) => p.severity !== 'info'), []);
  doc.modules.bus.params.masters = 'gpu: max_mbps=4000';
  assert.ok(core.analyze(doc, { catalog }).problems.some((p) => /gpu is not a traffic_gen whose accesses reach bus \(.*cpu.*\)/.test(p.message)));
  const sweep = JSON.parse(fs.readFileSync(path.join(dir, 'cache-size.perfsweep.json'), 'utf8'));
  assert.deepStrictEqual(perf.checkSweep(sweep, example()), []);
  assert.ok(sweep.metrics.includes('caches.llc.bandwidthBehindMBps'));
});

test('platform view: a master in front of a cache is drawn with the initiators of the bus behind the cache', () => {
  const view = require('../lib/webview/view');
  const doc = example();
  const html = view.render(doc, core.analyze(doc, { catalog }), 'n', 'x');
  assert.ok(html.includes('cpu → llc (cache) → bus'), 'the wire of cpu says it goes through the cache');
  assert.ok(html.includes('4 initiators'));
  const off = html.slice(html.indexOf('NOT ON A BUS'));
  assert.ok(!/data-module="cpu"/.test(off.slice(0, off.indexOf('</svg>'))), 'cpu is not listed as on no bus');
});

test('caches in the statistics: the summary and the metrics', () => {
  const lat = { count: 10, mean: 24, min: 2, p50: 2, p90: 90, p99: 230, max: 300 };
  const stats = {
    format: 'vp-perf-stats', version: 1, perfVersion: '1.10.0', complete: true, simTimeNs: 400000, initiators: [], buses: [], memories: [],
    caches: [{ name: 'platform.llc', sizeBytes: 1048576, lineBytes: 64, ways: 8, reads: 26000, writes: 11000, bytes: 2400000, hits: 21900, misses: 15600, hitRate: 0.585,
      fills: 15500, writebacks: 4000, evictions: 7000, errors: 0, bytesReadBehind: 992000, bytesWrittenBehind: 256000, bandwidthMBps: 6000, bandwidthBehindMBps: 1819,
      serviceNs: lat, masters: { cpu: { hits: 21900, misses: 15600, hitRate: 0.585 } } }],
  };
  const sum = perf.summary(stats);
  assert.strictEqual(sum.caches.length, 1);
  assert.deepStrictEqual([sum.caches[0].label, sum.caches[0].hitRate, sum.caches[0].bandwidthBehindMBps, sum.caches[0].mean, sum.caches[0].masters[0].label], ['llc', 0.585, 1819, 24, 'cpu']);
  assert.strictEqual(perf.metric(stats, 'caches.llc.hitRate'), 0.585);
  assert.strictEqual(perf.metric(stats, 'cache.llc.masters.cpu.misses'), 15600);
  assert.ok(perf.defaultMetrics(stats).includes('caches.llc.bandwidthBehindMBps'));
  assert.ok(perf.listMetrics(stats).includes('caches.llc.fills'));
  // Statistics from before 1.10.0 have no caches.
  delete stats.caches;
  assert.deepStrictEqual(perf.summary(stats).caches, []);
});

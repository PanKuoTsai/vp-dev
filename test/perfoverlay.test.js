'use strict';
// The results of a performance run over the platform view's diagram.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test } = require('./harness');
const core = require('../lib/platform/core');
const perf = require('../lib/analysis/perf');
const overlay = require('../lib/analysis/perfoverlay');
const view = require('../lib/webview/view');

const doc = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'smmu.platform.json'), 'utf8'));
const stats = (fail) => perf.parseStats(JSON.stringify({
  format: 'vp-perf-stats', perfVersion: '1.12.0', complete: true, simTimeNs: 400000, verdict: fail ? 'fail' : 'pass', failed: fail ? ['gpu'] : [], passed: [],
  initiators: [
    { name: 'platform.display', label: 'display', reads: 9, writes: 0, bandwidthMBps: 6000, latencyNs: { mean: 70, p50: 60, p99: 410, max: 500 }, check: { result: 'pass', reasons: [], requiredMBps: 6000 } },
    { name: 'platform.gpu', label: 'gpu', reads: 9, writes: 9, bandwidthMBps: fail ? 2818 : 2990, latencyNs: { mean: 320, p50: 300, p99: 830, max: 900 },
      check: { result: fail ? 'fail' : 'pass', reasons: fail ? ['got 2818 of the 2900 MB/s it needs'] : [], requiredMBps: 2900 },
      timeNs: { total: 400, lag: 0, arbitration: 300, limit: 0, transfer: 10, backpressure: 0, target: 60, response: 30, translation: 0, other: 0 } },
    { name: 'platform.gone', label: 'gone', reads: 1, writes: 0, bandwidthMBps: 1, latencyNs: { mean: 1, p50: 1, p99: 1, max: 1 } },
  ],
  buses: [{ name: 'platform.bus', topology: 'shared', requestUtilization: 0.49, responseUtilization: 0.93, channels: {},
    masters: { gpu: { bandwidthMBps: 2818, timeNs: { arbitration: 300 } }, display: { bandwidthMBps: 6000 } } }],
  memories: [{ name: 'platform.ddr', bandwidthMBps: 12420, dataBusUtilization: 0.6, rowHitRate: 0.61, rowHits: 1, rowMisses: 1, rowConflicts: 0, refreshes: 0, serviceNs: { mean: 52, p99: 378 } }],
  translations: [{ name: 'platform.mmu', tlbEntries: 128, accesses: 10, hits: 1, misses: 9, hitRate: 0.1, walks: 9, walkReads: 12, walkNs: { mean: 95, p99: 400 }, waitNs: { mean: 247, p99: 700 }, masters: { gpu: { hits: 1, misses: 9, hitRate: 0.1 } } }],
}));

test('perfoverlay: every statistic lands on its module, with what it got and how busy it was', () => {
  const a = core.analyze(doc());
  const o = overlay.overlay(stats(true), a, { file: 'smmu.perf.json', created: 'today', stale: true });
  assert.deepStrictEqual(Object.keys(o.masters).sort(), ['display', 'gpu']); // "gone" is not in the platform
  assert.strictEqual(o.masters.display.tag, '✓ 6,000 / 6,000 MB/s');
  assert.strictEqual(o.masters.gpu.tag, '✗ 2,818 / 2,900 MB/s');
  assert.strictEqual(o.masters.gpu.check, 'fail');
  assert.ok(/Does not get what it needs: got 2818 of the 2900/.test(o.masters.gpu.title) && /mostly: Waiting for a grant/.test(o.masters.gpu.title));
  assert.deepStrictEqual([o.buses.bus.tag, o.buses.bus.level, o.buses.bus.holds], ['⚠ response 93%', 4, ['gpu']]);
  assert.ok(/request: 49%/.test(o.buses.bus.title) && /Holds up gpu/.test(o.buses.bus.title));
  assert.deepStrictEqual([o.memories.ddr.tag, o.memories.ddr.level], ['12,420 MB/s · 60%', 2]);
  assert.strictEqual(o.translations.mmu.tag, 'TLB 10%');
  assert.strictEqual(o.text, '1 of 2 masters does not get what it needs: gpu');
  assert.deepStrictEqual([0, 0.24, 0.25, 0.5, 0.75, 0.9, 1].map(overlay.level), [0, 0, 1, 2, 3, 4, 4]);
  const ok = overlay.overlay(stats(false), a);
  assert.strictEqual(ok.text, 'all 2 masters get what they need');
  assert.strictEqual(ok.buses.bus.tag, 'response 93%');
  // in the page: the data, the toggle, the note that the platform changed
  const html = view.render(doc(), a, 'n', 'csp', undefined, undefined, { perf: o });
  assert.ok(html.includes('id="vp-perf">{"file":"smmu.perf.json"'));
  assert.ok(html.includes('data-perf="on"') && html.includes('platform changed since') && html.includes('1 of 2 masters does not get what it needs: gpu'));
  const plain = view.render(doc(), a, 'n', 'csp');
  assert.ok(plain.includes('id="vp-perf">null<') && !plain.includes('data-perf="on"'));
});

test('perfoverlay: the last run of a platform is found next to it, and known to be older than the platform', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-ov-'));
  try {
    const p = path.join(dir, 'soc.platform.json');
    fs.writeFileSync(p, '{}');
    assert.strictEqual(overlay.latest(p), null);
    fs.mkdirSync(path.join(dir, 'perf-results'));
    const f = overlay.resultFile(p);
    assert.strictEqual(f, path.join(dir, 'perf-results', 'soc.perf.json'));
    fs.writeFileSync(f, JSON.stringify(stats(false)));
    const now = Date.now() / 1000;
    fs.utimesSync(p, now - 100, now - 100);
    assert.strictEqual(overlay.latest(p).stale, false);
    fs.utimesSync(p, now + 100, now + 100);
    assert.strictEqual(overlay.latest(p).stale, true);
    fs.writeFileSync(f, 'not json');
    assert.strictEqual(overlay.latest(p), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

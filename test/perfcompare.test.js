'use strict';
// Two runs compared, a run as a report, and the search for a parameter's limit.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, testAsync } = require('./harness');
const perf = require('../lib/analysis/perf');
const cmp = require('../lib/analysis/perfcompare');
const limit = require('../lib/analysis/perflimit');
const vprun = require('../bin/vp-run.js');

const run = (o = {}) => perf.parseStats(JSON.stringify({
  format: 'vp-perf-stats', perfVersion: '1.12.0', complete: true, simTimeNs: 100000,
  verdict: o.fail ? 'fail' : 'pass', failed: o.fail ? ['cpu'] : [], passed: o.fail ? ['display'] : ['cpu', 'display'],
  initiators: [
    { name: 'platform.cpu', label: 'cpu', reads: 100, writes: 100, bytes: 12800, bandwidthMBps: o.cpu || 8000, latencyNs: { mean: 60, p50: 50, p99: o.p99 || 400, max: 500 },
      check: { result: o.fail ? 'fail' : 'pass', reasons: o.fail ? ['got 5000 of the 7000 MB/s it needs'] : [], requiredMBps: 7000 },
      timeNs: { total: 100, lag: 0, arbitration: o.arb || 10, limit: 0, transfer: 10, backpressure: 0, target: 60, response: 20, other: 0 } },
    { name: 'platform.display', label: 'display', reads: 100, writes: 0, bytes: 6400, bandwidthMBps: 6000, latencyNs: { mean: 60, p50: 50, p99: 300, max: 400 },
      check: { result: 'pass', reasons: [], requiredMBps: 6000 } },
  ],
  buses: [{ name: 'platform.bus', topology: 'shared', requestUtilization: 0.5, responseUtilization: o.resp || 0.7, channels: {}, masters: {} }],
  memories: [{ name: 'platform.ddr', bandwidthMBps: o.ddr || 14000, dataBusUtilization: 0.55, rowHitRate: 0.6, rowHits: 6, rowMisses: 4, rowConflicts: 0, refreshes: 0, serviceNs: { mean: 40, p99: 300 } }],
}));

test('perfcompare: what changed between two runs, the turned verdicts first', () => {
  const c = cmp.compare(run(), run({ fail: true, cpu: 5000, p99: 900, resp: 0.98, ddr: 11000, arb: 70 }), { nameA: 'before', nameB: 'after' });
  assert.deepStrictEqual(c.verdict, ['pass', 'fail']);
  assert.deepStrictEqual(c.regressions, ['cpu']);
  assert.ok(/^cpu met its needs in before and does not in after: got 5000 of the 7000/.test(c.highlights[0]));
  assert.ok(c.highlights.includes('cpu: 8,000 → 5,000 MB/s (-38%)'));
  assert.ok(c.highlights.some((h) => /bus: its busiest channel 70% \(response\) → 98% \(response\)/.test(h)));
  assert.ok(c.highlights.some((h) => /mostly "In the memory", now "Waiting for a grant"/.test(h)));
  const cpu = c.masters.find((m) => m.label === 'cpu');
  assert.strictEqual(cpu.turn, 'now fails');
  assert.strictEqual(cpu.p99, '+125%');
  assert.strictEqual(c.masters.find((m) => m.label === 'display').mbps, '=');
  const md = cmp.compareMarkdown(c);
  assert.ok(md.includes('| cpu | 7,000 | 8,000 | 5,000 | -38% | 400 | 900 | +125% | PASS | **FAIL** | Waiting for a grant |'));
  assert.ok(md.includes('| ddr | 14,000 | 11,000 | -21% |'));
  const same = cmp.compare(run(), run());
  assert.deepStrictEqual(same.highlights, []);
  assert.ok(cmp.compareMarkdown(same).includes('Nothing changed by more than 2%.'));
  assert.strictEqual(cmp.change(0, 5), 'new');
  assert.strictEqual(cmp.change(100, 100.01), '=');
});

test('perfcompare: a run and a sweep as a report, Markdown and HTML', () => {
  const md = cmp.runMarkdown(run({ fail: true, cpu: 5000 }), { name: 'soc', platform: 'soc.platform.json' });
  assert.ok(md.includes('**FAIL**: not every master gets what it needs.'));
  assert.ok(md.includes('| cpu | **FAIL** | 100 | 100 | 7,000 | 5,000 |'));
  assert.ok(md.includes('## Where an access spends its time'));
  assert.ok(!md.includes('Other ns'));
  assert.ok(md.includes('| bus | shared | request | 50% |'));
  const html = cmp.html(md, 'soc <1>');
  assert.ok(html.startsWith('<!DOCTYPE html>') && html.includes('<title>soc &lt;1&gt;</title>'));
  assert.ok(html.includes('<td>cpu</td><td><strong>FAIL</strong></td><td class="n">100</td>'));
  assert.ok(html.includes('<code>soc.platform.json</code>'));
  assert.ok(!/<script|https?:/.test(html)); // nothing to run, nothing to fetch
  const sweep = cmp.sweepMarkdown({ format: 'vp-perf-sweep', platform: 'soc.platform.json', sweep: [{ param: 'cpu.max_outstanding', values: [4, 8] }],
    runs: [{ index: 0, values: { 'cpu.max_outstanding': 4 }, label: 'cpu.max_outstanding=4', ok: true, verdict: 'pass', failed: [], metrics: { 'initiators.cpu.bandwidthMBps': 5000.4 } },
      { index: 1, values: { 'cpu.max_outstanding': 8 }, label: 'cpu.max_outstanding=8', ok: true, verdict: 'fail', failed: ['display'], metrics: { 'initiators.cpu.bandwidthMBps': 8000 },
        digest: { masters: [{ label: 'display', check: 'fail', mbps: 5000, need: 6000, why: 'waits for a grant', reasons: [] }] } }],
    checkResults: [{ name: 'x (a)', ok: true, message: '' }, { name: 'x (b)', ok: false, message: '5000 (expected >= 6000)' }] });
  assert.ok(sweep.includes('**1 of 2 checks failed.**'));
  assert.ok(sweep.includes('| 1 | 8 | 8000 | **FAIL** 1 | ok |'));
  assert.ok(sweep.includes('- cpu.max_outstanding=8: display gets 5,000 of 6,000 MB/s; waits for a grant'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-cmp-'));
  try {
    fs.writeFileSync(path.join(dir, 'run-1.json'), JSON.stringify(run()));
    fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ runs: [{ index: 1, label: 'cpu.max_outstanding=8' }] }));
    assert.strictEqual(cmp.load(path.join(dir, 'run-1.json')).name, 'cpu.max_outstanding=8');
    const w = cmp.write(path.join(dir, 'sub', 'r'), md, 'soc');
    assert.ok(fs.existsSync(w.md) && fs.existsSync(w.html));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

testAsync('perflimit: the range is narrowed to the last value that holds', async () => {
  assert.deepStrictEqual(limit.parseSpec('cpu.max_outstanding=4..64'), { param: 'cpu.max_outstanding', low: 4, high: 64, step: undefined });
  assert.strictEqual(limit.parseSpec('bus.clock_mhz=100..1000:25').step, 25);
  assert.throws(() => limit.parseSpec('x=1..2'), /MODULE\.PARAM/);
  assert.throws(() => limit.parseSpec('a.b=9..2'), /HIGH above LOW/);
  assert.deepStrictEqual(limit.parseCheck('initiators.cpu.bandwidthMBps>=8000'), { metric: 'initiators.cpu.bandwidthMBps', min: 8000 });
  assert.deepStrictEqual(limit.parseCheck('memories.ddr.dataBusUtilization <= 0.8'), { metric: 'memories.ddr.dataBusUtilization', max: 0.8 });
  assert.strictEqual(limit.stepOf({ low: 1, high: 64 }, 16), 1);
  assert.strictEqual(limit.stepOf({ low: 0, high: 1 }, 0.5), 1 / 256);
  // holds up to 37
  const tried = [];
  const up = await limit.find({ spec: limit.parseSpec('cpu.max_outstanding=1..64'), jobs: 3,
    run: async (v) => { tried.push(v); return { ok: true, seconds: 0.1, stats: run({ fail: v > 37 }) }; } });
  assert.strictEqual(up.outcome, 'limit');
  assert.strictEqual(up.direction, 'up');
  assert.deepStrictEqual([up.passAt, up.failAt], [37, 38]);
  assert.ok(tried.length <= 12 && new Set(tried).size === tried.length, `${tried.length} runs`);
  assert.ok(/can go up to 37: at 38 cpu does not get what it needs/.test(up.text));
  // holds from 300 on, in steps of 25, one run at a time; with a check as well
  const down = await limit.find({ spec: limit.parseSpec('bus.clock_mhz=100..1000:25'), jobs: 1, checks: [{ metric: 'initiators.cpu.bandwidthMBps', min: 7000 }],
    run: async (v) => ({ ok: true, seconds: 0, stats: run({ cpu: v >= 300 ? 8000 : 6000 }) }) });
  assert.deepStrictEqual([down.outcome, down.direction, down.passAt, down.failAt], ['limit', 'down', 300, 275]);
  assert.ok(/initiators.cpu.bandwidthMBps is 6000, below 7000/.test(down.text));
  const all = await limit.find({ spec: limit.parseSpec('a.b=1..8'), run: async () => ({ ok: true, stats: run() }) });
  assert.deepStrictEqual([all.outcome, all.runs.length, all.passAt], ['all', 2, 8]);
  const none = await limit.find({ spec: limit.parseSpec('a.b=1..8'), run: async () => ({ ok: false, error: 'no statistics' }) });
  assert.strictEqual(none.outcome, 'none');
  assert.ok(/the run failed: no statistics/.test(none.text));
  const few = await limit.find({ spec: limit.parseSpec('a.b=1..100000'), jobs: 1, maxRuns: 5, run: async (v) => ({ ok: true, stats: run({ fail: v > 777 }) }) });
  assert.strictEqual(few.outcome, 'stopped');
  assert.ok(few.passAt <= 777 && few.failAt > 777);
  const md = limit.markdown(up, { name: 'soc.platform.json', checks: [{ metric: 'm', max: 5 }] });
  assert.ok(md.includes('| 37 | yes |') && md.includes('| 38 | **no** | cpu does not get what it needs |') && md.includes('m <= 5'));
  assert.deepStrictEqual(limit.overridesFor('cpu.max_outstanding', 8, { 'bus.topology': 'crossbar' }),
    [{ instance: 'bus', param: 'topology', value: 'crossbar' }, { instance: 'cpu', param: 'max_outstanding', value: 8 }]);
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'smmu.platform.json'), 'utf8'));
  const c = limit.candidates(doc, (d) => d.modules).map((x) => x.param);
  assert.ok(c.includes('mmu.tlb_entries') && c.includes('gpu.max_outstanding') && !c.includes('gpu.duration_ns') && !c.some((x) => x.startsWith('stats.')));
});

test('vp-run: the options of --perf-find, --perf-compare, --perf-report and --bus-trace', () => {
  const f = vprun.parseArgs(['--perf-find', 'cpu.max_outstanding=4..64', '--check', 'initiators.cpu.bandwidthMBps>=8000', 'p.platform.json']);
  assert.deepStrictEqual(f.perfFind, { param: 'cpu.max_outstanding', low: 4, high: 64, step: undefined });
  assert.deepStrictEqual(f.checks, [{ metric: 'initiators.cpu.bandwidthMBps', min: 8000 }]);
  assert.throws(() => vprun.parseArgs(['--check', 'a.b>=1', 'p.platform.json']), /goes with --perf-find/);
  assert.throws(() => vprun.parseArgs(['--perf-find', 'nonsense', 'p.platform.json']), /MODULE\.PARAM=LOW\.\.HIGH/);
  assert.deepStrictEqual(vprun.parseArgs(['--perf-compare', 'a.json', 'b.json']).perfCompare, ['a.json', 'b.json']);
  assert.throws(() => vprun.parseArgs(['--perf-compare', 'a.json', 'b.json', 'p.platform.json']), /takes no platform/);
  assert.strictEqual(vprun.parseArgs(['--perf-report', 'r.json', '--out', 'x']).perfReport, 'r.json');
  const b = vprun.parseArgs(['--bus-trace', 't.csv', '--columns', 'time=t,dir=3', '--move', '0x0,0x1000', '--time-unit', 'ps']);
  assert.deepStrictEqual(b.columns, { time: 't', dir: '3' });
  assert.throws(() => vprun.parseArgs(['--bus-trace', 't.csv', '--columns', 'when=t']), /is not one of/);
  assert.throws(() => vprun.parseArgs(['--bus-trace', 't.csv', '--move', 'zz']), /--move/);
});

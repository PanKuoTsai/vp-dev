'use strict';
// Masters that work in jobs (perf 1.9.0): the platform checks, the statistics, and who holds a chain up.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test } = require('./harness');
const { catalog } = require('./helpers');
const core = require('../lib/platform/core');
const perf = require('../lib/analysis/perf');

const dir = path.join(__dirname, '..', 'templates', 'perf');
const pipeline = () => JSON.parse(fs.readFileSync(path.join(dir, 'pipeline.platform.json'), 'utf8'));

test('pipeline example: the chain is wired without a problem, and its sweep names metrics of the jobs', () => {
  const doc = pipeline();
  const a = core.analyze(doc, { catalog });
  assert.deepStrictEqual(a.problems.filter((p) => p.severity !== 'info'), []);
  assert.strictEqual(doc.modules.pq.params.after, 'vdec');
  assert.strictEqual(doc.modules.display.params.after, 'pq');
  const sweep = JSON.parse(fs.readFileSync(path.join(dir, 'pipeline-cpu.perfsweep.json'), 'utf8'));
  assert.deepStrictEqual(perf.checkSweep(sweep, doc), []);
  assert.ok(sweep.metrics.includes('initiators.display.jobs.chainNs.max'));
});

test('after: a name that is no traffic_gen, a master without jobs, a period as well, a chain that comes back', () => {
  const errors = (change) => {
    const doc = pipeline();
    change(doc.modules);
    return core.analyze(doc, { catalog }).problems.filter((p) => p.severity === 'error').map((p) => p.message);
  };
  assert.ok(errors((m) => { m.pq.params.after = 'vdek'; }).some((e) => /pq\.after: no other traffic_gen is called "vdek"/.test(e)));
  assert.ok(errors((m) => { m.pq.params.after = 'cpu'; }).some((e) => /pq\.after: cpu has no job_bytes/.test(e)));
  assert.ok(errors((m) => { delete m.pq.params.job_bytes; }).some((e) => /pq\.after needs job_bytes/.test(e)));
  assert.ok(errors((m) => { m.pq.params.job_period_ns = 1000; }).some((e) => /job_period_ns and after cannot both/.test(e)));
  const loop = errors((m) => { delete m.vdec.params.job_period_ns; m.vdec.params.after = 'display'; });
  assert.ok(loop.some((e) => /the chain leads back to/.test(e)), loop.join('\n'));
  // A label is a name too, and several masters are separated by ";".
  assert.deepStrictEqual(errors((m) => { m.vdec.params.label = 'decoder'; m.pq.params.after = 'decoder'; m.display.params.after = 'pq; vdec'; }), []);
});

const lat = (mean, max) => ({ count: 20, mean, min: mean, p50: mean, p90: max, p99: max, max });
const gen = (label, jobs, check) => ({
  name: 'platform.' + label, label, issued: 1, reads: 1, writes: 0, errors: 0, bytes: 64, bandwidthMBps: 100, latencyNs: lat(100, 200), lagNs: lat(0, 0), totalNs: lat(100, 200),
  check: Object.assign({ result: 'none', reasons: [], requiredMBps: 0, maxLatencyNs: 0, late: 0 }, check), jobs, enabled: true, done: true,
});
const job = (o) => Object.assign({ bytes: 131072, periodNs: 0, after: [], released: 20, done: 20, late: 0, chainLate: 0, deadlineNs: 0, chainDeadlineNs: 0, maxBacklog: 0, waitNs: lat(0, 0), timeNs: lat(10000, 12000), chainNs: lat(10000, 12000) }, o);
const stats = () => ({
  format: 'vp-perf-stats', version: 1, perfVersion: '1.9.0', complete: true, simTimeNs: 2000000, buses: [], memories: [],
  initiators: [
    gen('vdec', job({ periodNs: 100000, timeNs: lat(25000, 47800) })),
    gen('pq', job({ after: ['vdec'], maxBacklog: 6, timeNs: lat(420000, 689000), chainNs: lat(440000, 700000) })),
    gen('display', job({ after: ['pq'], chainLate: 20, chainDeadlineNs: 200000, timeNs: lat(33000, 47000), chainNs: lat(470000, 724000) }),
      { result: 'fail', reasons: ['20 of its 20 jobs were done more than 200000 ns after their chain started (the longest 723914 ns)'] }),
    gen('cpu', undefined),
  ],
});

test('jobs: the late master is told which stage of its chain holds it up', () => {
  const s = stats();
  const blame = perf.jobBlame(s);
  assert.deepStrictEqual([...blame.keys()], ['display']);
  const text = blame.get('display');
  assert.ok(/vdec up to 47\.8 µs, pq up to 689 µs \(6 waiting\), display up to 47\.0 µs/.test(text), text);
  assert.ok(/held up by pq, which does not keep up: 6 jobs/.test(text), text);
  const lines = perf.verdictLines(s);
  assert.ok(lines[0].startsWith('FAIL display: 20 of its 20 jobs'), lines[0]);
  assert.ok(/^ +display is late\. Its chain/.test(lines[1]), lines[1]);
  // A master that is its own problem: its period is shorter than its jobs.
  const own = stats();
  own.initiators = [gen('vdec', job({ periodNs: 10000, late: 2, deadlineNs: 35000, maxBacklog: 2, timeNs: lat(35000, 50000) }), { result: 'fail', reasons: ['2 of its 4 jobs took longer than 35000 ns'] })];
  assert.ok(/A job takes up to 50\.0 µs, and 2 stood waiting.*does not keep up with its period/.test(perf.jobBlame(own).get('vdec')));
});

test('jobs: in the summary, the digest of a run and the metrics', () => {
  const s = stats();
  const sum = perf.summary(s);
  assert.strictEqual(sum.initiators.find((g) => g.label === 'pq').jobs.maxBacklog, 6);
  assert.strictEqual(sum.initiators.find((g) => g.label === 'cpu').jobs, null);
  assert.deepStrictEqual(sum.jobBlame.map((b) => b.label), ['display']);
  assert.ok(/held up by pq/.test(perf.runDigest(s).masters.find((m) => m.label === 'display').why));
  assert.strictEqual(perf.metric(s, 'initiators.display.jobs.chainNs.max'), 724000);
  assert.strictEqual(perf.metric(s, 'initiators.pq.jobs.maxBacklog'), 6);
  const m = perf.defaultMetrics(s);
  assert.ok(m.includes('initiators.display.jobs.chainNs.max') && m.includes('initiators.vdec.jobs.timeNs.max') && !m.includes('initiators.vdec.jobs.chainNs.max'));
});

test('buffers between stages (perf 1.15.0): job_repeat lets a period and after go together; the checks; the sweep example', () => {
  const problems = (change) => {
    const doc = pipeline();
    change(doc.modules.display.params);
    return core.analyze(doc, { catalog }).problems.filter((p) => p.severity === 'error').map((p) => p.message);
  };
  assert.deepStrictEqual(problems((p) => Object.assign(p, { job_repeat: true, job_period_ns: 100000, job_slots: 2 })), []);
  assert.ok(/job_repeat needs job_period_ns/.test(problems((p) => { p.job_repeat = true; })[0]));
  assert.ok(/job_slots 1/.test(problems((p) => Object.assign(p, { job_repeat: true, job_period_ns: 100000, job_slots: 1 })).join(' ')));
  assert.ok(/leave one out, or set job_repeat/.test(problems((p) => { p.job_period_ns = 100000; })[0]));
  assert.ok(/job_slots needs after/.test(problems((p) => { delete p.after; p.job_slots = 2; }).join(' ')));
  const sweep = JSON.parse(fs.readFileSync(path.join(dir, 'pipeline-buffers.perfsweep.json'), 'utf8'));
  assert.deepStrictEqual(perf.checkSweep(sweep, pipeline()), []);
  assert.deepStrictEqual(sweep.scenarios.map((s) => s.set['display.job_slots']), [undefined, 2, 3]);
  // What the panel gets: the jobs of a master on a beat, and its buffer's level over time.
  const s = perf.summary({ format: 'vp-perf-stats', version: 1, simulatedNs: 1000, initiators: [{ name: 'platform.d', label: 'd', reads: 1, writes: 0, bytes: 64, bandwidthMBps: 1,
    latencyNs: { mean: 1, p50: 1, p99: 1, max: 1 }, check: { result: 'fail', reasons: ['x'], buffer: { kind: 'sink', bytes: 100, level: [null, 0.5, 0] } },
    jobs: { bytes: 64, periodNs: 100, after: ['p'], released: 3, done: 3, late: 0, chainLate: 0, deadlineNs: 0, chainDeadlineNs: 0, maxBacklog: 0, waitNs: { mean: 0 }, timeNs: { mean: 1, max: 1 }, chainNs: { max: 1 },
      slots: 2, repeat: true, shown: 2, repeated: 1, skipped: 0, blocked: 0, blockedNs: 0 } }], buses: [], memories: [] });
  assert.strictEqual(s.initiators[0].jobs.repeated, 1);
  assert.deepStrictEqual(s.initiators[0].buffer.level, [null, 0.5, 0]);
});

'use strict';
// Calibrate one parameter of a performance platform to a measured figure:
// find the value at which a metric of the model equals what was measured,
// so that the model agrees with reality at one known point before it is used
// to look elsewhere. No VS Code dependency.

const path = require('path');
const perf = require('./perf');
const limit = require('./perflimit');

/** "memories.ddr.bandwidthMBps=11200" as { metric, value }. */
function parseTarget(text) {
  const m = /^([^=\s]+)\s*=\s*(-?[\d.]+(?:e[+-]?\d+)?)$/i.exec(String(text).trim());
  if (!m) throw new Error('give what was measured as METRIC=NUMBER, for example memories.ddr.bandwidthMBps=11200');
  return { metric: m[1], value: Number(m[2]) };
}

const show = (v) => (Number.isInteger(v) ? String(v) : perf.fmt(v));
const off = (x, target) => (target !== 0 ? (x - target) / Math.abs(target) * 100 : x === 0 ? 0 : Infinity);

/**
 * Search the range for the value at which the metric is the target.
 * opts: spec ({ param, low, high, step }), target ({ metric, value }), tolerance (percent of the target, default 1),
 *   jobs (runs at a time, default 3), maxRuns (default 40), current, run(value, index) -> perf.runExperiment's
 *   result, onRun(row), signal.
 * Returns { param, metric, target, tolerance, low, high, step, outcome, value, got, error (percent), runs, text }:
 *   outcome 'found'   the metric is within the tolerance at value
 *           'closest' the step of the parameter is too coarse to get within the tolerance: value is the nearest
 *           'outside' the target is not between the metric at the two ends: value is the nearer end
 *           'failed'  a run at an end failed, or the metric is not in the statistics
 *           'stopped' cancelled or out of runs
 *   runs: [{ index, value, metric, error (percent), ok, why, seconds, file }].
 * It takes the metric to rise or fall steadily over the range.
 */
async function calibrate(opts) {
  const { spec, target, run, onRun, signal } = opts;
  const tolerance = opts.tolerance === undefined ? 1 : opts.tolerance;
  const step = limit.stepOf(spec, opts.current);
  const steps = Math.round((spec.high - spec.low) / step);
  if (steps < 1) throw new Error('the range is smaller than one step');
  const valueAt = (k) => (k >= steps ? spec.high : Number((spec.low + k * step).toPrecision(12)));
  const jobs = Math.max(1, opts.jobs || 3);
  const maxRuns = opts.maxRuns || 40;
  const runs = [];
  const seen = new Map();
  const tryAll = async (ks) => {
    const todo = ks.filter((k) => !seen.has(k));
    await Promise.all(todo.map(async (k, i) => {
      const r = await run(valueAt(k), runs.length + i);
      const x = r.stats ? perf.metric(r.stats, target.metric) : undefined;
      const usable = typeof x === 'number' && isFinite(x);
      seen.set(k, { value: valueAt(k), metric: usable ? x : undefined, error: usable ? off(x, target.value) : undefined, ok: usable,
        why: usable ? (r.ok ? '' : r.error) : r.stats ? `${target.metric} is not in the statistics` : `the run failed: ${r.error}`, seconds: r.seconds || 0, file: r.file ? path.basename(r.file) : undefined });
    }));
    for (const k of todo) { const row = seen.get(k); row.index = runs.length; runs.push(row); if (onRun) onRun(row); }
  };
  const result = (outcome, k) => {
    const row = k === null ? null : seen.get(k);
    const out = { param: spec.param, metric: target.metric, target: target.value, tolerance, low: spec.low, high: spec.high, step, outcome,
      value: row ? row.value : null, got: row ? row.metric : null, error: row ? row.error : null, runs };
    out.text = describe(out);
    return out;
  };
  const nearest = () => { let best = null; for (const [k, r] of seen) if (r.ok && (best === null || Math.abs(r.error) < Math.abs(seen.get(best).error))) best = k; return best; };
  await tryAll([0, steps]);
  const lo = seen.get(0);
  const hi = seen.get(steps);
  if (signal && signal.aborted) return result('stopped', nearest());
  if (!lo.ok || !hi.ok) return result('failed', nearest());
  if ((lo.metric - target.value) * (hi.metric - target.value) > 0) return result('outside', nearest());
  // a: the end where the metric is below the target; b: where it is above (or on it).
  let a = lo.metric <= target.value ? 0 : steps;
  let b = a === 0 ? steps : 0;
  for (;;) {
    const best = nearest();
    if (Math.abs(seen.get(best).error) <= tolerance) return result('found', best);
    if (Math.abs(a - b) <= 1) return result('closest', best);
    if ((signal && signal.aborted) || runs.length >= maxRuns) return result('stopped', best);
    const from = Math.min(a, b);
    const to = Math.max(a, b);
    const n = Math.min(jobs, to - from - 1, maxRuns - runs.length);
    // One point where a straight line between the two would cross the target, the others spread evenly.
    const ma = seen.get(a).metric;
    const mb = seen.get(b).metric;
    const guess = Math.round(a + (b - a) * (mb !== ma ? (target.value - ma) / (mb - ma) : 0.5));
    const ks = new Set([Math.min(to - 1, Math.max(from + 1, guess))]);
    for (let i = 1; ks.size < n && i <= n; i++) ks.add(from + Math.round(i * (to - from) / (n + 1)));
    const list = [...ks].filter((k) => k > from && k < to);
    await tryAll(list);
    for (const k of list) {
      const r = seen.get(k);
      if (!r.ok) continue;
      // Keep the pair that still brackets the target and is closest together.
      if (r.metric <= target.value) { if (Math.abs(k - b) < Math.abs(a - b)) a = k; } else if (Math.abs(k - a) < Math.abs(b - a)) b = k;
    }
    if (list.every((k) => !seen.get(k).ok)) return result('failed', nearest());
  }
}

/** The result in a sentence. */
function describe(r) {
  const at = r.value === null ? '' : `${r.param} = ${show(r.value)} gives ${perf.fmt(r.got)} (${r.error > 0 ? '+' : ''}${r.error.toFixed(Math.abs(r.error) >= 10 ? 0 : 1)}% of the ${show(r.target)} measured)`;
  if (r.outcome === 'found') return `${at}.`;
  if (r.outcome === 'closest') return `${at}: the nearest the parameter's step of ${show(r.step)} allows.`;
  if (r.outcome === 'outside') {
    const ends = r.runs.filter((x) => x.value === r.low || x.value === r.high).map((x) => `${perf.fmt(x.metric)} at ${show(x.value)}`).join(', ');
    return `${r.metric} does not reach ${show(r.target)} between ${show(r.low)} and ${show(r.high)} (${ends}): widen the range, or another parameter decides it. Nearest: ${at}.`;
  }
  if (r.outcome === 'failed') { const bad = r.runs.find((x) => !x.ok); return `Could not calibrate: ${bad ? `at ${show(bad.value)} ${bad.why}` : 'a run failed'}.`; }
  return r.value === null ? 'Stopped before both ends of the range were run.' : `Stopped. Nearest so far: ${at}.`;
}

/** The search as Markdown. */
function markdown(r, opts = {}) {
  const out = [`# Calibration of ${r.param}${opts.name ? `: ${opts.name}` : ''}`, ''];
  out.push(`**${r.text}**`, '');
  out.push(`Looked for ${r.metric} = ${show(r.target)} (within ${show(r.tolerance)}%) with ${r.param} from ${show(r.low)} to ${show(r.high)} in steps of ${show(r.step)}, ${r.runs.length} runs.`);
  out.push('', `| Run | ${r.param} | ${r.metric} | Off the target | Seconds |`, '|---:|---:|---:|---:|---:|');
  for (const x of r.runs.slice().sort((p, q) => p.value - q.value)) {
    out.push(`| ${x.index} | ${show(x.value)} | ${x.ok ? perf.fmt(x.metric) : String(x.why).replace(/\|/g, '/')} | ${x.ok ? `${x.error > 0 ? '+' : ''}${x.error.toFixed(1)}%` : ''} | ${x.seconds.toFixed(1)} |`);
  }
  if (r.outcome === 'found' || r.outcome === 'closest') out.push('', `To keep it, set \`${limit.overridesFor(r.param, r.value).map((o) => `"${o.param}": ${JSON.stringify(o.value)}`).join(', ')}\` in the platform (module \`${r.param.slice(0, r.param.lastIndexOf('.'))}\`).`);
  out.push('', 'A model that agrees with one measured figure is calibrated at that point only: check it against a second measurement (another load, another use case) before trusting what it says elsewhere. The search takes the metric to rise or fall steadily over the range.');
  return out.join('\n') + '\n';
}

module.exports = { parseTarget, calibrate, describe, markdown };

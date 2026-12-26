'use strict';
// Uncertainty of a performance platform: while its parameters are still
// assumptions, give each a range, draw many combinations at random, run them
// all, and say how often every master still gets what it needs, how the
// figures spread, and which parameters decide the runs that fail.
// Sensitivity moves one parameter at a time; this moves them all together.
// No VS Code dependency.

const path = require('path');
const perf = require('./perf');

/** "bus.clock_mhz=800..1200" as { param, low, high }. */
function parseRange(text) {
  const m = /^([^=\s]+)=(-?[\d.]+(?:e[+-]?\d+)?)\.\.(-?[\d.]+(?:e[+-]?\d+)?)$/i.exec(String(text).trim());
  if (!m || !m[1].includes('.')) throw new Error(`${text}: a range is MODULE.PARAM=LOW..HIGH`);
  const r = { param: m[1], low: Number(m[2]), high: Number(m[3]) };
  if (!(r.high > r.low)) throw new Error(`${text}: HIGH must be above LOW`);
  return r;
}

/**
 * The range of each parameter: its own (ranges: [{ param, low, high }]), else percent of its value either way.
 * params: [{ param, value }] (perflimit.candidates). A whole number stays whole; a share (0..1) stays one;
 * a value of 0 with no range of its own is left out.
 * Returns { ranges: [{ param, value, low, high, whole }], skipped: [param] }; throws for a range of a parameter not chosen.
 */
function rangesFor(params, percent = 20, ranges = []) {
  if (!(percent > 0 && percent < 100)) throw new Error('the share of each value is a percentage between 0 and 100');
  const own = new Map(ranges.map((r) => [r.param, r]));
  for (const r of ranges) if (!params.some((p) => p.param === r.param)) throw new Error(`${r.param} has a range but is not one of the parameters`);
  const out = [];
  const skipped = [];
  for (const p of params) {
    const v = Number(p.value);
    const whole = Number.isInteger(v);
    const o = own.get(p.param);
    if (o) { out.push({ param: p.param, value: v, low: o.low, high: o.high, whole: whole && Number.isInteger(o.low) && Number.isInteger(o.high) }); continue; }
    if (!isFinite(v) || v === 0) { skipped.push(p.param); continue; }
    let low = v - Math.abs(v) * percent / 100;
    let high = v + Math.abs(v) * percent / 100;
    if (whole) { low = Math.min(v - 1, Math.round(low)); high = Math.max(v + 1, Math.round(high)); if (v > 0) low = Math.max(1, low); }
    if (!whole && v > 0 && v <= 1) high = Math.min(1, high);
    if (!(high > low)) { skipped.push(p.param); continue; }
    out.push({ param: p.param, value: v, low, high, whole });
  }
  return { ranges: out, skipped };
}

/** A repeatable source of numbers in [0, 1) (mulberry32). */
function rng(seed) {
  let a = (Number(seed) || 1) >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * n combinations: a Latin hypercube, so that every parameter's range is covered evenly (each of n slices of it
 * is used once) however few runs there are. The same seed gives the same combinations.
 * Returns { runs: [{ index, values: { param: value }, at: { param: 0..1 (where in its range) } }] }; run 0 is the
 * platform as it is (values {}), runs 1..n the samples.
 */
function plan(ranges, n = 100, seed = 1) {
  if (!(Number.isInteger(n) && n >= 2)) throw new Error('the number of runs is a whole number of 2 or more');
  if (!ranges.length) throw new Error('no parameter has a range to draw from');
  const next = rng(seed);
  const cols = ranges.map((r) => {
    const order = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    return order.map((slice) => {
      const u = (slice + next()) / n;
      let v = r.low + u * (r.high - r.low);
      if (r.whole) v = Math.min(r.high, Math.max(r.low, Math.round(r.low - 0.5 + u * (r.high - r.low + 1))));
      else v = Number(v.toPrecision(6));
      return { v, at: r.high > r.low ? (v - r.low) / (r.high - r.low) : 0.5 };
    });
  });
  const runs = [{ index: 0, values: {}, at: {} }];
  for (let i = 0; i < n; i++) {
    const values = {};
    const at = {};
    ranges.forEach((r, k) => { values[r.param] = cols[k][i].v; at[r.param] = cols[k][i].at; });
    runs.push({ index: i + 1, values, at });
  }
  return { runs, ranges, seed, n };
}

/** The overrides and the statistics file of a planned run. */
function runFiles(run, outDir) {
  const sweep = Object.entries(run.values).map(([param, v]) => ({ param, values: [v] }));
  return { overrides: sweep.length ? perf.expandSweep({ sweep })[0].overrides : [], outFile: path.join(outDir, run.index ? `run-${run.index}.json` : 'run-0-base.json') };
}

const quantile = (sorted, q) => {
  if (!sorted.length) return undefined;
  const p = (sorted.length - 1) * q;
  const lo = Math.floor(p);
  const hi = Math.ceil(p);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (p - lo);
};
/** Pearson correlation of the ranks of two lists (Spearman): -1..1; 0 when one of them does not vary. */
function rankCorrelation(xs, ys) {
  const rank = (a) => {
    const idx = a.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]);
    const r = new Array(a.length);
    for (let i = 0; i < idx.length;) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
      for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2;
      i = j + 1;
    }
    return r;
  };
  const a = rank(xs);
  const b = rank(ys);
  const n = a.length;
  if (n < 3) return 0;
  const ma = a.reduce((s, v) => s + v, 0) / n;
  const mb = b.reduce((s, v) => s + v, 0) / n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
}

/**
 * What the runs say. results: Map(run index -> perf.runExperiment's result); metrics: paths (default: every master's
 * bandwidth and latency p99).
 * Returns { runs (samples that gave statistics), failedRuns: [{ index, error }], base: { verdict, failed },
 *   passRate (share of the samples in which every master gets what it needs), passes,
 *   masters: [{ label, passes, of, rate }] (those that ask for something), worst first,
 *   metrics: [{ metric, base, min, p5, median, p95, max, drivers: [{ param, correlation }] }] (drivers: the three
 *     parameters the figure follows most, by rank correlation, those clearly above what chance gives),
 *   blame: [{ param, failing, passing (mean place in its range, 0..1, in the runs that fail and that pass),
 *     side ('low' | 'high'), strength (their difference) }] strongest first, when some runs fail and some pass,
 *   rows: [{ index, values, verdict, failed, metrics: { path: value } }] }.
 */
function analyze(planned, results, metrics) {
  const base = results.get(0);
  const baseStats = base && base.stats ? base.stats : null;
  const samples = planned.runs.slice(1);
  const got = samples.filter((r) => results.get(r.index) && results.get(r.index).stats);
  if (!got.length) throw new Error(`no run gave statistics${base && base.error ? `: ${base.error}` : ''}`);
  const first = baseStats || results.get(got[0].index).stats;
  let names = metrics && metrics.length ? metrics : null;
  if (!names) {
    names = [];
    for (const g of first.initiators || []) {
      if (g.enabled === false) continue;
      const n = g.label || String(g.name).split('.').pop();
      names.push(`initiators.${n}.bandwidthMBps`, `initiators.${n}.latencyNs.p99`);
    }
  }
  const at = (stats, m) => { const x = stats ? perf.metric(stats, m) : undefined; return typeof x === 'number' && isFinite(x) ? x : undefined; };
  const rows = got.map((r) => {
    const stats = results.get(r.index).stats;
    const v = perf.verdict(stats);
    return { index: r.index, values: r.values, at: r.at, verdict: v.result, failed: v.failed, passed: v.masters.filter((m) => m.result === 'pass').map((m) => m.label), metrics: Object.fromEntries(names.map((m) => [m, at(stats, m)])) };
  });
  const failedRuns = samples.filter((r) => !got.includes(r)).map((r) => ({ index: r.index, error: (results.get(r.index) && results.get(r.index).error) || 'not run' }));
  const passes = rows.filter((r) => r.verdict !== 'fail').length;
  // Every master that asked for something in some run.
  const labels = new Set();
  for (const r of rows) { for (const l of r.failed) labels.add(l); for (const l of r.passed) labels.add(l); }
  const masters = [...labels].map((label) => {
    const of = rows.filter((r) => r.failed.includes(label) || r.passed.includes(label)).length;
    const ok = rows.filter((r) => r.passed.includes(label)).length;
    return { label, passes: ok, of, rate: of ? ok / of : 1 };
  }).sort((a, b) => a.rate - b.rate || a.label.localeCompare(b.label));
  const perMetric = names.map((metric) => {
    const have = rows.filter((r) => r.metrics[metric] !== undefined);
    const vals = have.map((r) => r.metrics[metric]).sort((a, b) => a - b);
    const drivers = planned.ranges.map((p) => ({ param: p.param, correlation: rankCorrelation(have.map((r) => r.at[p.param]), have.map((r) => r.metrics[metric])) }))
      // With few runs two unrelated lists correlate by chance: about 1 / sqrt(n) either way.
      .filter((d) => Math.abs(d.correlation) >= Math.max(0.3, 2 / Math.sqrt(have.length))).sort((a, b) => Math.abs(b.correlation) - Math.abs(a.correlation)).slice(0, 3);
    return { metric, base: at(baseStats, metric), min: vals[0], p5: quantile(vals, 0.05), median: quantile(vals, 0.5), p95: quantile(vals, 0.95), max: vals[vals.length - 1], drivers };
  });
  const bad = rows.filter((r) => r.verdict === 'fail');
  const good = rows.filter((r) => r.verdict !== 'fail');
  const mean = (list, p) => list.reduce((s, r) => s + r.at[p], 0) / list.length;
  const blame = bad.length && good.length ? planned.ranges.map((p) => {
    const failing = mean(bad, p.param);
    const passing = mean(good, p.param);
    return { param: p.param, failing, passing, side: failing < passing ? 'low' : 'high', strength: Math.abs(failing - passing) };
  }).filter((b) => b.strength >= 0.15).sort((a, b) => b.strength - a.strength) : [];
  const bv = baseStats ? perf.verdict(baseStats) : { result: 'none', failed: [] };
  return { runs: rows.length, failedRuns, base: { verdict: baseStats ? bv.result : 'unknown', failed: bv.failed }, passRate: passes / rows.length, passes, masters, metrics: perMetric, blame, rows, ranges: planned.ranges, seed: planned.seed };
}

const show = (v) => (v === undefined || v === null ? '' : Number.isInteger(v) ? String(v) : perf.fmt(v));
const pct = (x) => `${(x * 100).toFixed(x > 0.995 && x < 1 ? 1 : 0)}%`;

/** The result in a line. */
function describe(a) {
  if (a.passes === a.runs) return `Every master gets what it needs in all ${a.runs} combinations.`;
  const worst = a.masters.filter((m) => m.rate < 1).slice(0, 3).map((m) => `${m.label} in ${pct(m.rate)}`).join(', ');
  return `Every master gets what it needs in ${a.passes} of ${a.runs} combinations (${pct(a.passRate)})${worst ? `: ${worst}` : ''}.`;
}

/** The analysis as Markdown. opts: name. */
function markdown(a, opts = {}) {
  const out = [`# Uncertainty${opts.name ? `: ${opts.name}` : ''}`, ''];
  out.push(`**${describe(a)}**`, '');
  out.push(`${a.runs} combinations of ${a.ranges.length} parameters, each drawn from its range (seed ${a.seed}; the same seed draws the same combinations). As the platform is, ${a.base.verdict === 'fail' ? `${a.base.failed.join(', ')} ${a.base.failed.length === 1 ? 'does' : 'do'} not get what ${a.base.failed.length === 1 ? 'it needs' : 'they need'}` : a.base.verdict === 'pass' ? 'every master gets what it needs' : a.base.verdict === 'none' ? 'no master asks for anything' : 'the run failed'}.`, '');
  if (a.masters.length) {
    out.push('## How often each master gets what it needs', '', '| Master | Combinations | Share |', '|---|---:|---:|');
    for (const m of a.masters) out.push(`| ${m.label} | ${m.passes} of ${m.of} | ${m.rate < 1 ? `**${pct(m.rate)}**` : pct(m.rate)} |`);
    out.push('');
  }
  if (a.blame.length) {
    out.push('## What the failing combinations have in common', '', 'Where in its range each parameter is on average (0 the low end, 1 the high end), in the combinations that fail and in those that pass. A large difference means the parameter decides it.', '', '| Parameter | Failing | Passing | Fails when it is |', '|---|---:|---:|---|');
    for (const b of a.blame.slice(0, 10)) out.push(`| \`${b.param}\` | ${b.failing.toFixed(2)} | ${b.passing.toFixed(2)} | ${b.side} |`);
    out.push('');
  } else if (a.passes < a.runs && a.passes > 0) out.push('No single parameter separates the failing combinations from the passing ones: it takes several together.', '');
  out.push('## How the figures spread', '', '| Figure | As it is | Lowest | 5% | Median | 95% | Highest | Follows |', '|---|---:|---:|---:|---:|---:|---:|---|');
  for (const m of a.metrics) {
    out.push(`| ${m.metric} | ${show(m.base)} | ${show(m.min)} | ${show(m.p5)} | ${show(m.median)} | ${show(m.p95)} | ${show(m.max)} | ${m.drivers.map((d) => `\`${d.param}\` ${d.correlation > 0 ? '↑' : '↓'}`).join(', ')} |`);
  }
  out.push('', '"Follows": the parameters the figure moves with most (↑ it rises as the parameter does, ↓ it falls).');
  out.push('', '## The ranges', '', '| Parameter | Value | From | To |', '|---|---:|---:|---:|');
  for (const r of a.ranges) out.push(`| \`${r.param}\` | ${show(r.value)} | ${show(r.low)} | ${show(r.high)} |`);
  if (a.failedRuns.length) out.push('', `${a.failedRuns.length} combination${a.failedRuns.length === 1 ? '' : 's'} could not be run (${a.failedRuns[0].error}); they are not counted.`);
  out.push('', `Every value in a range is taken as equally likely, and the parameters as independent of each other. The shares are of ${a.runs} combinations: with so few, a share is good to about ${Math.round(100 / Math.sqrt(a.runs))} points either way.`);
  return out.join('\n') + '\n';
}

/** Every combination as CSV: its values, whether it passed, who failed, the figures. */
function csv(a) {
  const params = a.ranges.map((r) => r.param);
  const metrics = a.metrics.map((m) => m.metric);
  const q = (v) => { const s = v === undefined || v === null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [['run', ...params, 'verdict', 'failed', ...metrics].map(q).join(',')];
  for (const r of a.rows) lines.push([r.index, ...params.map((p) => r.values[p]), r.verdict, r.failed.join(' '), ...metrics.map((m) => r.metrics[m])].map(q).join(','));
  return lines.join('\n') + '\n';
}

module.exports = { parseRange, rangesFor, rng, plan, runFiles, rankCorrelation, analyze, describe, markdown, csv };

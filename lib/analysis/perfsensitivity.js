'use strict';
// Sensitivity of a performance platform: each chosen parameter is moved down
// and up by a share of its value, one at a time, and the figures of every run
// are compared with the run at the platform's own values. What comes out is
// which parameters matter (most of them are assumptions at first), and which
// do not. No VS Code dependency.

const path = require('path');
const perf = require('./perf');
const limit = require('./perflimit');

/**
 * The runs to make. params: [{ param: 'module.name', value }] (perflimit.candidates), percent: how far each moves.
 * A whole number stays whole and moves by at least 1; a value of 0 is left out (a share of it is nothing).
 * Returns { runs: [{ index, param (null: the platform as it is), side ('low' | 'high' | null), value }], skipped: [param] }.
 */
function plan(params, percent = 20) {
  if (!(percent > 0 && percent < 100)) throw new Error('the share to move each parameter by is a percentage between 0 and 100');
  const runs = [{ index: 0, param: null, side: null, value: null }];
  const skipped = [];
  for (const p of params) {
    const v = Number(p.value);
    if (!isFinite(v) || v === 0) { skipped.push(p.param); continue; }
    let low = v * (1 - percent / 100);
    let high = v * (1 + percent / 100);
    if (Number.isInteger(v)) { low = Math.min(v - 1, Math.round(low)); high = Math.max(v + 1, Math.round(high)); if (v > 0 && low < 1) low = v > 1 ? 1 : null; }
    // A share of a ratio (0..1) must stay one.
    if (v > 0 && v <= 1 && !Number.isInteger(v)) high = Math.min(1, high);
    if (low !== null && low !== v) runs.push({ index: runs.length, param: p.param, side: 'low', value: Number(low.toPrecision(12)), base: v });
    if (high !== v) runs.push({ index: runs.length, param: p.param, side: 'high', value: Number(high.toPrecision(12)), base: v });
  }
  return { runs, skipped };
}

/** Run items with at most `jobs` at a time; fn(item) resolves each; stops taking new ones once signal.aborted. */
async function pool(items, jobs, fn, signal) {
  let next = 0;
  const worker = async () => { while (next < items.length && !(signal && signal.aborted)) { const it = items[next++]; await fn(it); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, items.length)) }, worker));
}

/** The metrics a sensitivity looks at when none are named: every master's bandwidth and latency p99. */
function defaultMetrics(stats) {
  const out = [];
  for (const g of stats.initiators || []) {
    if (g.enabled === false) continue;
    const n = g.label || String(g.name).split('.').pop();
    out.push(`initiators.${n}.bandwidthMBps`, `initiators.${n}.latencyNs.p99`);
  }
  return out;
}

/**
 * What the runs say. results: Map(run index -> perf.runExperiment's result); metrics: paths (default: defaultMetrics
 * of the base run).
 * Returns { percent, base: { verdict, failed, metrics: { path: value } }, failedRuns: [{ param, side, value, error }],
 *   flips: [{ param, side, value, failed: [masters that do not get what they need], fixed: [masters that now do] }],
 *   params: [{ param, base, low, high (values, or undefined), swing (the largest change of any metric, percent),
 *              metric (the one that changed most), flips: number }], most first,
 *   metrics: [{ metric, base, rows: [{ param, low, high (the metric there), lowChange, highChange (percent), swing }], most first }] }.
 */
function analyze(planned, results, metrics, percent = 20) {
  const base = results.get(0);
  if (!base || !base.stats) throw new Error(`the run of the platform as it is failed${base && base.error ? `: ${base.error}` : ''}`);
  const names = metrics && metrics.length ? metrics : defaultMetrics(base.stats);
  const at = (r, m) => { const x = r && r.stats ? perf.metric(r.stats, m) : undefined; return typeof x === 'number' && isFinite(x) ? x : undefined; };
  const baseVals = Object.fromEntries(names.map((m) => [m, at(base, m)]));
  const bv = perf.verdict(base.stats);
  const pct = (x, b) => (x === undefined || b === undefined ? undefined : b !== 0 ? (x - b) / Math.abs(b) * 100 : x === 0 ? 0 : Infinity);
  const byParam = new Map();
  const failedRuns = [];
  const flips = [];
  for (const run of planned.runs.slice(1)) {
    if (!byParam.has(run.param)) byParam.set(run.param, { param: run.param, base: run.base });
    const p = byParam.get(run.param);
    const r = results.get(run.index);
    p[run.side] = run.value;
    p[`${run.side}Run`] = r;
    if (!r || !r.stats) { failedRuns.push({ param: run.param, side: run.side, value: run.value, error: (r && r.error) || 'not run' }); continue; }
    const v = perf.verdict(r.stats);
    const failed = v.failed.filter((x) => !bv.failed.includes(x));
    const fixed = bv.failed.filter((x) => !v.failed.includes(x));
    if (failed.length || fixed.length) flips.push({ param: run.param, side: run.side, value: run.value, failed, fixed });
  }
  const perMetric = names.map((metric) => {
    const rows = [...byParam.values()].map((p) => {
      const low = at(p.lowRun, metric);
      const high = at(p.highRun, metric);
      const lowChange = pct(low, baseVals[metric]);
      const highChange = pct(high, baseVals[metric]);
      const swing = Math.max(Math.abs(lowChange || 0), Math.abs(highChange || 0));
      return { param: p.param, low, high, lowChange, highChange, swing };
    }).sort((x, y) => y.swing - x.swing);
    return { metric, base: baseVals[metric], rows };
  });
  const params = [...byParam.values()].map((p) => {
    let swing = 0;
    let metric = null;
    for (const m of perMetric) { const row = m.rows.find((x) => x.param === p.param); if (row && row.swing > swing) { swing = row.swing; metric = m.metric; } }
    return { param: p.param, base: p.base, low: p.low, high: p.high, swing, metric, flips: flips.filter((f) => f.param === p.param).length };
  }).sort((x, y) => (y.flips - x.flips) || (y.swing - x.swing));
  return { percent, base: { verdict: bv.result, failed: bv.failed, metrics: baseVals }, failedRuns, flips, params, metrics: perMetric };
}

const show = (v) => (v === undefined || v === null ? '' : Number.isInteger(v) ? String(v) : perf.fmt(v));
const ch = (c) => (c === undefined ? '' : !isFinite(c) ? 'new' : `${c > 0 ? '+' : c < 0 ? '−' : ''}${Math.abs(c) >= 10 ? Math.abs(c).toFixed(0) : Math.abs(c).toFixed(1)}%`);
/** A bar of up to 20 cells for a share of the largest swing. */
const bar = (swing, most) => (most > 0 && swing > 0 ? '█'.repeat(Math.max(1, Math.round(20 * swing / most))) : '');

/** The analysis as Markdown. opts: name, top (rows of each metric's table, default 8), quiet (a swing below it counts as none, default 1 percent). */
function markdown(a, opts = {}) {
  const top = opts.top || 8;
  const quiet = opts.quiet === undefined ? 1 : opts.quiet;
  const out = [`# Sensitivity${opts.name ? `: ${opts.name}` : ''}`, ''];
  out.push(`Each of ${a.params.length} parameters was moved ${a.percent}% down and ${a.percent}% up, one at a time, the others at the platform's values (${1 + a.params.reduce((n, p) => n + (p.low !== undefined ? 1 : 0) + (p.high !== undefined ? 1 : 0), 0)} runs). As it is, ${a.base.verdict === 'fail' ? `${a.base.failed.join(', ')} ${a.base.failed.length === 1 ? 'does' : 'do'} not get what ${a.base.failed.length === 1 ? 'it needs' : 'they need'}` : a.base.verdict === 'pass' ? 'every master gets what it needs' : 'no master asks for anything'}.`, '');
  if (a.flips.length) {
    out.push('## Parameters that change who gets what it needs', '');
    for (const f of a.flips) out.push(`- \`${f.param}\` at ${show(f.value)} (${f.side === 'low' ? '−' : '+'}${a.percent}%): ${[f.failed.length ? `${f.failed.join(', ')} no longer ${f.failed.length === 1 ? 'gets what it needs' : 'get what they need'}` : '', f.fixed.length ? `${f.fixed.join(', ')} now ${f.fixed.length === 1 ? 'gets what it needs' : 'get what they need'}` : ''].filter(Boolean).join('; ')}`);
    out.push('');
  } else out.push(`No parameter changes who gets what it needs within ${a.percent}%.`, '');
  const most = a.params.length ? Math.max(...a.params.map((p) => p.swing)) : 0;
  const loud = a.params.filter((p) => p.swing >= quiet || p.flips);
  out.push('## Which parameters matter', '', '| Parameter | Value | Largest change | Of | |', '|---|---:|---:|---|---|');
  for (const p of loud) out.push(`| \`${p.param}\` | ${show(p.base)} | ${p.swing.toFixed(p.swing >= 10 ? 0 : 1)}% | ${p.metric || ''} | ${bar(p.swing, most)}${p.flips ? ' changes the verdict' : ''} |`);
  const silent = a.params.filter((p) => !loud.includes(p));
  if (silent.length) out.push('', `Changes nothing by more than ${quiet}%: ${silent.map((p) => `\`${p.param}\``).join(', ')}. Within this range these need not be known exactly.`);
  for (const m of a.metrics) {
    const rows = m.rows.filter((r) => r.swing >= quiet).slice(0, top);
    if (!rows.length) continue;
    out.push('', `## ${m.metric}`, '', `As it is: ${show(m.base)}.`, '', `| Parameter | −${a.percent}% | Change | +${a.percent}% | Change |`, '|---|---:|---:|---:|---:|');
    for (const r of rows) out.push(`| \`${r.param}\` | ${show(r.low)} | ${ch(r.lowChange)} | ${show(r.high)} | ${ch(r.highChange)} |`);
    const rest = m.rows.filter((r) => r.swing >= quiet).length - rows.length;
    if (rest > 0) out.push('', `and ${rest} more that change it by less.`);
  }
  if (a.failedRuns.length) { out.push('', '## Runs that failed', ''); for (const f of a.failedRuns) out.push(`- \`${f.param}\` = ${show(f.value)}: ${f.error}`); }
  out.push('', 'One parameter at a time: what two of them do together is not in this (sweep those two). A parameter that matters little here may matter under another load.');
  return out.join('\n') + '\n';
}

/** The analysis as CSV: a row per parameter and metric. */
function csv(a) {
  const lines = ['parameter,metric,base,low_value,low,low_change_percent,high_value,high,high_change_percent'];
  const q = (v) => (v === undefined || v === null || (typeof v === 'number' && !isFinite(v)) ? '' : String(v));
  for (const m of a.metrics) for (const r of m.rows) {
    const p = a.params.find((x) => x.param === r.param);
    lines.push([r.param, m.metric, m.base, p.low, r.low, r.lowChange, p.high, r.high, r.highChange].map(q).join(','));
  }
  return lines.join('\n') + '\n';
}

/**
 * Pairs of the parameters that matter most, each moved together: the four corners of every pair (both down, one
 * down and one up, ...). a: analyze()'s result; planned: plan()'s; top: how many parameters (default 5: 10 pairs,
 * 40 runs). A parameter that could only move one way takes part with that side.
 * Returns { params: [names], runs: [{ index (after the single runs), pair: [a, b], sides: [side, side], values: [va, vb] }] }.
 */
function planPairs(a, planned, top = 5) {
  if (!(Number.isInteger(top) && top >= 2)) throw new Error('pairs are made of the 2 or more parameters that matter most');
  const names = a.params.slice(0, top).map((p) => p.param);
  const at = (param, side) => planned.runs.find((r) => r.param === param && r.side === side);
  const runs = [];
  let index = planned.runs.length;
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
    for (const si of ['low', 'high']) for (const sj of ['low', 'high']) {
      const ri = at(names[i], si);
      const rj = at(names[j], sj);
      if (ri && rj) runs.push({ index: index++, pair: [names[i], names[j]], sides: [si, sj], values: [ri.value, rj.value] });
    }
  }
  return { params: names, runs };
}

/**
 * What moving two parameters together does beyond what each does alone.
 * planned, results: of the single runs (plan, and the Map the runs filled); pairs: planPairs(); pairResults:
 * Map(pair run index -> result); metrics as for analyze().
 * Returns { pairs: [{ pair, sides, values, verdict: 'together' (fails only when both move) | 'offset' (one alone
 *   fails, together it holds) | '', failed: [masters], metric, alone: [changeA, changeB], sum, together (percent of
 *   the platform's value), beyond (together - sum) }], strongest first; surprises: those with a verdict; failedRuns }.
 */
function analyzePairs(planned, results, pairs, pairResults, metrics) {
  const base = results.get(0);
  if (!base || !base.stats) throw new Error('the run of the platform as it is failed');
  const names = metrics && metrics.length ? metrics : defaultMetrics(base.stats);
  const val = (r, m) => { const x = r && r.stats ? perf.metric(r.stats, m) : undefined; return typeof x === 'number' && isFinite(x) ? x : undefined; };
  const pct = (x, b) => (x === undefined || b === undefined || b === 0 ? undefined : (x - b) / Math.abs(b) * 100);
  const single = (param, side) => { const run = planned.runs.find((r) => r.param === param && r.side === side); return run ? results.get(run.index) : undefined; };
  const failsOf = (r) => (r && r.stats ? perf.verdict(r.stats).failed : null);
  const baseFailed = failsOf(base);
  const out = [];
  const failedRuns = [];
  for (const p of pairs.runs) {
    const r = pairResults.get(p.index);
    if (!r || !r.stats) { failedRuns.push({ pair: p.pair, sides: p.sides, error: (r && r.error) || 'not run' }); continue; }
    const ra = single(p.pair[0], p.sides[0]);
    const rb = single(p.pair[1], p.sides[1]);
    let best = null;
    for (const m of names) {
      const b = val(base, m);
      const ca = pct(val(ra, m), b);
      const cb = pct(val(rb, m), b);
      const ct = pct(val(r, m), b);
      if (ca === undefined || cb === undefined || ct === undefined) continue;
      const beyond = ct - (ca + cb);
      if (!best || Math.abs(beyond) > Math.abs(best.beyond)) best = { metric: m, alone: [ca, cb], sum: ca + cb, together: ct, beyond };
    }
    const fa = failsOf(ra) || [];
    const fb = failsOf(rb) || [];
    const ft = failsOf(r);
    const fresh = ft.filter((x) => !baseFailed.includes(x) && !fa.includes(x) && !fb.includes(x));
    const cured = [...new Set([...fa, ...fb])].filter((x) => !baseFailed.includes(x) && !ft.includes(x));
    out.push(Object.assign({ pair: p.pair, sides: p.sides, values: p.values, verdict: fresh.length ? 'together' : cured.length ? 'offset' : '', failed: fresh.length ? fresh : cured },
      best || { metric: null, alone: [undefined, undefined], sum: undefined, together: undefined, beyond: 0 }));
  }
  out.sort((x, y) => (y.verdict ? 1 : 0) - (x.verdict ? 1 : 0) || Math.abs(y.beyond) - Math.abs(x.beyond));
  return { pairs: out, surprises: out.filter((x) => x.verdict), failedRuns, params: pairs.params };
}

/** analyzePairs() as Markdown, a section to follow markdown()'s. opts: percent, top (rows, default 12), quiet (percent points below which a pair is not listed, default 2). */
function pairsMarkdown(pa, opts = {}) {
  const pc = opts.percent || 20;
  const quiet = opts.quiet === undefined ? 2 : opts.quiet;
  const sign = (s) => (s === 'low' ? '−' : '+') + pc + '%';
  const out = ['## Parameters together', ''];
  out.push(`The ${pa.params.length} parameters that matter most (${pa.params.map((p) => `\`${p}\``).join(', ')}), two at a time, both moved: ${pa.pairs.length + pa.failedRuns.length} runs.`, '');
  if (pa.surprises.length) {
    for (const s of pa.surprises) {
      out.push(s.verdict === 'together'
        ? `- \`${s.pair[0]}\` ${sign(s.sides[0])} with \`${s.pair[1]}\` ${sign(s.sides[1])}: ${s.failed.join(', ')} no longer ${s.failed.length === 1 ? 'gets what it needs' : 'get what they need'}, though neither change alone does that`
        : `- \`${s.pair[0]}\` ${sign(s.sides[0])} with \`${s.pair[1]}\` ${sign(s.sides[1])}: ${s.failed.join(', ')} ${s.failed.length === 1 ? 'gets what it needs' : 'get what they need'} again, though one of the changes alone takes it away: the other makes up for it`);
    }
    out.push('');
  } else out.push('No pair changes who gets what it needs in a way the single changes do not already show.', '');
  const loud = pa.pairs.filter((p) => p.metric && Math.abs(p.beyond) >= quiet).slice(0, opts.top || 12);
  if (loud.length) {
    out.push('Where the two together do more, or less, than the sum of each alone (in percent of the platform\'s value):', '', '| Parameters | Moved | Figure | Each alone | Sum | Together | Beyond the sum |', '|---|---|---|---:|---:|---:|---:|');
    const f = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(Math.abs(v) >= 10 ? 0 : 1)}`;
    for (const p of loud) out.push(`| \`${p.pair[0]}\`, \`${p.pair[1]}\` | ${sign(p.sides[0])}, ${sign(p.sides[1])} | ${p.metric} | ${f(p.alone[0])}, ${f(p.alone[1])} | ${f(p.sum)} | ${f(p.together)} | **${f(p.beyond)}** |`);
  } else out.push(`No pair moves a figure by more than ${quiet} points beyond the sum of its two changes: these parameters act independently here.`);
  if (pa.failedRuns.length) out.push('', `${pa.failedRuns.length} of these runs failed (${pa.failedRuns[0].error}).`);
  return out.join('\n') + '\n';
}

/** The overrides and the statistics file of a pair's run. */
function pairFiles(run, outDir) {
  const sweep = [{ param: run.pair[0], values: [run.values[0]] }, { param: run.pair[1], values: [run.values[1]] }];
  return { overrides: perf.expandSweep({ sweep })[0].overrides, outFile: path.join(outDir, `pair-${run.index}.json`) };
}

/** The overrides and the statistics file of a planned run. */
function runFiles(run, outDir) {
  return {
    overrides: run.param ? limit.overridesFor(run.param, run.value) : [],
    outFile: path.join(outDir, run.param ? `run-${run.index}-${run.param.replace(/[^A-Za-z0-9._-]+/g, '_')}-${run.side}.json` : 'run-0-base.json'),
  };
}

module.exports = { plan, pool, defaultMetrics, analyze, markdown, csv, runFiles, planPairs, analyzePairs, pairsMarkdown, pairFiles };

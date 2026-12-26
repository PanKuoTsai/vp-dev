'use strict';
// A performance run kept as a baseline, and later runs checked against it:
// which figures moved by more than their tolerance, and whether for the
// worse. The baseline is a small JSON file meant to be kept with the platform
// (and under version control); its tolerances can be edited.
// No VS Code dependency.

const fs = require('fs');
const path = require('path');
const perf = require('./perf');

const FORMAT = 'vp-perf-baseline';
const SUFFIX = '.perf-baseline.json';

// How a metric is judged, by the end of its path: which way is better, and how its tolerance is counted
// ('percent' of the baseline's value, or 'points' of a rate or a use, 0..100).
/** @type {[RegExp, { better: string | null, unit: string }][]} */
const KINDS = [
  [/^initiators\..*\.bandwidthMBps$/, { better: 'up', unit: 'percent' }],
  [/^initiators\..*\.latencyNs\.(mean|p99)$/, { better: 'down', unit: 'percent' }],
  [/^buses\..*Utilization$/, { better: 'down', unit: 'points' }],
  [/^memories\..*\.dataBusUtilization$/, { better: 'down', unit: 'points' }],
  [/^memories\..*\.bandwidthMBps$/, { better: null, unit: 'percent' }],
  [/^(caches|translations)\..*\.hitRate$/, { better: 'up', unit: 'points' }],
  [/^memories\..*\.powerMw$/, { better: 'down', unit: 'percent' }],
];
const kindOf = (metric) => { const k = KINDS.find(([re]) => re.test(metric)); return k ? k[1] : { better: null, unit: 'percent' }; };
const DEFAULT_TOLERANCE = { percent: 5, points: 5 };

const last = (name) => String(name).split('.').pop();

/** The figures of a run that a baseline keeps: { metric path: number }. */
function figures(stats) {
  const out = {};
  const put = (p, v) => { if (typeof v === 'number' && isFinite(v)) out[p] = v; };
  for (const g of stats.initiators || []) {
    if (g.enabled === false) continue;
    const n = g.label || last(g.name);
    put(`initiators.${n}.bandwidthMBps`, g.bandwidthMBps);
    put(`initiators.${n}.latencyNs.mean`, (g.latencyNs || {}).mean);
    put(`initiators.${n}.latencyNs.p99`, (g.latencyNs || {}).p99);
  }
  for (const b of stats.buses || []) {
    put(`buses.${last(b.name)}.requestUtilization`, b.requestUtilization);
    put(`buses.${last(b.name)}.responseUtilization`, b.responseUtilization);
  }
  for (const m of stats.memories || []) {
    put(`memories.${last(m.name)}.bandwidthMBps`, m.bandwidthMBps);
    put(`memories.${last(m.name)}.dataBusUtilization`, m.dataBusUtilization);
    if (typeof m.powerMw === 'number') put(`memories.${last(m.name)}.powerMw`, m.powerMw);
  }
  for (const c of stats.caches || []) put(`caches.${last(c.name)}.hitRate`, c.hitRate);
  for (const x of stats.translations || []) put(`translations.${last(x.name)}.hitRate`, x.hitRate);
  return out;
}

/** Each master's check ('pass', 'fail', 'none'), by label. */
function checks(stats) {
  const out = {};
  for (const g of stats.initiators || []) {
    if (g.enabled === false) continue;
    out[g.label || last(g.name)] = (g.check && g.check.result) || 'none';
  }
  return out;
}

/**
 * A baseline of a run. opts: platform (file name), percent, points (the default tolerances), created.
 * { format, version, created, platform, perfVersion, tolerance: { percent, points, metrics: {} }, masters, metrics }.
 * tolerance.metrics takes a metric's full path, or the end of one ("latencyNs.p99"), with its own number.
 */
function make(stats, opts = {}) {
  return {
    format: FORMAT, version: 1, created: opts.created || new Date().toISOString(), platform: opts.platform || undefined,
    perfVersion: stats.perfVersion || undefined,
    tolerance: { percent: opts.percent === undefined ? DEFAULT_TOLERANCE.percent : opts.percent, points: opts.points === undefined ? DEFAULT_TOLERANCE.points : opts.points, metrics: { 'latencyNs.p99': 15 } },
    masters: checks(stats), metrics: figures(stats),
  };
}

/** A baseline file's content, checked. */
function parse(text) {
  const b = JSON.parse(text);
  if (!b || b.format !== FORMAT) throw new Error(`not a performance baseline (its "format" is not "${FORMAT}")`);
  if (!b.metrics || typeof b.metrics !== 'object') throw new Error('the baseline has no "metrics"');
  const t = b.tolerance || {};
  for (const k of ['percent', 'points']) if (t[k] !== undefined && !(typeof t[k] === 'number' && t[k] >= 0)) throw new Error(`tolerance.${k} must be a number of 0 or more`);
  for (const [k, v] of Object.entries(t.metrics || {})) if (!(typeof v === 'number' && v >= 0)) throw new Error(`tolerance.metrics["${k}"] must be a number of 0 or more`);
  return b;
}

/** The tolerance of a metric: its own, one given for the end of its path (the longest wins), or the default of its unit. */
function toleranceOf(baseline, metric) {
  const t = baseline.tolerance || {};
  const own = t.metrics || {};
  if (own[metric] !== undefined) return own[metric];
  let best = null;
  for (const k of Object.keys(own)) if (metric.endsWith(`.${k}`) && (!best || k.length > best.length)) best = k;
  if (best) return own[best];
  const unit = kindOf(metric).unit;
  return t[unit] === undefined ? DEFAULT_TOLERANCE[unit] : t[unit];
}

/**
 * A run against a baseline. opts.strict: a figure that moved for the better, or one with no better
 * direction, fails too (the baseline must be renewed).
 * Returns { ok, strict, rows: [{ metric, base, now, change (percent, or points), unit, tolerance, state }],
 *   failures: [text], notes: [text], counts: { same, worse, better, changed, missing, new } }.
 * state: 'same' within the tolerance; 'worse', 'better' beyond it; 'changed' beyond it where neither way is
 *   better; 'missing' not in this run; 'new' not in the baseline.
 * A master that met its needs in the baseline and does not now always fails.
 */
function check(baseline, stats, opts = {}) {
  const now = figures(stats);
  const rows = [];
  const failures = [];
  const notes = [];
  for (const [metric, base] of Object.entries(baseline.metrics)) {
    const kind = kindOf(metric);
    const tolerance = toleranceOf(baseline, metric);
    if (!(metric in now)) { rows.push({ metric, base, now: undefined, change: undefined, unit: kind.unit, tolerance, state: 'missing' }); continue; }
    const v = now[metric];
    const change = kind.unit === 'points' ? (v - base) * 100 : base !== 0 ? (v - base) / Math.abs(base) * 100 : v === 0 ? 0 : Infinity;
    let state = 'same';
    if (Math.abs(change) > tolerance + 1e-9) state = !kind.better ? 'changed' : (change > 0) === (kind.better === 'up') ? 'better' : 'worse';
    rows.push({ metric, base, now: v, change, unit: kind.unit, tolerance, state });
  }
  for (const [metric, v] of Object.entries(now)) if (!(metric in baseline.metrics)) rows.push({ metric, base: undefined, now: v, change: undefined, unit: kindOf(metric).unit, tolerance: toleranceOf(baseline, metric), state: 'new' });
  const mine = checks(stats);
  for (const [label, was] of Object.entries(baseline.masters || {})) {
    const is = mine[label];
    if (is === undefined) continue;
    if (was !== 'fail' && is === 'fail') failures.push(`${label} met its needs in the baseline and does not now`);
    else if (was === 'fail' && is !== 'fail') notes.push(`${label} did not meet its needs in the baseline and does now`);
  }
  const show = (r) => `${r.metric}: ${perf.fmt(r.base)} → ${perf.fmt(r.now)} (${r.change > 0 ? '+' : ''}${Math.abs(r.change) >= 10 ? r.change.toFixed(0) : r.change.toFixed(1)}${r.unit === 'points' ? ' points' : '%'}, tolerance ${r.tolerance})`;
  for (const r of rows) {
    if (r.state === 'worse') failures.push(`worse: ${show(r)}`);
    else if (r.state === 'missing') failures.push(`${r.metric} is in the baseline and not in this run`);
    else if (r.state === 'better' || r.state === 'changed') (opts.strict ? failures : notes).push(`${r.state}: ${show(r)}`);
    else if (r.state === 'new') notes.push(`${r.metric} is not in the baseline`);
  }
  const counts = { same: 0, worse: 0, better: 0, changed: 0, missing: 0, new: 0 };
  for (const r of rows) counts[r.state]++;
  return { ok: failures.length === 0, strict: !!opts.strict, rows, failures, notes, counts };
}

/** The result in a line. */
function describe(result) {
  const c = result.counts;
  if (result.ok) return `matches the baseline: ${c.same} figures within their tolerances${result.notes.length ? `, ${result.notes.length} to look at` : ''}`;
  return `${result.failures.length} ${result.failures.length === 1 ? 'figure is' : 'figures are'} off the baseline`;
}

/** The check as Markdown. opts: name, baselineFile, created (of the baseline). */
function markdown(result, opts = {}) {
  const out = [`# Against the baseline${opts.name ? `: ${opts.name}` : ''}`, ''];
  out.push(`**${result.ok ? 'PASS' : 'FAIL'}**: ${describe(result)}.`, '');
  if (opts.baselineFile) out.push(`Baseline \`${opts.baselineFile}\`${opts.created ? ` of ${opts.created}` : ''}.${result.strict ? ' Strict: a figure that moved for the better fails too.' : ''}`, '');
  if (result.failures.length) { out.push('## Off the baseline', ''); for (const f of result.failures) out.push(`- ${f}`); out.push(''); }
  if (result.notes.length) { out.push('## To look at', ''); for (const n of result.notes) out.push(`- ${n}`); out.push(''); }
  out.push('## Every figure', '', '| Figure | Baseline | Now | Change | Tolerance | |', '|---|---:|---:|---:|---:|---|');
  const order = { worse: 0, missing: 1, changed: 2, better: 3, new: 4, same: 5 };
  for (const r of result.rows.slice().sort((a, b) => order[a.state] - order[b.state])) {
    const ch = r.change === undefined ? '' : `${r.change > 0 ? '+' : ''}${Math.abs(r.change) >= 10 ? r.change.toFixed(0) : r.change.toFixed(1)}${r.unit === 'points' ? ' pt' : '%'}`;
    out.push(`| ${r.metric} | ${r.base === undefined ? '' : perf.fmt(r.base)} | ${r.now === undefined ? '' : perf.fmt(r.now)} | ${ch} | ${r.tolerance}${r.unit === 'points' ? ' pt' : '%'} | ${r.state === 'same' ? '' : r.state === 'worse' || r.state === 'missing' ? `**${r.state}**` : r.state} |`);
  }
  out.push('', 'Tolerances are in percent of the baseline\'s value; for rates of use and of hits (fractions of 1) in percentage points. They are in the baseline file ("tolerance") and can be edited there, for all figures, for one, or for all that end the same way ("latencyNs.p99"). When the change is meant, save the run as the new baseline.');
  return out.join('\n') + '\n';
}

/** The baseline file of a platform: next to it, <name>.perf-baseline.json. */
function fileFor(platformFile) {
  return path.join(path.dirname(platformFile), `${path.basename(platformFile, '.platform.json')}${SUFFIX}`);
}

/** Read a baseline file; null when there is none. Throws when it is not one. */
function load(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
  return parse(text);
}

const save = (file, baseline) => fs.writeFileSync(file, JSON.stringify(baseline, null, 2) + '\n');

module.exports = { FORMAT, SUFFIX, figures, checks, make, parse, toleranceOf, check, describe, markdown, fileFor, load, save };

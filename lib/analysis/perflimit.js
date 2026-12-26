'use strict';
// Find the limit of one parameter of a performance platform: the last value
// in a range at which every master still gets what it needs (and any extra
// checks hold), by narrowing the range run after run instead of sweeping it.
// No VS Code dependency.

const path = require('path');
const perf = require('./perf');

/** "cpu.max_outstanding=4..64" or "bus.clock_mhz=100..1000:25" (a step) as { param, low, high, step }. */
function parseSpec(text) {
  const m = /^([^=\s]+)=(-?[\d.]+(?:e[+-]?\d+)?)\.\.(-?[\d.]+(?:e[+-]?\d+)?)(?::([\d.]+))?$/i.exec(String(text).trim());
  if (!m) throw new Error('give the parameter and its range as MODULE.PARAM=LOW..HIGH, or MODULE.PARAM=LOW..HIGH:STEP');
  const spec = { param: m[1], low: Number(m[2]), high: Number(m[3]), step: m[4] === undefined ? undefined : Number(m[4]) };
  if (!m[1].includes('.')) throw new Error(`${m[1]}: the parameter is MODULE.PARAM`);
  if (!(spec.high > spec.low)) throw new Error('the range is LOW..HIGH with HIGH above LOW');
  if (spec.step !== undefined && !(spec.step > 0)) throw new Error('the step must be above 0');
  return spec;
}

/** "initiators.cpu.bandwidthMBps>=8000" or "...<=500" as a check { metric, min } or { metric, max }. */
function parseCheck(text) {
  const m = /^([^<>=\s]+)\s*(>=|<=)\s*(-?[\d.]+(?:e[+-]?\d+)?)$/i.exec(String(text).trim());
  if (!m) throw new Error(`${text}: a check is METRIC>=NUMBER or METRIC<=NUMBER`);
  return m[2] === '>=' ? { metric: m[1], min: Number(m[3]) } : { metric: m[1], max: Number(m[3]) };
}

/**
 * The step of a search: the one given; else 1 when the platform's own value
 * and both ends are whole numbers; else a 256th of the range.
 */
function stepOf(spec, current) {
  if (spec.step) return spec.step;
  const whole = Number.isInteger(spec.low) && Number.isInteger(spec.high) && (current === undefined || current === null || Number.isInteger(Number(current)));
  return whole ? 1 : (spec.high - spec.low) / 256;
}

/** The numeric parameters of a platform's performance models, as choices: [{ param, value, type }]. */
function candidates(doc, modulesOf) {
  const out = [];
  for (const [name, m] of Object.entries(modulesOf(doc))) {
    if (!perf.TYPES.includes(m.type) || m.type === 'perf_stats') continue;
    for (const [k, v] of Object.entries(m.params || {})) {
      if (typeof v === 'number' && isFinite(v) && !/^(seed|count|duration_ns|start_ns)$/.test(k)) out.push({ param: `${name}.${k}`, value: v, type: m.type });
    }
  }
  return out;
}

/** Does a run hold? { ok, why }: it ran, every master gets what it needs, every check holds. */
function judge(r, checks = []) {
  if (!r.ok) return { ok: false, why: `the run failed: ${r.error}` };
  const v = perf.verdict(r.stats);
  if (v.result === 'fail') return { ok: false, why: `${v.failed.join(', ')} ${v.failed.length === 1 ? 'does' : 'do'} not get what ${v.failed.length === 1 ? 'it needs' : 'they need'}` };
  for (const c of checks) {
    const x = perf.metric(r.stats, c.metric);
    if (typeof x !== 'number') return { ok: false, why: `${c.metric} is not in the statistics` };
    if (c.min !== undefined && x < c.min) return { ok: false, why: `${c.metric} is ${perf.fmt(x)}, below ${c.min}` };
    if (c.max !== undefined && x > c.max) return { ok: false, why: `${c.metric} is ${perf.fmt(x)}, above ${c.max}` };
  }
  return { ok: true, why: '' };
}

/**
 * Narrow the range.
 * opts: spec ({ param, low, high, step }), checks ([{ metric, min | max }]), set ({ "module.param": value } held
 *   for every run), jobs (runs at a time, default 3), maxRuns (default 40), current (the platform's own value,
 *   for the default step), run(value, index) -> a promise of perf.runExperiment's result, onRun(row) after each,
 *   signal ({ aborted }).
 * Returns { param, low, high, step, outcome, passAt, failAt, direction, runs, text }:
 *   outcome 'limit'   passAt is the last value that holds, failAt the first that does not (a step apart);
 *                     direction 'up' when low values hold and high ones do not, 'down' the other way round
 *           'all'     both ends hold: nothing in the range breaks it (not searched further)
 *           'none'    neither end holds
 *           'stopped' cancelled, or out of runs: passAt and failAt are as close as it got
 *   runs: [{ index, value, ok, why, seconds, verdict, file }] in the order they ended.
 * The search takes it that the platform holds on one side of a single value and not on the other.
 */
async function find(opts) {
  const { spec, checks = [], run, onRun, signal } = opts;
  const step = stepOf(spec, opts.current);
  const steps = Math.round((spec.high - spec.low) / step);
  if (steps < 1) throw new Error('the range is smaller than one step');
  const valueAt = (k) => (k >= steps ? spec.high : Number((spec.low + k * step).toPrecision(12)));
  const jobs = Math.max(1, opts.jobs || 3);
  const maxRuns = opts.maxRuns || 40;
  const runs = [];
  const seen = new Map();
  const tryAll = async (ks) => {
    const todo = ks.filter((k) => !seen.has(k));
    await Promise.all(todo.map(async (k) => {
      const index = runs.length + todo.indexOf(k);
      const r = await run(valueAt(k), index);
      const j = judge(r, checks);
      const row = { index, value: valueAt(k), ok: j.ok, why: j.why, seconds: r.seconds || 0, verdict: r.stats ? perf.verdict(r.stats).result : 'none', file: r.file ? path.basename(r.file) : undefined };
      seen.set(k, row);
    }));
    for (const k of todo) { const row = seen.get(k); row.index = runs.length; runs.push(row); if (onRun) onRun(row); }
  };
  const result = (outcome, pass, fail, direction) => {
    const out = { param: spec.param, low: spec.low, high: spec.high, step, outcome, passAt: pass === null ? null : valueAt(pass), failAt: fail === null ? null : valueAt(fail), direction, runs };
    out.text = describe(out);
    return out;
  };
  await tryAll([0, steps]);
  const lo = seen.get(0);
  const hi = seen.get(steps);
  if (signal && signal.aborted) return result('stopped', null, null, null);
  if (lo.ok && hi.ok) return result('all', steps, null, null);
  if (!lo.ok && !hi.ok) return result('none', null, 0, null);
  const direction = lo.ok ? 'up' : 'down';
  let pass = lo.ok ? 0 : steps;
  let fail = lo.ok ? steps : 0;
  while (Math.abs(fail - pass) > 1) {
    if ((signal && signal.aborted) || runs.length >= maxRuns) return result('stopped', pass, fail, direction);
    // Up to `jobs` points between the two, evenly spread; with one job it is a bisection.
    const a = Math.min(pass, fail);
    const b = Math.max(pass, fail);
    const n = Math.min(jobs, b - a - 1, maxRuns - runs.length);
    const ks = [...new Set(Array.from({ length: n }, (_, i) => a + Math.round((i + 1) * (b - a) / (n + 1))))].filter((k) => k > a && k < b);
    await tryAll(ks);
    // The point where it turns: between the last that holds and the first that does not, going from the side that holds.
    const order = direction === 'up' ? ks.slice().sort((x, y) => x - y) : ks.slice().sort((x, y) => y - x);
    for (const k of order) {
      if (seen.get(k).ok) pass = k; else { fail = k; break; }
    }
  }
  return result('limit', pass, fail, direction);
}

const show = (v) => (Number.isInteger(v) ? String(v) : perf.fmt(v));

/** The result in a sentence. */
function describe(r) {
  const last = r.runs.find((x) => x.value === r.failAt);
  if (r.outcome === 'all') return `Everything from ${show(r.low)} to ${show(r.high)} holds: ${r.param} has no limit in this range.`;
  if (r.outcome === 'none') return `Nothing holds, neither at ${show(r.low)} nor at ${show(r.high)}${last && last.why ? `: ${last.why}` : ''}. ${r.param} alone does not decide it in this range.`;
  if (r.outcome === 'stopped') return r.passAt === null ? 'Stopped before both ends of the range were run.' : `Stopped: it holds at ${show(r.passAt)} and does not at ${show(r.failAt)}; the limit is between them.`;
  return `${r.param} can go ${r.direction === 'up' ? 'up' : 'down'} to ${show(r.passAt)}: at ${show(r.failAt)} ${last && last.why ? last.why : 'it no longer holds'}.`;
}

/** The search as Markdown. opts: name (the platform), checks, set. */
function markdown(r, opts = {}) {
  const out = [`# Limit of ${r.param}${opts.name ? `: ${opts.name}` : ''}`, ''];
  out.push(`**${r.text}**`, '');
  const terms = ['every master gets what it needs'].concat((opts.checks || []).map((c) => `${c.metric} ${c.min !== undefined ? `>= ${c.min}` : `<= ${c.max}`}`));
  out.push(`Searched ${show(r.low)} to ${show(r.high)} in steps of ${show(r.step)}, ${r.runs.length} runs. A value holds when ${terms.join(', and ')}.`);
  const set = Object.entries(opts.set || {});
  if (set.length) out.push('', `With ${set.map(([k, v]) => `\`${k}\` = ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ')}.`);
  out.push('', `| Run | ${r.param} | Holds | Why not | Seconds |`, '|---:|---:|---|---|---:|');
  for (const x of r.runs.slice().sort((a, b) => a.value - b.value)) out.push(`| ${x.index} | ${show(x.value)} | ${x.ok ? 'yes' : '**no**'} | ${String(x.why || '').replace(/\|/g, '/')} | ${x.seconds.toFixed(1)} |`);
  out.push('', 'The search takes it that the platform holds on one side of a single value and not on the other. Where that is not so (a value in between that happens to fail), sweep the range instead.');
  return out.join('\n') + '\n';
}

/** The overrides of one run: the parameter at a value, and what is held. */
function overridesFor(param, value, set = {}) {
  const sweep = Object.entries(set).map(([k, v]) => ({ param: k, values: [v] })).concat([{ param, values: [value] }]);
  return perf.expandSweep({ sweep })[0].overrides;
}

module.exports = { parseSpec, parseCheck, stepOf, candidates, judge, find, describe, markdown, overridesFor };

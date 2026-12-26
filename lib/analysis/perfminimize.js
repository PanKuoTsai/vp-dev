'use strict';
// The cheapest combination that still works: several parameters where less is
// cheaper (a bus's clock and width, a cache's size, the pages of a TLB), each
// with a floor, are taken down one after the other as far as every master
// still gets what it needs, round after round until nothing moves.
// It is the search for a limit (perflimit) over several parameters.
// No VS Code dependency.

const perf = require('./perf');
const limit = require('./perflimit');

/**
 * Take the parameters down.
 * opts: specs ([{ param, low, high, step }] in the order to take them: the first gets the most room),
 *   current ({ param: the platform's value }), checks, rounds (at most, default 3), jobs, maxRuns (in all, default 120),
 *   run(values, tag) -> perf.runExperiment's result for a combination { param: value }, onStep(step), onRun(row), signal.
 * A parameter starts at the platform's value when that is within its range, else at the top of the range.
 * Returns { outcome, start, values, steps: [{ round, param, from, to, runs, note }], runs, text }:
 *   outcome 'found'   values is the combination; no parameter can go a step lower without another going up
 *           'none'    the starting combination does not hold: nothing to take down
 *           'stopped' cancelled or out of runs: values is where it got to (it holds)
 */
async function minimize(opts) {
  const { specs, run, onStep, onRun, signal } = opts;
  const checks = opts.checks || [];
  const maxRuns = opts.maxRuns || 120;
  const rounds = opts.rounds || 3;
  const start = {};
  for (const s of specs) {
    const c = opts.current ? Number(opts.current[s.param]) : NaN;
    start[s.param] = isFinite(c) && c >= s.low && c <= s.high ? c : s.high;
  }
  const values = Object.assign({}, start);
  const steps = [];
  let runs = 0;
  const result = (outcome) => {
    const out = { outcome, start, values: Object.assign({}, values), steps, runs, specs };
    out.text = describe(out);
    return out;
  };
  const first = await run(Object.assign({}, values), 'start');
  runs++;
  const j = limit.judge(first, checks);
  if (onRun) onRun({ values: Object.assign({}, values), ok: j.ok, why: j.why });
  if (!j.ok) { const r = result('none'); r.why = j.why; r.text = describe(r); return r; }
  for (let round = 1; round <= rounds; round++) {
    let moved = false;
    for (const s of specs) {
      if (signal && signal.aborted) return result('stopped');
      const from = values[s.param];
      if (!(from > s.low)) continue;
      if (runs >= maxRuns) return result('stopped');
      const others = Object.assign({}, values);
      delete others[s.param];
      const found = await limit.find({
        spec: { param: s.param, low: s.low, high: from, step: s.step }, checks, jobs: opts.jobs, current: from, signal,
        maxRuns: Math.max(2, Math.min(16, maxRuns - runs)),
        run: (value, index) => run(Object.assign({}, others, { [s.param]: value }), `r${round}-${s.param.replace(/[^A-Za-z0-9]+/g, '_')}-${index}`),
        onRun: (row) => { if (onRun) onRun({ values: Object.assign({}, others, { [s.param]: row.value }), ok: row.ok, why: row.why }); },
      });
      runs += found.runs.length;
      // The top of the range is the value it holds at now; whatever the search says, it never goes above that.
      let to = from;
      let note = '';
      if (found.outcome === 'all') to = s.low;
      else if (found.outcome === 'limit' || found.outcome === 'stopped') {
        if (found.passAt !== null && found.passAt <= from) to = found.passAt;
        const stop = found.runs.find((x) => x.value === found.failAt);
        note = stop && stop.why ? `below it ${stop.why}` : '';
      } else if (found.outcome === 'none') note = 'the search could not confirm the value it stands at: left as it is';
      const step = { round, param: s.param, from, to, runs: found.runs.length, note: to === s.low ? 'the floor of its range' : note };
      steps.push(step);
      if (onStep) onStep(step);
      if (to !== from) { values[s.param] = to; moved = true; }
    }
    if (!moved) return result('found');
  }
  return result('found');
}

const show = (v) => (Number.isInteger(v) ? String(v) : perf.fmt(v));

/** The result in a sentence. */
function describe(r) {
  if (r.outcome === 'none') return `The combination to start from does not hold${r.why ? `: ${r.why}` : ''}. Nothing can be taken down from there.`;
  const changed = r.specs.filter((s) => r.values[s.param] !== r.start[s.param]);
  const list = r.specs.map((s) => `${s.param} ${show(r.values[s.param])}`).join(', ');
  if (!changed.length) return `${r.outcome === 'stopped' ? 'Stopped. ' : ''}Nothing can go lower: ${list}.`;
  return `${r.outcome === 'stopped' ? 'Stopped; so far: ' : 'Still holds with '}${list} (${changed.length} of ${r.specs.length} taken down, ${r.runs} runs).`;
}

/** The search as Markdown. opts: name, checks. */
function markdown(r, opts = {}) {
  const out = [`# The least that still works${opts.name ? `: ${opts.name}` : ''}`, ''];
  out.push(`**${r.text}**`, '');
  const terms = ['every master gets what it needs'].concat((opts.checks || []).map((c) => `${c.metric} ${c.min !== undefined ? `>= ${c.min}` : `<= ${c.max}`}`));
  out.push(`A combination holds when ${terms.join(', and ')}.`, '');
  if (r.outcome !== 'none') {
    out.push('| Parameter | Started at | Ends at | Saved | Floor of its range | Why not lower |', '|---|---:|---:|---:|---:|---|');
    for (const s of r.specs) {
      const a = r.start[s.param];
      const b = r.values[s.param];
      const last = r.steps.filter((x) => x.param === s.param).pop();
      out.push(`| \`${s.param}\` | ${show(a)} | ${b !== a ? `**${show(b)}**` : show(b)} | ${a !== 0 && b !== a ? `${Math.round((a - b) / Math.abs(a) * 100)}%` : ''} | ${show(s.low)} | ${last ? String(last.note || '').replace(/\|/g, '/') : ''} |`);
    }
    out.push('', 'To keep it, set in the platform:', '', '```json');
    const byModule = {};
    for (const s of r.specs) {
      if (r.values[s.param] === r.start[s.param]) continue;
      const o = limit.overridesFor(s.param, r.values[s.param])[0];
      (byModule[o.instance] = byModule[o.instance] || {})[o.param] = o.value;
    }
    out.push(JSON.stringify(byModule, null, 2), '```');
    if (r.steps.length) {
      out.push('', '## How it got there', '', '| Round | Parameter | From | To | Runs |', '|---:|---|---:|---:|---:|');
      for (const s of r.steps) out.push(`| ${s.round} | \`${s.param}\` | ${show(s.from)} | ${show(s.to)} | ${s.runs} |`);
    }
  }
  out.push('', 'The parameters are taken down one after the other, in the order given: the first ones get the most room, and another order ends at another combination that also holds. No parameter of the result can go a step lower by itself; a cheaper combination that needs two to move together is not looked for. Leave a margin before building to these values: see the uncertainty and sensitivity of the platform.');
  return out.join('\n') + '\n';
}

module.exports = { minimize, describe, markdown };

'use strict';
// An evaluation study: one file that lists what an evaluation of a platform
// consists of (the run as it is, checked against its baseline; sweeps and
// scenarios; a limit; sensitivity; uncertainty; the architecture document),
// run from beginning to end into one report. After a change to the platform
// the same study gives the evaluation again.
// No VS Code dependency.

const fs = require('fs');
const path = require('path');
const perf = require('./perf');
const perfcompare = require('./perfcompare');
const perfbaseline = require('./perfbaseline');
const perflimit = require('./perflimit');
const perfsensitivity = require('./perfsensitivity');
const perfuncertainty = require('./perfuncertainty');
const perfsvg = require('./perfsvg');

const SUFFIX = '.perfstudy.json';
const KINDS = ['run', 'sweep', 'limit', 'sensitivity', 'uncertainty', 'architecture'];

/**
 * The problems of a study file's content: [text]. Its form:
 * { platform: "soc.platform.json", title?, steps: [
 *     { run: true | { baseline?: "file" | false } },        the platform as it is; checked against its baseline
 *     { sweep: "file.perfsweep.json" },                     a sweep or scenarios file (its own checks count)
 *     { limit: { param, from, to, step?, checks?: [{ metric, min | max }] } },
 *     { sensitivity: { percent?, params?: [..], pairs?: N } },
 *     { uncertainty: { runs?, percent?, ranges?: { "module.param": [low, high] }, params?: [..], minPass?: percent } },
 *     { architecture: true } ] }
 * Each step may have "name" (its heading) and "optional": true (its failure does not fail the study).
 */
function check(spec) {
  const out = [];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return ['a study is an object with "platform" and "steps"'];
  if (typeof spec.platform !== 'string' || !spec.platform) out.push('"platform" (the platform file, relative to the study) is missing');
  if (!Array.isArray(spec.steps) || !spec.steps.length) { out.push('"steps" is missing or empty'); return out; }
  spec.steps.forEach((s, i) => {
    const at = `step ${i + 1}`;
    if (!s || typeof s !== 'object') { out.push(`${at}: not an object`); return; }
    const kinds = KINDS.filter((k) => s[k] !== undefined);
    if (kinds.length !== 1) { out.push(`${at}: needs exactly one of ${KINDS.join(', ')}`); return; }
    const k = kinds[0];
    const v = s[k];
    if (k === 'sweep' && (typeof v !== 'string' || !v)) out.push(`${at}: "sweep" is the name of a sweep file`);
    if (k === 'limit') {
      if (!v || typeof v.param !== 'string' || !v.param.includes('.')) out.push(`${at}: limit.param is MODULE.PARAM`);
      else if (!(typeof v.from === 'number' && typeof v.to === 'number' && v.to > v.from)) out.push(`${at}: limit needs "from" and "to", numbers with to above from`);
      for (const c of (v && v.checks) || []) if (!c || typeof c.metric !== 'string' || (typeof c.min !== 'number' && typeof c.max !== 'number')) out.push(`${at}: a check is { metric, min } or { metric, max }`);
    }
    if (k === 'sensitivity' && v !== true) {
      if (!v || typeof v !== 'object') out.push(`${at}: "sensitivity" is true or an object`);
      else if (v.percent !== undefined && !(v.percent > 0 && v.percent < 100)) out.push(`${at}: sensitivity.percent is between 0 and 100`);
    }
    if (k === 'uncertainty' && v !== true) {
      if (!v || typeof v !== 'object') out.push(`${at}: "uncertainty" is true or an object`);
      else {
        if (v.runs !== undefined && !(Number.isInteger(v.runs) && v.runs >= 2)) out.push(`${at}: uncertainty.runs is a whole number of 2 or more`);
        for (const [p, r] of Object.entries(v.ranges || {})) if (!Array.isArray(r) || r.length !== 2 || !(r[1] > r[0])) out.push(`${at}: uncertainty.ranges["${p}"] is [low, high]`);
      }
    }
  });
  return out;
}

/** Read a study file and its platform: { spec, platformFile, doc }. Throws with what is wrong. */
function load(file) {
  const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = check(spec);
  if (problems.length) throw new Error(problems.join('; '));
  const platformFile = path.resolve(path.dirname(file), spec.platform);
  let doc;
  try { doc = JSON.parse(fs.readFileSync(platformFile, 'utf8')); } catch (e) { throw new Error(`cannot read the platform ${spec.platform}: ${e.message}`); }
  return { spec, platformFile, doc };
}

const kindOf = (s) => KINDS.find((k) => s[k] !== undefined);
/** A report one level down (its title becomes a section of the study's report). */
const demote = (md, heading) => md.split('\n').map((l, i) => (i === 0 && l.startsWith('# ') ? `## ${heading}` : l.startsWith('#') ? `#${l}` : l)).join('\n').trimEnd();

/**
 * Run a study.
 * opts: spec, doc, platformFile, studyFile, outDir, candidates (perflimit.candidates of the platform),
 *   run(overrides, outFile, tag) -> perf.runExperiment's result, runSweep(specFile, outDir) -> perf.runSweep's results,
 *   architecture(stats) -> { md } (the platform's document, optional), jobs, onStep({ index, total, name, state }),
 *   signal.
 * Returns { ok, steps: [{ name, kind, ok, optional, headline, markdown, seconds }], markdown, title }.
 * A step fails when: run: a master does not get what it needs, or the run is off its baseline; sweep: a run or a
 * check failed; limit: nothing in the range holds; uncertainty: fewer than minPass percent (default 100) hold;
 * sensitivity and architecture do not fail (they describe).
 */
async function run(opts) {
  const { spec, doc, platformFile, outDir, signal } = opts;
  const name = path.basename(platformFile).replace(/\.platform\.json$/, '');
  const steps = [];
  const cands = opts.candidates || [];
  const jobs = opts.jobs || 2;
  let lastStats = null;
  fs.mkdirSync(outDir, { recursive: true });
  for (let i = 0; i < spec.steps.length; i++) {
    const s = spec.steps[i];
    const kind = kindOf(s);
    const v = s[kind];
    const title = s.name || { run: 'The platform as it is', sweep: `Sweep: ${v}`, limit: `Limit of ${v && v.param}`, sensitivity: 'Sensitivity', uncertainty: 'Uncertainty', architecture: 'Architecture' }[kind];
    const dir = path.join(outDir, `${i + 1}-${kind}`);
    const began = Date.now();
    if (opts.onStep) opts.onStep({ index: i, total: spec.steps.length, name: title, state: 'running' });
    const step = { name: title, kind, ok: true, optional: !!s.optional, headline: '', markdown: '' };
    try {
      if (signal && signal.aborted) throw new Error('stopped');
      if (kind === 'run') {
        const r = await opts.run([], path.join(dir, `${name}.perf.json`), `study${i}`);
        if (!r.stats) throw new Error(r.error || 'the run gave no statistics');
        lastStats = r.stats;
        const verdict = perf.verdict(r.stats);
        let md = perfcompare.runMarkdown(r.stats, { name, platform: path.basename(platformFile) });
        step.ok = r.ok && verdict.result !== 'fail';
        step.headline = verdict.result === 'fail' ? `${verdict.failed.join(', ')} ${verdict.failed.length === 1 ? 'does' : 'do'} not get what ${verdict.failed.length === 1 ? 'it needs' : 'they need'}` : verdict.result === 'pass' ? 'every master gets what it needs' : 'ran; no master asks for anything';
        if (!r.ok && verdict.result !== 'fail') step.headline = r.error;
        const want = v && typeof v === 'object' ? v.baseline : undefined;
        if (want !== false) {
          const file = typeof want === 'string' ? path.resolve(path.dirname(opts.studyFile || platformFile), want) : perfbaseline.fileFor(platformFile);
          const base = perfbaseline.load(file);
          if (base) {
            const res = perfbaseline.check(base, r.stats, { strict: !!(v && v.strict) });
            step.ok = step.ok && res.ok;
            step.headline += `; ${perfbaseline.describe(res)}`;
            md += '\n' + demote(perfbaseline.markdown(res, { baselineFile: path.basename(file), created: base.created }), 'Against the baseline');
          } else if (typeof want === 'string') throw new Error(`the baseline ${want} does not exist`);
        }
        step.markdown = demote(md, title);
        step.chart = ['run', r.stats];
      } else if (kind === 'sweep') {
        const file = path.resolve(path.dirname(opts.studyFile || platformFile), v);
        const results = await opts.runSweep(file, dir);
        const failedRuns = results.runs.filter((x) => !x.ok).length;
        const bad = (results.checkResults || []).filter((c) => !c.ok).length;
        const short = results.runs.filter((x) => x.ok && x.verdict === 'fail').length;
        step.ok = !failedRuns && !bad;
        step.headline = `${results.runs.length} runs${failedRuns ? `, ${failedRuns} failed` : ''}; ${(results.checkResults || []).length ? (bad ? `${bad} of ${results.checkResults.length} checks failed` : `all ${results.checkResults.length} checks passed`) : 'no checks'}${short ? `; a master is short in ${short}` : ''}`;
        step.markdown = demote(perfcompare.sweepMarkdown(results, { name: path.basename(v) }), title);
        step.chart = ['sweep', results];
      } else if (kind === 'limit') {
        const lspec = { param: v.param, low: v.from, high: v.to, step: v.step };
        const cur = cands.find((c) => c.param === v.param);
        const r = await perflimit.find({ spec: lspec, checks: v.checks || [], jobs: Math.min(3, jobs), current: cur ? cur.value : undefined, signal,
          run: (value, index) => opts.run(perflimit.overridesFor(v.param, value), path.join(dir, `run-${value}.json`), `study${i}-${index}`) });
        step.ok = r.outcome === 'limit' || r.outcome === 'all';
        step.headline = r.text;
        step.markdown = demote(perflimit.markdown(r, { name, checks: v.checks || [] }), title);
      } else if (kind === 'sensitivity') {
        const o = v === true ? {} : v;
        const chosen = o.params ? o.params.map((p) => { const c = cands.find((x) => x.param === p); if (!c) throw new Error(`${p} is not a numeric parameter of a performance model set in the platform`); return c; }) : cands.filter((c) => c.type !== 'traffic_gen');
        const percent = o.percent || 20;
        const planned = perfsensitivity.plan(chosen, percent);
        const results = new Map();
        await perfsensitivity.pool(planned.runs, jobs, async (run1) => { const f = perfsensitivity.runFiles(run1, dir); results.set(run1.index, await opts.run(f.overrides, f.outFile, `study${i}-${run1.index}`)); }, signal);
        const a = perfsensitivity.analyze(planned, results, o.metrics, percent);
        let md = perfsensitivity.markdown(a, { name });
        if (o.pairs && a.params.length >= 2) {
          const pairs = perfsensitivity.planPairs(a, planned, Math.min(o.pairs, a.params.length));
          const pr = new Map();
          await perfsensitivity.pool(pairs.runs, jobs, async (run1) => { const f = perfsensitivity.pairFiles(run1, dir); pr.set(run1.index, await opts.run(f.overrides, f.outFile, `study${i}-p${run1.index}`)); }, signal);
          md += '\n' + perfsensitivity.pairsMarkdown(perfsensitivity.analyzePairs(planned, results, pairs, pr, o.metrics), { percent });
        }
        const flips = [...new Set(a.flips.map((f) => f.param))];
        step.chart = ['sensitivity', a];
        step.headline = `${a.params.length} parameters moved ${percent}%: ${flips.length ? `${flips.join(', ')} change${flips.length === 1 ? 's' : ''} who gets what it needs` : 'none changes who gets what it needs'}${a.params[0] ? `; ${a.params[0].param} matters most` : ''}`;
        step.markdown = demote(md, title);
      } else if (kind === 'uncertainty') {
        const o = v === true ? {} : v;
        const own = Object.entries(o.ranges || {}).map(([param, r]) => ({ param, low: r[0], high: r[1] }));
        const names = o.params ? [...new Set([...o.params, ...own.map((r) => r.param)])] : null;
        const chosen = names ? names.map((p) => { const c = cands.find((x) => x.param === p); if (!c) throw new Error(`${p} is not a numeric parameter of a performance model set in the platform`); return c; })
          : cands.filter((c) => c.type !== 'traffic_gen' || own.some((r) => r.param === c.param));
        const planned = perfuncertainty.plan(perfuncertainty.rangesFor(chosen, o.percent || 20, own).ranges, o.runs || 100, o.seed === undefined ? 1 : o.seed);
        const results = new Map();
        await perfsensitivity.pool(planned.runs, jobs, async (run1) => { const f = perfuncertainty.runFiles(run1, dir); results.set(run1.index, await opts.run(f.overrides, f.outFile, `study${i}-${run1.index}`)); }, signal);
        const a = perfuncertainty.analyze(planned, results, o.metrics);
        const minPass = o.minPass === undefined ? 100 : o.minPass;
        step.ok = a.passRate * 100 + 1e-9 >= minPass;
        step.headline = `${perfuncertainty.describe(a)}${minPass < 100 ? ` (at least ${minPass}% asked for)` : ''}`;
        step.markdown = demote(perfuncertainty.markdown(a, { name }), title);
        step.chart = ['uncertainty', a];
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'uncertainty.csv'), perfuncertainty.csv(a));
      } else if (kind === 'architecture') {
        if (!opts.architecture) throw new Error('the architecture document is not available here');
        const built = opts.architecture(lastStats);
        step.headline = 'the platform as a document';
        step.markdown = demote(built.md, title);
        step.images = built.images;
      }
    } catch (e) {
      step.ok = false;
      step.headline = `could not be done: ${e.message}`;
      step.markdown = `## ${title}\n\nThis step could not be done: ${e.message}`;
    }
    // The step's charts, named by the step so that two steps of a kind do not share a file.
    if (step.chart && step.ok !== undefined) {
      try { const c = perfsvg.withCharts(step.chart[0], step.markdown, step.chart[1], `step${i + 1}`); step.markdown = c.md; step.images = Object.assign({}, step.images, c.images); } catch (e) { /* the report without that picture */ }
      delete step.chart;
    }
    step.seconds = (Date.now() - began) / 1000;
    steps.push(step);
    if (opts.onStep) opts.onStep({ index: i, total: spec.steps.length, name: title, state: step.ok ? 'ok' : 'failed', headline: step.headline });
    if (signal && signal.aborted) break;
  }
  const ok = steps.every((s) => s.ok || s.optional) && steps.length === spec.steps.length;
  const title = spec.title || `Evaluation of ${name}`;
  const out = [`# ${title}`, ''];
  if (doc && doc.description && !spec.title) out.push(String(doc.description), '');
  const bad = steps.filter((s) => !s.ok && !s.optional);
  const lax = steps.filter((s) => !s.ok && s.optional).length;
  out.push(`**${ok ? 'PASS' : 'FAIL'}**: ${ok ? (lax ? `every required step holds; ${lax} optional step${lax === 1 ? ' does' : 's do'} not` : `all ${steps.length} steps hold`) : steps.length < spec.steps.length ? `stopped after ${steps.length} of ${spec.steps.length} steps` : `${bad.length} of ${steps.length} steps ${bad.length === 1 ? 'does' : 'do'} not hold`}.`, '');
  out.push('| | Step | Result | |', '|---:|---|---|---|');
  steps.forEach((s, i) => out.push(`| ${i + 1} | ${s.name} | ${s.ok ? 'ok' : s.optional ? 'does not hold (optional)' : '**does not hold**'} | ${String(s.headline).replace(/\|/g, '/').replace(/\n/g, ' ')} |`));
  out.push('', `Platform \`${path.basename(platformFile)}\`${opts.studyFile ? `, study \`${path.basename(opts.studyFile)}\`` : ''}, ${new Date().toISOString().replace(/\..*/, 'Z')}.`, '');
  for (const s of steps) out.push(s.markdown, '');
  const images = Object.assign({}, ...steps.map((s) => s.images || {}));
  return { ok, steps, title, markdown: out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n', images };
}

/** A study to begin with, for a platform file. */
function template(platformName, sweepName) {
  return {
    platform: platformName,
    title: `Evaluation of ${platformName.replace(/\.platform\.json$/, '')}`,
    steps: [
      { run: true },
      ...(sweepName ? [{ sweep: sweepName }] : []),
      { sensitivity: { percent: 20, pairs: 4 } },
      { uncertainty: { runs: 100, percent: 20, minPass: 90 } },
      { architecture: true },
    ],
  };
}

module.exports = { SUFFIX, KINDS, check, load, run, template };

'use strict';
// What is wrong in a sweep file or an evaluation study, found while it is
// being written: names of modules, parameters and metrics are checked against
// the platform the file names, so that a mistyped one shows where it is typed
// and not when the runs are over. No VS Code dependency.

const fs = require('fs');
const path = require('path');
const core = require('../platform/core');
const catalogLib = require('../platform/catalog');
const perf = require('./perf');
const qos = require('./qos');
const perflimit = require('./perflimit');
const perfstudy = require('./perfstudy');

const SWEEP = '.perfsweep.json';
const STUDY = perfstudy.SUFFIX;
const kindOf = (file) => (file.endsWith(SWEEP) ? 'sweep' : file.endsWith(STUDY) ? 'study' : null);

const SECTION_TYPES = { initiators: ['traffic_gen'], buses: ['at_bus'], memories: ['dram_ctrl', 'dramsys_ctrl'], caches: ['at_cache'], translations: ['at_smmu'] };
const SECTION_ALIAS = { initiator: 'initiators', bus: 'buses', memory: 'memories', cache: 'caches', translation: 'translations' };

/** The problem of a metric's name for a platform, or null: its section must exist and name a module of the right kind. */
function metricProblem(metric, mods) {
  const parts = String(metric).split('.');
  const section = SECTION_ALIAS[parts[0]] || parts[0];
  if (!SECTION_TYPES[section]) return `the metric ${metric} must begin with ${Object.keys(SECTION_TYPES).join(', ')}`;
  if (parts.length < 3) return `the metric ${metric} is <section>.<module>.<figure>, for example initiators.cpu.bandwidthMBps`;
  // A module is named by the last part of its name, or by a traffic_gen's label.
  const want = parts[1];
  const hit = Object.entries(mods).some(([name, m]) => SECTION_TYPES[section].includes(m.type) && (name === want || name.split('.').pop() === want || (m.params && m.params.label === want)));
  if (!hit) {
    const have = Object.entries(mods).filter(([, m]) => SECTION_TYPES[section].includes(m.type)).map(([n]) => n.split('.').pop());
    return `the metric ${metric} names ${want}, which is not one of the platform's ${section} (${have.join(', ') || 'it has none'})`;
  }
  return null;
}

/** The problem of "module.parameter" for a platform, or null. numeric: it must be a number set in the platform (what a search can move). */
function paramProblem(param, mods, catalog, numeric) {
  const q = qos.qosPath(param);
  if (q) return !mods[q.instance] ? `${param}: the platform has no module ${q.instance}` : mods[q.instance].type !== 'at_bus' ? `${param}: ${q.instance} is not an at_bus (QoS settings belong to one)` : null;
  let sp;
  try { sp = perf.splitParam(param); } catch (e) { return e.message; }
  const m = mods[sp.instance];
  if (!m) return `${param}: the platform has no module ${sp.instance}`;
  const set = m.params && m.params[sp.param] !== undefined;
  if (numeric) return set && typeof m.params[sp.param] === 'number' ? null : `${param}: ${sp.param} is not a number set for ${sp.instance} in the platform (a search moves it from its value there)`;
  if (set) return null;
  const info = catalog ? catalogLib.moduleInfo(catalog, m.type) : null;
  const known = info && info.introspection && Array.isArray(info.introspection.params) ? info.introspection.params.map((p) => p.name) : null;
  return known && !known.includes(sp.param) ? `${param}: ${m.type} has no parameter ${sp.param}` : null;
}

/**
 * The problems of a sweep file or a study: [{ message, severity ('error' | 'warning'), find (text of the file near
 * which the problem is, or undefined) }]. file: its path (its kind is told by its name; its platform is read
 * relative to it); text: its content; opts.catalog: the component catalog.
 */
function problems(file, text, opts = {}) {
  const kind = kindOf(file);
  if (!kind) return [];
  const out = [];
  const add = (message, find, severity = 'error') => out.push({ message, severity, find });
  let spec;
  try { spec = JSON.parse(text); } catch (e) { return []; } // the editor's own JSON check says it
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return [{ message: `a ${kind} file is a JSON object`, severity: 'error', find: undefined }];
  let doc = null;
  if (typeof spec.platform === 'string' && spec.platform) {
    const pf = path.resolve(path.dirname(file), spec.platform);
    try { doc = JSON.parse(fs.readFileSync(pf, 'utf8')); } catch (e) { add(`the platform ${spec.platform} cannot be read (${e.code === 'ENOENT' ? 'no such file next to this one' : e.message})`, spec.platform); }
    if (doc && !perf.isPerfPlatform(doc)) add(`${spec.platform} has no performance models (traffic_gen, at_bus, dram_ctrl)`, spec.platform);
  }
  const mods = doc ? core.modulesOf(doc) : null;
  const metric = (m, where) => { if (mods && typeof m === 'string') { const p = metricProblem(m, mods); if (p) add(`${where}: ${p}`, m, 'warning'); } };
  if (kind === 'sweep') {
    for (const p of perf.checkSweep(spec, doc)) {
      const m = /(?:names |module |param |\()([A-Za-z_][\w.]*)/.exec(p);
      add(p, m ? m[1] : undefined);
    }
    if (mods) {
      for (const s of Array.isArray(spec.sweep) ? spec.sweep : []) {
        if (!s || typeof s.param !== 'string') continue;
        const p = paramProblem(s.param, mods, opts.catalog, false);
        if (p && !out.some((x) => x.find === s.param)) add(`sweep: ${p}`, s.param, 'warning');
      }
      for (const sc of Array.isArray(spec.scenarios) ? spec.scenarios : []) {
        for (const k of Object.keys((sc && sc.set) || {})) { const p = paramProblem(k, mods, opts.catalog, false); if (p && !out.some((x) => x.find === k)) add(`scenario ${sc.name}: ${p}`, k, 'warning'); }
      }
    }
    for (const m of Array.isArray(spec.metrics) ? spec.metrics : []) metric(m, 'metrics');
    for (const c of Array.isArray(spec.checks) ? spec.checks : []) if (c) metric(c.metric, 'checks');
    return out;
  }
  for (const p of perfstudy.check(spec)) add(p, undefined);
  const cands = doc ? perflimit.candidates(doc, core.modulesOf) : null;
  const numeric = (param, where) => {
    if (!mods || typeof param !== 'string') return;
    if (cands.some((c) => c.param === param)) return;
    add(`${where}: ${paramProblem(param, mods, opts.catalog, true) || `${param} is not a parameter of a performance model`}`, param);
  };
  (Array.isArray(spec.steps) ? spec.steps : []).forEach((s, i) => {
    if (!s || typeof s !== 'object') return;
    const at = `step ${i + 1}`;
    if (typeof s.sweep === 'string') {
      const f = path.resolve(path.dirname(file), s.sweep);
      if (!fs.existsSync(f)) add(`${at}: the sweep file ${s.sweep} does not exist next to this one`, s.sweep);
      else if (!s.sweep.endsWith(SWEEP)) add(`${at}: ${s.sweep} is not a sweep file (*${SWEEP})`, s.sweep, 'warning');
    }
    if (s.run && typeof s.run === 'object' && typeof s.run.baseline === 'string' && !fs.existsSync(path.resolve(path.dirname(file), s.run.baseline))) add(`${at}: the baseline ${s.run.baseline} does not exist`, s.run.baseline);
    if (s.limit && typeof s.limit === 'object') {
      numeric(s.limit.param, `${at} (limit)`);
      for (const c of Array.isArray(s.limit.checks) ? s.limit.checks : []) if (c) metric(c.metric, `${at} (limit)`);
    }
    for (const k of ['sensitivity', 'uncertainty']) {
      const v = s[k];
      if (!v || typeof v !== 'object') continue;
      for (const p of Array.isArray(v.params) ? v.params : []) numeric(p, `${at} (${k})`);
      for (const p of Object.keys(v.ranges || {})) numeric(p, `${at} (${k})`);
      for (const m of Array.isArray(v.metrics) ? v.metrics : []) metric(m, `${at} (${k})`);
    }
  });
  return out;
}

/** Where in the text a problem is: { line, start, end } (0-based; the columns of the quoted text found), or the first line. */
function locate(text, find) {
  if (find) {
    const at = text.indexOf(`"${find}"`);
    const hit = at >= 0 ? at + 1 : text.indexOf(find);
    if (hit >= 0) {
      const before = text.slice(0, hit);
      const line = before.split('\n').length - 1;
      const start = hit - (before.lastIndexOf('\n') + 1);
      return { line, start, end: start + find.length };
    }
  }
  return { line: 0, start: 0, end: 1 };
}

module.exports = { SWEEP, STUDY, kindOf, metricProblem, paramProblem, problems, locate };

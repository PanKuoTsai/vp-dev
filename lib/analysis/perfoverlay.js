'use strict';
// The results of a performance run laid over the platform's block diagram:
// for every master what it got and whether that is enough, for every bus how
// busy its busiest channel was, for every memory its rate and its data bus.
// Plain JSON for the platform view. No VS Code dependency.

const fs = require('fs');
const path = require('path');
const perf = require('./perf');

const SUFFIX = '.platform.json';

/** 0..4 for a use of 0..1: under 25%, 50%, 75%, 90%, and above. */
function level(use) {
  if (typeof use !== 'number' || !isFinite(use)) return 0;
  return use >= 0.9 ? 4 : use >= 0.75 ? 3 : use >= 0.5 ? 2 : use >= 0.25 ? 1 : 0;
}

const num = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v).toLocaleString('en-US') : '–');
const pct = (v) => (typeof v === 'number' && isFinite(v) ? `${Math.round(v * 100)}%` : '–');

/** The channels of a bus as [name, use], as the Performance panel lists them. */
function channels(b) {
  const many = b.topology === 'crossbar' || b.channelMode === 'axi';
  return many
    ? [...Object.entries(b.channels.request).map(([n, u]) => [`request ${n}`, u]), ...Object.entries(b.channels.response).map(([n, u]) => [`response ${n}`, u])]
    : [['request', b.requestUtilization], ['response', b.responseUtilization]];
}

/**
 * What to draw. stats: perf.parseStats' result; analysis: core.analyze's;
 * meta: { file (name of the statistics), created (text), stale (the platform changed since) }.
 * A statistic belongs to the module whose instance name is the statistic's name without the top
 * ("platform.sub.cpu" is sub.cpu); what the platform does not have (any more) is left out.
 * Returns { file, created, stale, verdict, failed: [labels], text (a line),
 *   masters: { base: { tag, title, check ('pass' | 'fail' | 'none' | 'off') } },
 *   buses: { base: { tag, title, level, holds: [labels of failing masters held up here] } },
 *   memories | caches | translations: { base: { tag, title, level? } } }.
 */
function overlay(stats, analysis, meta = {}) {
  const sum = perf.summary(stats);
  const byName = new Map(analysis.instances.map((i) => [i.name, i.base]));
  const baseOf = (full) => {
    const s = String(full || '');
    const rest = s.includes('.') ? s.slice(s.indexOf('.') + 1) : s;
    return byName.get(rest) || byName.get(s) || null;
  };
  const why = new Map(sum.attribution.map((a) => [a.label, a]));
  const blame = new Map(sum.jobBlame.map((x) => [x.label, x.text]));
  /** @type {Map<string, string>} */
  const stageName = new Map(sum.stages.map(([k, n]) => [k, n]));
  const out = { file: meta.file || '', created: meta.created || '', stale: !!meta.stale, verdict: sum.verdict, failed: sum.failed, masters: {}, buses: {}, memories: {}, caches: {}, translations: {} };

  const holds = new Map(); // bus label -> failing masters whose largest wait is there
  for (const g of sum.initiators) {
    const base = baseOf(g.name);
    if (!base) continue;
    if (g.enabled === false) { out.masters[base] = { tag: 'off', title: `${g.label} is off in this run`, check: 'off' }; continue; }
    const a = why.get(g.label);
    const need = g.requiredMBps ? ` / ${num(g.requiredMBps)}` : '';
    const mark = g.check === 'pass' ? '✓ ' : g.check === 'fail' ? '✗ ' : '';
    const lines = [`${g.label}: ${num(g.bandwidthMBps)} MB/s${g.requiredMBps ? ` of the ${num(g.requiredMBps)} it needs` : ''}; latency mean ${num(g.mean)} ns, p99 ${num(g.p99)} ns`];
    if (g.check === 'fail') lines.push(`Does not get what it needs: ${g.reasons.join('; ') || 'see the Performance panel'}`);
    if (g.check === 'pass') lines.push('Gets what it needs');
    if (blame.has(g.label)) lines.push(blame.get(g.label));
    else if (a) lines.push(`An access's time is mostly: ${stageName.get(a.top) || a.top}${g.check === 'fail' ? `. It ${a.text}` : ''}`);
    out.masters[base] = { tag: `${mark}${num(g.bandwidthMBps)}${need} MB/s`, title: lines.join('\n'), check: g.check === 'pass' || g.check === 'fail' ? g.check : 'none' };
    if (g.check === 'fail' && a && a.bus[a.top]) {
      if (!holds.has(a.bus[a.top])) holds.set(a.bus[a.top], []);
      holds.get(a.bus[a.top]).push(g.label);
    }
  }
  for (const b of sum.buses) {
    const base = baseOf(b.name);
    if (!base) continue;
    const ch = channels(b).filter(([, u]) => typeof u === 'number');
    let top = null;
    for (const [n, u] of ch) if (!top || u > top.use) top = { name: n, use: u };
    const held = holds.get(b.label) || [];
    const lines = [`${b.label}: use of its channels`].concat(ch.map(([n, u]) => `  ${n}: ${pct(u)}`));
    if (held.length) lines.push(`Holds up ${held.join(', ')}: the largest part of ${held.length === 1 ? 'its' : 'their'} accesses' time is spent here`);
    out.buses[base] = { tag: top ? `${held.length ? '⚠ ' : ''}${top.name} ${pct(top.use)}` : '', title: lines.join('\n'), level: level(top ? top.use : 0), holds: held };
  }
  for (const m of sum.memories) {
    const base = baseOf(m.name);
    if (!base) continue;
    const lines = [`${m.label}: ${num(m.bandwidthMBps)} MB/s, its data bus ${pct(m.dataBusUtilization)} busy, row hits ${pct(m.rowHitRate)}`, `Service time mean ${num(m.serviceMean)} ns, p99 ${num(m.serviceP99)} ns`];
    if (m.power) lines.push(`Power ${num(m.power.powerMw)} mW`);
    if (m.rejected) lines.push(`${num(m.rejected)} accesses rejected${m.firstRejection ? `: ${m.firstRejection}` : ''}`);
    out.memories[base] = { tag: `${num(m.bandwidthMBps)} MB/s · ${pct(m.dataBusUtilization)}`, title: lines.join('\n'), level: level(m.dataBusUtilization) };
  }
  for (const c of sum.caches) {
    const base = baseOf(c.name);
    if (base) out.caches[base] = { tag: `hits ${pct(c.hitRate)}`, title: `${c.label}: ${pct(c.hitRate)} of the lines asked for were in the cache; asked ${num(c.bandwidthMBps)} MB/s, passed on ${num(c.bandwidthBehindMBps)} MB/s` };
  }
  for (const x of sum.translations) {
    const base = baseOf(x.name);
    if (base) out.translations[base] = { tag: `TLB ${pct(x.hitRate)}`, title: `${x.label}: ${pct(x.hitRate)} of the accesses found their page in the TLB; ${num(x.walks)} page table walks, an access spends ${num(x.waitMean)} ns here on average` };
  }
  const asking = sum.initiators.filter((g) => g.check === 'pass' || g.check === 'fail').length;
  out.text = sum.verdict === 'fail' ? `${sum.failed.length} of ${asking} masters ${sum.failed.length === 1 ? 'does' : 'do'} not get what ${sum.failed.length === 1 ? 'it needs' : 'they need'}: ${sum.failed.join(', ')}`
    : sum.verdict === 'pass' ? `all ${asking} masters get what they need` : 'no master asks for anything';
  return out;
}

/** Where Run Performance Experiment writes a platform's statistics. */
function resultFile(platformFile) {
  return path.join(path.dirname(platformFile), 'perf-results', `${path.basename(platformFile, SUFFIX)}.perf.json`);
}

/**
 * The last run of a platform, when there is one: { file, stats, created (Date), stale } or null.
 * stale: the platform file was saved after the run.
 */
function latest(platformFile) {
  const file = resultFile(platformFile);
  try {
    const st = fs.statSync(file);
    const stats = perf.parseStats(fs.readFileSync(file, 'utf8'));
    let stale = false;
    try { stale = fs.statSync(platformFile).mtimeMs > st.mtimeMs + 1000; } catch (e) { /* no platform file to compare with */ }
    return { file, stats, created: st.mtime, stale };
  } catch (e) {
    return null;
  }
}

/**
 * The results of a platform that can be laid over its diagram: its last experiment, then every run of its
 * newest sweeps (those whose results.json names the platform; at most `sweeps` of them, newest first).
 * Returns [{ id, label, file }]; id is 'last' or the run's file relative to perf-results.
 */
function choices(platformFile, sweeps = 2) {
  const out = [];
  const dir = path.join(path.dirname(platformFile), 'perf-results');
  if (fs.existsSync(resultFile(platformFile))) out.push({ id: 'last', label: 'the last experiment', file: resultFile(platformFile) });
  let found = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name, 'results.json');
      let st;
      try { st = fs.statSync(file); } catch (e) { continue; }
      let j;
      try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { continue; }
      if (!j || j.format !== 'vp-perf-sweep' || j.platform !== path.basename(platformFile)) continue;
      found.push({ name, mtime: st.mtimeMs, runs: (j.runs || []).filter((r) => r.ok) });
    }
  } catch (e) { /* no results folder */ }
  found = found.sort((a, b) => b.mtime - a.mtime).slice(0, sweeps);
  for (const f of found) for (const r of f.runs) out.push({ id: `${f.name}/${r.file || `run-${r.index}.json`}`, label: `${f.name}: ${r.label}`, file: path.join(dir, f.name, r.file || `run-${r.index}.json`) });
  return out;
}

/** One of choices() by its id (or the first when the id is not there): { id, label, file, stats, created, stale } or null. */
function pick(platformFile, id) {
  const all = choices(platformFile);
  const c = all.find((x) => x.id === id) || all[0];
  if (!c) return null;
  try {
    const st = fs.statSync(c.file);
    const stats = perf.parseStats(fs.readFileSync(c.file, 'utf8'));
    let stale = false;
    try { stale = fs.statSync(platformFile).mtimeMs > st.mtimeMs + 1000; } catch (e) { /* no platform file to compare with */ }
    return Object.assign({}, c, { stats, created: st.mtime, stale, choices: all.map((x) => ({ id: x.id, label: x.label })) });
  } catch (e) {
    return null;
  }
}

module.exports = { level, overlay, resultFile, latest, choices, pick };

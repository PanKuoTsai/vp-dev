'use strict';
// The history of a platform's performance runs: after every run its key
// figures, whether every master got what it needs, and the platform as it was
// are added to a file next to the platform. Read back, it shows how the
// figures moved from run to run and which change to the platform moved them.
// No VS Code dependency.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const perf = require('./perf');
const perfbaseline = require('./perfbaseline');
const platformdiff = require('./platformdiff');
const perfsvg = require('./perfsvg');

const SUFFIX = '.perf-history.jsonl';
const fileFor = (platformFile) => path.join(path.dirname(platformFile), `${path.basename(platformFile, '.platform.json')}${SUFFIX}`);

/** What of a platform a history keeps to tell later what changed: each module's type, parameters and ports. */
function snapshot(doc, modulesOf) {
  const out = {};
  for (const [name, m] of Object.entries(modulesOf(doc))) {
    if (m.type === 'perf_stats') continue;
    out[name] = { type: m.type, params: m.params || {}, ports: m.ports || {} };
  }
  return out;
}

/** One entry of a history: { time, note?, verdict, failed, hash (of the platform's modules), modules, metrics }. */
function entry(stats, doc, modulesOf, opts = {}) {
  const modules = snapshot(doc, modulesOf);
  const v = perf.verdict(stats);
  return {
    time: opts.time || new Date().toISOString().replace(/\..*/, 'Z'), note: opts.note || undefined, verdict: v.result, failed: v.failed,
    hash: crypto.createHash('sha1').update(JSON.stringify(modules)).digest('hex').slice(0, 12), modules, metrics: perfbaseline.figures(stats),
  };
}

/** A history file's entries, oldest first; lines that are not entries are left out. [] when there is no file. */
function read(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const e = JSON.parse(line); if (e && e.metrics && e.time) out.push(e); } catch (e) { /* not an entry */ }
  }
  return out;
}

/**
 * Add a run to a platform's history. A run of the same platform (nothing changed) with the same figures as the last
 * entry is not added again, unless it has a note. Returns { added, entries (how many the history has), file }.
 */
function record(platformFile, stats, doc, modulesOf, opts = {}) {
  const file = fileFor(platformFile);
  const all = read(file);
  const e = entry(stats, doc, modulesOf, opts);
  const last = all[all.length - 1];
  if (last && !e.note && last.hash === e.hash && JSON.stringify(last.metrics) === JSON.stringify(e.metrics) && last.verdict === e.verdict) return { added: false, entries: all.length, file };
  fs.appendFileSync(file, JSON.stringify(e) + '\n');
  return { added: true, entries: all.length + 1, file };
}

const num = (v) => (typeof v === 'number' && isFinite(v) ? perf.fmt(v) : '–');

/**
 * What the entries say. Returns { rows: [{ n, time, note, verdict, failed, changed (what differs in the platform from
 *   the entry before: text, '' when nothing, 'first run' for the first), moved: [{ metric, from, to, percent }] (the
 *   figures that moved by 2% or more since the entry before, largest first) }], metrics: [names, those of the last entry],
 *   series: { metric: [value or undefined, for every entry] } }.
 */
function analyze(entries) {
  const rows = [];
  entries.forEach((e, i) => {
    const prev = entries[i - 1];
    let changed = i ? '' : 'first run';
    if (prev && prev.hash !== e.hash) {
      const d = platformdiff.diff({ modules: prev.modules || {} }, { modules: e.modules || {} }, (doc) => doc.modules);
      const parts = [];
      for (const c of d.changed.slice(0, 4)) {
        const what = c.params.map((p) => `${p.name} ${p.a === undefined ? '–' : typeof p.a === 'string' ? p.a : JSON.stringify(p.a)} → ${p.b === undefined ? '–' : typeof p.b === 'string' ? p.b : JSON.stringify(p.b)}`).concat(c.ports.map((p) => `${p.name} ${p.what}`));
        parts.push(`${c.name}: ${what.slice(0, 3).join(', ')}${what.length > 3 ? ', …' : ''}`);
      }
      if (d.changed.length > 4) parts.push(`${d.changed.length - 4} more modules`);
      if (d.onlyB.length) parts.push(`added ${d.onlyB.map((x) => x.name).join(', ')}`);
      if (d.onlyA.length) parts.push(`removed ${d.onlyA.map((x) => x.name).join(', ')}`);
      changed = parts.join('; ') || 'the platform changed';
    }
    const moved = [];
    if (prev) {
      for (const [m, v] of Object.entries(e.metrics)) {
        const b = prev.metrics[m];
        if (typeof b !== 'number' || typeof v !== 'number' || b === 0) continue;
        const pc = (v - b) / Math.abs(b) * 100;
        if (Math.abs(pc) >= 2) moved.push({ metric: m, from: b, to: v, percent: pc });
      }
      moved.sort((x, y) => Math.abs(y.percent) - Math.abs(x.percent));
    }
    rows.push({ n: i + 1, time: e.time, note: e.note || '', verdict: e.verdict, failed: e.failed || [], changed, moved });
  });
  const last = entries[entries.length - 1];
  const metrics = last ? Object.keys(last.metrics) : [];
  const series = {};
  for (const m of metrics) series[m] = entries.map((e) => (typeof e.metrics[m] === 'number' ? e.metrics[m] : undefined));
  return { rows, metrics, series };
}

const short = (m) => m.replace(/^initiators\./, '').replace(/\.bandwidthMBps$/, ' MB/s').replace(/\.latencyNs\.p99$/, ' latency p99').replace(/\.latencyNs\.mean$/, ' latency mean');

/**
 * The history as Markdown and its charts. opts: name, last (how many of the newest entries; default 30).
 * Returns { md, images: { file: svg } } (the charts: the masters' bandwidth and their latency p99 over the runs).
 */
function report(entries, opts = {}) {
  const keep = entries.slice(-(opts.last || 30));
  const first = entries.length - keep.length;
  const a = analyze(entries);
  const rows = a.rows.slice(first);
  const out = [`# Performance history${opts.name ? `: ${opts.name}` : ''}`, ''];
  if (!entries.length) { out.push('No run of this platform has been recorded yet: run a performance experiment.'); return { md: out.join('\n') + '\n', images: {} }; }
  const lastRow = rows[rows.length - 1];
  out.push(`${entries.length} runs from ${entries[0].time} to ${entries[entries.length - 1].time}${first ? `; the last ${keep.length} are shown` : ''}. The last one: ${lastRow.verdict === 'fail' ? `**${lastRow.failed.join(', ')} ${lastRow.failed.length === 1 ? 'does' : 'do'} not get what ${lastRow.failed.length === 1 ? 'it needs' : 'they need'}**` : lastRow.verdict === 'pass' ? 'every master gets what it needs' : 'no master asks for anything'}.`, '');
  const images = {};
  const xs = rows.map((r) => r.n);
  const chart = (suffix, title, file) => {
    const names = a.metrics.filter((m) => m.startsWith('initiators.') && m.endsWith(suffix)).slice(0, perfsvg.SERIES.length);
    if (!names.length || rows.length < 2) return;
    images[file] = perfsvg.lines(xs, names.map((m) => ({ name: short(m).replace(/ MB\/s$| latency p99$/, ''), values: a.series[m].slice(first) })), { title, xLabel: 'run' });
    out.push(`![${title}](${file})`, '');
  };
  const stem = opts.prefix || 'history';
  chart('.bandwidthMBps', 'What each master got, MB/s', `${stem}-bandwidth.svg`);
  chart('.latencyNs.p99', 'Latency p99 of each master, ns', `${stem}-latency.svg`);
  out.push('## The runs', '', '| Run | When | Result | What changed in the platform | What moved (2% or more) | Note |', '|---:|---|---|---|---|---|');
  for (const r of rows) {
    const moved = r.moved.slice(0, 3).map((m) => `${short(m.metric)} ${num(m.from)} → ${num(m.to)} (${m.percent > 0 ? '+' : ''}${m.percent.toFixed(Math.abs(m.percent) >= 10 ? 0 : 1)}%)`).join('; ') + (r.moved.length > 3 ? `; and ${r.moved.length - 3} more` : '');
    out.push(`| ${r.n} | ${r.time.replace('T', ' ').replace('Z', '')} | ${r.verdict === 'fail' ? `**FAIL** ${r.failed.join(', ')}` : r.verdict === 'pass' ? 'PASS' : '–'} | ${r.changed.replace(/\|/g, '/')} | ${moved.replace(/\|/g, '/')} | ${String(r.note).replace(/\|/g, '/')} |`);
  }
  const bw = a.metrics.filter((m) => m.startsWith('initiators.') && m.endsWith('.bandwidthMBps'));
  if (bw.length) {
    out.push('', '## Bandwidth of each master, MB/s', '', `| Run | ${bw.map((m) => short(m).replace(/ MB\/s$/, '')).join(' | ')} |`, `|---:|${bw.map(() => '---:').join('|')}|`);
    for (const r of rows) out.push(`| ${r.n} | ${bw.map((m) => num(a.series[m][r.n - 1])).join(' | ')} |`);
  }
  out.push('', 'A run is recorded when the platform or its figures differ from the run before. Times are UTC.');
  return { md: out.join('\n') + '\n', images };
}

module.exports = { SUFFIX, fileFor, snapshot, entry, read, record, analyze, report };

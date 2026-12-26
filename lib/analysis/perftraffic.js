'use strict';
// Recorded software traffic in an architecture model: the memory traffic of
// guest software (a .memtraffic recording, or a replay file made from one, or
// from a bus trace) takes the place of one master's assumed traffic, the
// platform is run both ways, and the two are compared. It joins the platform
// that runs software to the one that models the buses and the memory.
// No VS Code dependency.

const fs = require('fs');
const path = require('path');
const memtraffic = require('./memtraffic');

const num = (v) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? BigInt(v) : typeof v === 'string' && /^(0x[0-9a-f]+|\d+)$/i.test(v.trim()) ? BigInt(v.trim()) : null);

/** The masters of a platform that could carry recorded traffic: [{ name, address, size (BigInt or null), rateMBps, durationNs, description }]. */
function masters(doc, modulesOf) {
  const out = [];
  for (const [name, m] of Object.entries(modulesOf(doc))) {
    if (m.type !== 'traffic_gen') continue;
    const p = m.params || {};
    out.push({ name, address: num(p.address), size: num(p.size), rateMBps: typeof p.rate_mbps === 'number' ? p.rate_mbps : null,
      durationNs: typeof p.duration_ns === 'number' && p.duration_ns > 0 ? p.duration_ns : null, description: m.description || '' });
  }
  return out;
}

/** The master to offer first: one called cpu…, else the one with no rate of its own, else the first. */
function likelyMaster(list) {
  return list.find((m) => /cpu/i.test(m.name)) || list.find((m) => m.rateMBps === null) || list[0] || null;
}

/** What a replay file (time_ns,R|W,address,length) holds: { lines, reads, writes, bytes, spanNs, mbps }. */
function replayFigures(text) {
  let lines = 0;
  let reads = 0;
  let bytes = 0;
  let first = Infinity;
  let last = -Infinity;
  for (const l of String(text).split('\n')) {
    if (!l || l[0] === '#') continue;
    const c = l.split(',');
    const t = Number(c[0]);
    const len = Number(c[3]);
    if (c.length < 4 || !isFinite(t) || !(len > 0)) continue;
    lines++;
    if (c[1].trim().toUpperCase() === 'R') reads++;
    bytes += len;
    if (t < first) first = t;
    if (t > last) last = t;
  }
  const spanNs = lines ? last - first : 0;
  return { lines, reads, writes: lines - reads, bytes, spanNs, mbps: spanNs > 0 ? bytes / (spanNs / 1e9) / 1e6 : 0 };
}

/**
 * A replay file's text with only windowNs of it kept, its times counted from the start of that part:
 * at 'busiest' the part that holds the most bytes (what the buses and the memory must stand), at 'start' the first.
 * Returns { text, fromNs (where the part begins in the whole) }.
 */
function cut(text, windowNs, at = 'busiest') {
  const head = [];
  const rows = [];
  for (const l of String(text).split('\n')) {
    if (!l) continue;
    if (l[0] === '#') { head.push(l); continue; }
    const c = l.split(',');
    const t = Number(c[0]);
    if (c.length < 4 || !isFinite(t)) continue;
    rows.push({ t, len: Number(c[3]) || 0, rest: l.slice(l.indexOf(',')) });
  }
  rows.sort((x, y) => x.t - y.t);
  let lo = 0;
  let hi = rows.length;
  if (rows.length && at === 'busiest') {
    // The window of this length with the most bytes: two indices moving forward.
    let best = -1;
    let sum = 0;
    let j = 0;
    for (let i = 0; i < rows.length; i++) {
      while (j < rows.length && rows[j].t - rows[i].t <= windowNs) sum += rows[j++].len;
      if (sum > best) { best = sum; lo = i; hi = j; }
      sum -= rows[i].len;
    }
  } else if (rows.length) {
    hi = rows.findIndex((r) => r.t - rows[0].t > windowNs);
    if (hi < 0) hi = rows.length;
  }
  const t0 = rows.length ? rows[lo].t : 0;
  const out = head.concat(rows.slice(lo, hi).map((r) => `${(r.t - t0).toFixed(1)}${r.rest}`));
  return { text: out.join('\n') + '\n', fromNs: rows.length ? t0 - rows[0].t : 0 };
}

/**
 * The replay file for a master, made from a recording or taken from a replay file.
 * opts: file (.memtraffic, or a replay .csv), master (one of masters()), others (the other masters, for the window),
 *   mips (for a recording; default 1000), windowNs (how much of it to use; default: the longest duration_ns of the
 *   other masters, when all of them have one; 0: all of it), at ('busiest', the default: the part of that length
 *   with the most traffic; 'start': the first part).
 * A recording's addresses go to the master's own range (its address, wrapped at its size) when the platform gives
 * one; a replay file's are taken as they are.
 * Returns { text, figures (replayFigures), whole (the same before the window was applied), windowNs, kind
 *   ('recording' | 'replay'), note }. Throws when nothing is left.
 */
function prepare(opts) {
  const { file, master } = opts;
  const others = opts.others || [];
  let windowNs = opts.windowNs;
  if (windowNs === undefined) windowNs = others.length && others.every((m) => m.durationNs) ? Math.max(...others.map((m) => m.durationNs)) : 0;
  let text;
  let whole;
  let kind;
  if (/\.memtraffic$/i.test(file)) {
    kind = 'recording';
    const trace = memtraffic.parse(fs.readFileSync(file));
    if (!trace.count) throw new Error('the recording is empty: nothing reached the memory while it recorded');
    const base = { mips: opts.mips || 1000, title: path.basename(file) };
    if (master.address !== null) { base.base = `0x${master.address.toString(16)}`; if (master.size) base.span = `0x${master.size.toString(16)}`; }
    const all = memtraffic.toReplay(trace, base);
    whole = { lines: all.lines, reads: all.reads, writes: all.writes, bytes: all.bytes, spanNs: all.spanNs, mbps: all.mbps };
    text = all.text;
  } else {
    kind = 'replay';
    const raw = fs.readFileSync(file, 'utf8');
    whole = replayFigures(raw);
    if (!whole.lines) throw new Error(`${path.basename(file)} has no accesses (lines of time_ns,R|W,address,length)`);
    text = raw;
  }
  let fromNs = 0;
  if (windowNs > 0 && whole.spanNs > windowNs) { const part = cut(text, windowNs, opts.at === 'start' ? 'start' : 'busiest'); text = part.text; fromNs = part.fromNs; }
  const figures = replayFigures(text);
  if (!figures.lines) throw new Error('nothing of the traffic is left in the time the other masters run');
  const used = whole.spanNs > 0 ? Math.min(1, figures.spanNs / whole.spanNs) : 1;
  const note = figures.lines < whole.lines
    ? `${opts.at === 'start' ? 'The first' : 'The busiest'} ${(figures.spanNs / 1000).toFixed(0)} µs of its ${(whole.spanNs / 1000).toFixed(0)} µs are used (${used < 0.01 ? 'under 1' : Math.round(used * 100)}%${opts.at === 'start' ? '' : `, from ${(fromNs / 1000).toFixed(0)} µs on`}): as long as the other masters run. Over all of it the traffic is ${Math.round(whole.mbps).toLocaleString('en-US')} MB/s on average.`
    : `All of it is used: ${(whole.spanNs / 1000).toFixed(0)} µs.`;
  return { text, figures, whole, windowNs, fromNs, kind, note };
}

/** The overrides that give the master the replay file: the file, and no requirement of a rate (the recording is what it is). */
function overrides(masterName, replayFile) {
  return [{ instance: masterName, param: 'replay', value: replayFile }, { instance: masterName, param: 'min_required_mbps', value: 0 }];
}

const n0 = (v) => Math.round(v).toLocaleString('en-US');

/**
 * The lines that open the comparison: what was assumed for the master and what the recording holds.
 * master: of masters(); prepared: prepare()'s; got: { assumed, recorded } the master's MB/s in the two runs.
 */
function preface(master, prepared, file, got = {}) {
  const f = prepared.figures;
  const out = ['## The traffic', ''];
  out.push(`\`${master.name}\` as the platform has it: ${master.rateMBps === null ? 'as fast as it can' : `${n0(master.rateMBps)} MB/s`}${got.assumed !== undefined ? `; it got ${n0(got.assumed)} MB/s` : ''}.`, '');
  out.push(`\`${master.name}\` with \`${path.basename(file)}\`: ${n0(f.lines)} accesses (${n0(f.reads)} reads, ${n0(f.writes)} writes), ${n0(f.mbps)} MB/s on average over ${(f.spanNs / 1000).toFixed(0)} µs${got.recorded !== undefined ? `; it got ${n0(got.recorded)} MB/s` : ''}. ${prepared.note}`, '');
  if (master.rateMBps !== null && f.mbps > 0) {
    const r = f.mbps / master.rateMBps;
    out.push(r < 0.5 ? `The recorded traffic is ${(1 / r).toFixed(1)} times lighter than what was assumed: the assumption is on the safe side for the other masters.`
      : r > 1.5 ? `The recorded traffic is ${r.toFixed(1)} times heavier than what was assumed: results with the assumption are too kind to the other masters.`
        : 'The recorded traffic is about as heavy as what was assumed on average; its bursts are what differs.', '');
  }
  return out.join('\n');
}

module.exports = { masters, likelyMaster, replayFigures, cut, prepare, overrides, preface };

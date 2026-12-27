'use strict';
// Architecture exploration (performance experiments) with QBox's perf models
// (traffic_gen, at_bus, dram_ctrl, perf_stats; library perf.so, from the VP
// Studio branch of QBox): run a platform once or over a parameter sweep,
// read the statistics the models write (format "vp-perf-stats"), pick metrics,
// check limits for CI. Shared by the extension and vp-run. No VS Code dependency.

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const core = require('../platform/core');
const qos = require('./qos');

const LIBRARY = 'perf';
const TYPES = ['traffic_gen', 'at_bus', 'at_cache', 'at_smmu', 'dram_ctrl', 'dramsys_ctrl', 'perf_stats'];
/** The DRAM models: dram_ctrl (in perf.so), dramsys_ctrl (DRAMSys, a library of its own). */
const MEMORY_TYPES = ['dram_ctrl', 'dramsys_ctrl'];
/** Types in a library QBox builds only when asked: the library and how to get it. */
const OPTIONAL_LIBRARIES = {
  dramsys_ctrl: { library: 'dramsys_ctrl', how: 'configure QBox with -DENABLE_DRAMSYS=ON (cmake -B build -DENABLE_DRAMSYS=ON) and build it' },
};
const SWEEP_SUFFIX = '.perfsweep.json';
const STATS_FORMAT = 'vp-perf-stats';

/** True when the platform has a perf model (it can be run as an experiment). */
function isPerfPlatform(doc) {
  return Object.values(core.modulesOf(doc)).some((m) => m && TYPES.includes(m.type));
}

/**
 * The optional model libraries the platform needs that QBox's build folder
 * does not have: [{ type, library, text }].
 */
function missingLibraries(doc, buildDir, exists = fs.existsSync) {
  const out = [];
  for (const m of Object.values(core.modulesOf(doc))) {
    const o = m && OPTIONAL_LIBRARIES[m.type];
    if (!o || out.some((x) => x.type === m.type)) continue;
    if (!exists(path.join(buildDir, `${o.library}.so`))) out.push({ type: m.type, library: o.library, text: `${buildDir} has no ${o.library}.so, which the type ${m.type} needs: ${o.how}` });
  }
  return out;
}

/** Instance name of the platform's perf_stats module, or null. */
function statsInstance(doc) {
  const e = Object.entries(core.modulesOf(doc)).find(([, m]) => m && m.type === 'perf_stats');
  return e ? e[0] : null;
}

/** Statistics from the text of a stats file; throws when it is not one. */
function parseStats(text) {
  const s = JSON.parse(text);
  if (!s || s.format !== STATS_FORMAT) throw new Error('not a VP Studio perf statistics file');
  for (const k of ['initiators', 'buses', 'memories']) if (!Array.isArray(s[k])) s[k] = [];
  // The power a memory model worked out (dramsys_ctrl 1.1.0, DRAMPower), as plain numbers of the memory
  // so that they are metrics like the others: memories.<name>.powerMw, .energyUj, .energyPerBitPj.
  for (const m of s.memories) {
    const w = memoryPower(m);
    if (!w) continue;
    m.powerMw = w.mW;
    m.energyUj = w.energyUj;
    if (w.pJPerBit !== null) m.energyPerBitPj = w.pJPerBit;
  }
  return s;
}

/**
 * The power of a memory, from its model's detail: { mW (average over the simulated time), energyUj,
 * coreUj, interfaceUj, pJPerBit (energy for each bit moved; null when nothing moved), toggling }, or null
 * when the model gives none (dram_ctrl, or dramsys_ctrl with power: false).
 */
function memoryPower(m) {
  const w = m && m.detail && typeof m.detail === 'object' ? m.detail.power : null;
  if (!w || !Number.isFinite(w.averagePowerW) || !Number.isFinite(w.totalEnergyJ)) return null;
  const bits = 8 * (m.bytes || 0);
  return {
    mW: w.averagePowerW * 1e3, energyUj: w.totalEnergyJ * 1e6,
    coreUj: Number.isFinite(w.coreEnergyJ) ? w.coreEnergyJ * 1e6 : null, interfaceUj: Number.isFinite(w.interfaceEnergyJ) ? w.interfaceEnergyJ * 1e6 : null,
    pJPerBit: bits > 0 ? w.totalEnergyJ * 1e12 / bits : null, toggling: Number.isFinite(w.dataToggling) ? w.dataToggling : null,
  };
}

/** The power of all memories together: { mW, energyUj, pJPerBit, memories (how many gave one) }, or null. */
function totalPower(stats) {
  const ws = (stats.memories || []).map((m) => [m, memoryPower(m)]).filter(([, w]) => w);
  if (!ws.length) return null;
  const mW = ws.reduce((a, [, w]) => a + w.mW, 0);
  const uj = ws.reduce((a, [, w]) => a + w.energyUj, 0);
  const bits = ws.reduce((a, [m]) => a + 8 * (m.bytes || 0), 0);
  return { mW, energyUj: uj, pJPerBit: bits > 0 ? uj * 1e6 / bits : null, memories: ws.length };
}

const SECTIONS = { initiators: 'initiators', initiator: 'initiators', buses: 'buses', bus: 'buses', memories: 'memories', memory: 'memories', caches: 'caches', cache: 'caches', translations: 'translations', translation: 'translations' };
const lastPart = (n) => String(n).split('.').pop();

/** The entry of a section that a name means: its label, its full name or its last part. */
function entry(stats, section, name) {
  const list = stats[SECTIONS[section]] || [];
  return list.find((e) => e.label === name) || list.find((e) => e.name === name) || list.find((e) => lastPart(e.name) === name) ||
    list.find((e) => e.name.endsWith('.' + name));
}

/**
 * A number from the statistics. path: "<section>.<name>.<field>[.<field>…]",
 * section initiators|buses|memories (or initiator|bus|memory), name the label
 * or module name, e.g. "initiators.gen_cpu.latencyNs.p99",
 * "memories.dram.rowHitRate", "buses.bus.waitNs.gen_cpu.p99". Also "simTimeNs".
 * Returns undefined when it is not there.
 */
function metric(stats, p) {
  if (p === 'simTimeNs') return stats.simTimeNs;
  const parts = String(p).split('.');
  if (parts.length < 3 || !SECTIONS[parts[0]]) return undefined;
  // A module name may hold dots (a subsystem): try the longest name first.
  for (let k = parts.length - 1; k >= 2; k--) {
    const e = entry(stats, parts[0], parts.slice(1, k).join('.'));
    if (!e) continue;
    let v = e;
    for (const f of parts.slice(k)) v = v === undefined || v === null ? undefined : v[f];
    if (typeof v === 'number') return v;
  }
  return undefined;
}

/** Every metric path with a number in these statistics (for pickers). */
function listMetrics(stats) {
  const out = [];
  const walk = (prefix, v, depth) => {
    if (typeof v === 'number') { out.push(prefix); return; }
    if (!v || typeof v !== 'object' || Array.isArray(v) || depth > 3) return;
    for (const [k, x] of Object.entries(v)) if (k !== 'histogram' && k !== 'name' && k !== 'label') walk(`${prefix}.${k}`, x, depth + 1);
  };
  for (const sec of ['initiators', 'buses', 'memories', 'caches', 'translations']) {
    for (const e of stats[sec] || []) walk(`${sec}.${e.label || lastPart(e.name)}`, e, 0);
  }
  return out;
}

/**
 * Initiators whose accesses failed (perf 1.2.0 counts them apart): a message
 * for each, or [] when every access was answered.
 */
function failures(stats) {
  return (stats.initiators || []).filter((g) => g.errors > 0).map((g) =>
    `${g.label || lastPart(g.name)}: ${g.errors} of ${g.errors + g.reads + g.writes} accesses failed (${g.firstError || 'error response'})`);
}

/**
 * How every master did against what it needs (perf 1.4.0: min_required_mbps or rate_mbps, max_latency_ns,
 * buffer_bytes): { result: 'pass' | 'fail' | 'none', masters: [{ label, result, reasons }], failed: [labels] }.
 * 'none': no master asks for anything, or the statistics are older.
 */
function verdict(stats) {
  const masters = (stats.initiators || []).map((g) => ({
    label: g.label || lastPart(g.name), result: (g.check && g.check.result) || 'none', reasons: (g.check && g.check.reasons) || [],
  }));
  const failed = masters.filter((m) => m.result === 'fail').map((m) => m.label);
  return { result: failed.length ? 'fail' : masters.some((m) => m.result === 'pass') ? 'pass' : 'none', masters, failed };
}

/** verdict() as lines for a console: one per master that asks for something, then the count. */
function verdictLines(stats) {
  const v = verdict(stats);
  if (v.result === 'none') return [];
  const asked = v.masters.filter((m) => m.result !== 'none');
  // With perf 1.7.0 a master that fails also says where its accesses' time goes.
  const why = new Map(attribution(stats).map((a) => [a.label, a.text]));
  // A late chain is explained by its stages, not by where one access spends its time (the lines read "<label> <text>").
  for (const [label, text] of jobBlame(stats)) why.set(label, `is late. ${text}`);
  return asked.flatMap((m) => (m.result === 'fail' ? [`FAIL ${m.label}: ${m.reasons.join('; ')}`].concat(why.has(m.label) ? [`     ${m.label} ${why.get(m.label)}`] : []) : [`PASS ${m.label}`]))
    .concat(v.failed.length ? `${v.failed.length} of ${asked.length} masters do not get what they need` : `all ${asked.length} masters get what they need`);
}

/**
 * For each master whose jobs come late (perf 1.9.0): which stage of its chain
 * holds it up. Map label -> text. The stages are the master itself and
 * everything its jobs wait for (after), back to the masters released by a
 * period; the one named is the stage with the most jobs waiting, or else the
 * one whose jobs take longest.
 */
function jobBlame(stats) {
  const gens = new Map((stats.initiators || []).filter((g) => g.jobs).map((g) => [g.label || lastPart(g.name), g]));
  const out = new Map();
  for (const [label, g] of gens) {
    if (!(g.jobs.late > 0 || g.jobs.chainLate > 0)) continue;
    const stages = [];
    const walk = (name) => {
      const x = gens.get(name);
      if (!x || stages.some((st) => st.label === name)) return;
      for (const up of x.jobs.after || []) walk(up);
      stages.push({ label: name, max: x.jobs.timeNs.max || 0, backlog: x.jobs.maxBacklog || 0 });
    };
    walk(label);
    const worst = stages.reduce((a, b) => (b.backlog > a.backlog || (b.backlog === a.backlog && b.max > a.max) ? b : a));
    const list = stages.map((st) => `${st.label} up to ${nsText(st.max)}${st.backlog ? ` (${st.backlog} waiting)` : ''}`).join(', ');
    out.set(label, stages.length > 1
      ? `Its chain, a job from release to done: ${list}. ${worst.label === label ? 'It is its own jobs that take too long' : `It is held up by ${worst.label}`}${worst.backlog ? `, which does not keep up: ${worst.backlog} jobs stood waiting behind the one it worked on` : ''}.`
      : `A job takes up to ${nsText(worst.max)}${worst.backlog ? `, and ${worst.backlog} stood waiting behind the one being worked on: the master does not keep up with its period` : ''}.`);
  }
  return out;
}

/** The parts of an access's time (perf 1.7.0), in the order they are shown; keys as in the statistics' timeNs. */
const STAGES = [
  ['lag', 'Waiting to issue'], ['limit', 'Bandwidth limit'], ['arbitration', 'Waiting for a grant'], ['backpressure', 'Target not ready'],
  ['translation', 'Address translation'], ['target', 'In the memory'], ['response', 'Response channel'], ['transfer', 'On the buses'], ['other', 'Other']];
const nsText = (v) => (v >= 1000 ? (v / 1000).toFixed(v >= 100000 ? 0 : 1) + ' µs' : (v >= 100 ? Math.round(v) : Math.round(v * 10) / 10) + ' ns');

/**
 * Where the accesses of each master spend their time, and in a sentence what holds the master up
 * (perf 1.7.0: the initiators' and the buses' masters' timeNs). One entry per master that has the numbers:
 * { label, total, inFlight, stages: [{ key, name, ns, share }], top, bus: { <stage>: bus name }, text }.
 * lag is the wait before the generator could issue (its max_outstanding was full); the rest is in flight.
 */
function attribution(stats) {
  const out = [];
  for (const g of stats.initiators || []) {
    const t = g.timeNs;
    if (!t || !(t.total > 0)) continue;
    const label = g.label || lastPart(g.name);
    const stages = STAGES.map(([key, name]) => ({ key, name, ns: t[key] || 0, share: (t[key] || 0) / t.total }));
    // The bus where most of each kind of waiting happens, and for a grant who else is busy there.
    const bus = {}, rivals = {};
    for (const key of ['limit', 'arbitration', 'backpressure', 'target', 'response']) {
      let best = null;
      for (const b of stats.buses || []) {
        const m = (b.masters || {})[label];
        const v = m && m.timeNs ? m.timeNs[key] || 0 : 0;
        if (v > 0 && (!best || v > best.v)) best = { v, b };
      }
      if (!best) continue;
      bus[key] = lastPart(best.b.name);
      rivals[key] = Object.entries(best.b.masters).filter(([who]) => who !== label).map(([who, m]) => ({ who, mbps: m.bandwidthMBps || 0 }))
        .sort((a, b) => b.mbps - a.mbps).slice(0, 3).filter((r) => r.mbps > 0);
    }
    const on = (key) => (bus[key] ? ' on ' + bus[key] : '');
    // The translation this master's accesses go through (perf 1.12.0), for the sentence.
    const xs = (stats.translations || []).filter((x) => x.masters && x.masters[label]).sort((a, b) => b.misses - a.misses)[0];
    const xl = xs ? { label: lastPart(xs.name), hitRate: xs.hitRate || 0, walkMean: xs.walkNs ? xs.walkNs.mean : 0, waitMean: xs.waitNs ? xs.waitNs.mean : 0 } : null;
    const phrase = (key) => ({
      limit: 'held back by its bandwidth limit (max_mbps)' + on('limit'),
      arbitration: 'waiting for a grant' + on('arbitration')
        + (rivals.arbitration && rivals.arbitration.length ? ' (busiest there: ' + rivals.arbitration.map((r) => `${r.who} ${Math.round(r.mbps)} MB/s`).join(', ') + ')' : ''),
      backpressure: 'waiting' + on('backpressure') + ' for the target to take the request',
      target: 'in the memory' + (bus.target ? ' behind ' + bus.target : '') + ' (its queue and the access itself)',
      response: 'waiting for the response channel' + (bus.response ? ' of ' + bus.response : ''),
      translation: 'in the address translation'
        + (xl ? ` (${xl.label}: ${Math.round(xl.hitRate * 100)}% of its pages are in the TLB; a page table walk takes ${nsText(xl.walkMean)}, and an access spends ${nsText(xl.waitMean)} there on average)` : ' (its lookup, and the page table walk on a miss)'),
      transfer: 'the transfer over the buses itself',
      other: 'not accounted for by a bus'
    })[key];
    const inFlight = Math.max(0, t.total - (t.lag || 0));
    const flying = stages.filter((s) => s.key !== 'lag').sort((a, b) => b.ns - a.ns)[0];
    const top = stages.slice().sort((a, b) => b.ns - a.ns)[0];
    const pct = (v, of) => Math.round(100 * v / (of || 1)) + '%';
    const text = top.key === 'lag'
      ? `waits ${nsText(t.lag)} before it can issue an access: every place of its max_outstanding is taken, because an access in flight takes ${nsText(inFlight)}, ${pct(flying.ns, inFlight)} of it ${phrase(flying.key)}`
      : `${pct(top.ns, t.total)} of an access's ${nsText(t.total)} is ${phrase(top.key)}`
        // No wait to issue: it already sends as fast as its accesses come back.
        + ((t.lag || 0) < t.total * 0.01 ? '; it gets more only if an access takes less time or more of them are in flight (max_outstanding)' : '');
    out.push({ label, total: t.total, inFlight, stages, top: top.key, bus, text });
  }
  return out;
}

const ADDRESS_HINT = 'An address error means no target answers that address: check the masters\' address and size, the targets\' ranges, and relative_addresses on a bus behind another bus.';

/**
 * What to tell the user after failures(): a memory model that refused
 * accesses says why itself (dramsys_ctrl); only otherwise, or when an address
 * error is among the failures, the advice about addresses.
 */
function failureHint(stats) {
  const refused = (stats.memories || []).filter((m) => m.rejected > 0).map((m) =>
    `${lastPart(m.name)}${m.model ? ` (${m.model})` : ''} refused ${m.rejected} ${m.rejected === 1 ? 'access' : 'accesses'}`
    + (m.firstRejection ? `, the first one the ${m.firstRejection}` : '') + '.');
  const address = (stats.initiators || []).some((g) => g.errors > 0 && /ADDRESS_ERROR/.test(g.firstError || ''));
  if (refused.length && !address) return refused.join(' ');
  return refused.concat(ADDRESS_HINT).join(' ');
}

/** From a memory's detail: { part, config, bytes, maxMBps }, or null when the model gives none of them. */
function memorySetup(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const out = {
    part: typeof detail.memspec === 'string' ? detail.memspec : '',
    config: typeof detail.config === 'string' ? detail.config.split(/[\\/]/).pop() : '',
    bytes: Number.isFinite(detail.memoryBytes) ? detail.memoryBytes : 0,
    maxMBps: Number.isFinite(detail.maxBandwidthMBps) ? detail.maxBandwidthMBps : 0,
  };
  return out.part || out.config || out.bytes || out.maxMBps ? out : null;
}

/** The headline numbers of one run, for tables. */
function summary(stats) {
  return {
    simTimeNs: stats.simTimeNs,
    complete: !!stats.complete,
    // perf 1.7.0: where each master's accesses spend their time, and what holds it up.
    attribution: attribution(stats), stages: STAGES,
    jobBlame: [...jobBlame(stats)].map(([label, text]) => ({ label, text })), // perf 1.9.0: which stage holds up a late chain
    initiators: (stats.initiators || []).map((g) => ({
      label: g.label || lastPart(g.name), name: g.name, enabled: g.enabled !== false, reads: g.reads, writes: g.writes, bytes: g.bytes, errors: g.errors || 0,
      bandwidthMBps: g.bandwidthMBps, mean: g.latencyNs.mean, p50: g.latencyNs.p50, p99: g.latencyNs.p99, max: g.latencyNs.max,
      histogram: g.latencyNs.histogram || null,
      // perf 1.4.0: what it needs, how late the generator was with its accesses (lag), and its own buffer.
      check: (g.check && g.check.result) || 'none', reasons: (g.check && g.check.reasons) || [], requiredMBps: (g.check && g.check.requiredMBps) || 0,
      maxLatencyNs: (g.check && g.check.maxLatencyNs) || 0, late: (g.check && g.check.late) || 0, buffer: (g.check && g.check.buffer) || null,
      lagP99: g.lagNs ? g.lagNs.p99 || 0 : 0, lagMax: g.lagNs ? g.lagNs.max || 0 : 0, totalMax: g.totalNs ? g.totalNs.max || 0 : 0,
      series: g.series || null, // perf 1.5.0: MB/s in each bin of the timeline
      jobs: g.jobs || null, // perf 1.9.0: a master that works in jobs (frames): how many, how long, how many late
      firstIssueNs: g.firstIssueNs || 0, lastDoneNs: g.lastDoneNs || 0,
    })),
    // perf 1.10.0: caches between masters and what is behind them: what they were asked for, and what they passed on.
    caches: (stats.caches || []).map((c) => ({
      label: lastPart(c.name), name: c.name, sizeBytes: c.sizeBytes, lineBytes: c.lineBytes, ways: c.ways, reads: c.reads, writes: c.writes,
      hits: c.hits, misses: c.misses, hitRate: c.hitRate, fills: c.fills, writebacks: c.writebacks, errors: c.errors || 0,
      bandwidthMBps: c.bandwidthMBps, bandwidthBehindMBps: c.bandwidthBehindMBps, mean: c.serviceNs ? c.serviceNs.mean : 0, p99: c.serviceNs ? c.serviceNs.p99 : 0,
      masters: Object.entries(c.masters || {}).map(([label, m]) => ({ label, hits: m.hits, misses: m.misses, hitRate: m.hitRate })),
    })),
    // perf 1.12.0: address translations (at_smmu): pages found in the TLB, page table walks and what they cost.
    translations: (stats.translations || []).map((x) => ({
      label: lastPart(x.name), name: x.name, tlbEntries: x.tlbEntries, pageBytes: x.pageBytes, walkLevels: x.walkLevels, accesses: x.accesses,
      hits: x.hits, misses: x.misses, hitRate: x.hitRate, walks: x.walks, shortWalks: x.shortWalks || 0, walkReads: x.walkReads, errors: x.errors || 0,
      walkMean: x.walkNs ? x.walkNs.mean : 0, walkP99: x.walkNs ? x.walkNs.p99 : 0, waitMean: x.waitNs ? x.waitNs.mean : 0, waitP99: x.waitNs ? x.waitNs.p99 : 0,
      walkReadMBps: x.walkReadMBps || 0,
      masters: Object.entries(x.masters || {}).map(([label, m]) => ({ label, hits: m.hits, misses: m.misses, hitRate: m.hitRate })),
    })),
    verdict: verdict(stats).result, failed: verdict(stats).failed,
    // perf 1.5.0: what the rates are measured over (warm-up and tail left out), and the bin of every series.
    window: stats.window || null, binNs: (stats.timeline && stats.timeline.binNs) || 0,
    buses: (stats.buses || []).map((b) => ({
      label: lastPart(b.name), name: b.name, requestUtilization: b.requestUtilization, responseUtilization: b.responseUtilization, waitNs: b.waitNs || {},
      // perf 1.2.0: shared or crossbar, and the use of each channel ("to <target>", "to <initiator>").
      series: b.series || null, // perf 1.5.0: the use (0..1) of each channel in each bin
      // perf 1.6.0: "axi" lists a read and a write lane for each channel; targets that share their ranges in turn.
      channelMode: b.channelMode || 'combined', interleave: b.interleave || '',
      // perf 1.11.0: responses of one master and id in the order of their requests; how accesses are cut into bursts.
      ordering: b.ordering || 'none', bursts: b.bursts || '',
      // perf 1.13.0: the bus's own clock and beat, and what crossing into it from a bus with another clock or width cost.
      clockMhz: b.clockMhz || 0, dataBytes: b.dataBytes || 0,
      bridges: Object.entries(b.bridges || {}).map(([from, x]) => ({ from: lastPart(from), clockMhz: x.clockMhz, dataBytes: x.dataBytes, accesses: x.accesses, meanNs: x.meanNs, ...(x.fifo ? { fifo: x.fifo, held: x.held || 0, fullShare: x.fullShare || 0, maxFill: x.maxFill || 0 } : {}) })),
      topology: b.topology || 'shared', channels: { request: (b.channels || {}).request || {}, response: (b.channels || {}).response || {} },
      // Per master (perf 1.1.0): bandwidth through this bus, QoS settings and their effect.
      masters: Object.entries(b.masters || {}).map(([who, m]) => ({
        label: who, qos: m.qos || '', bandwidthMBps: m.bandwidthMBps, grants: m.grants, failed: m.failed || 0, urgentGrants: m.urgentGrants, limitedGrants: m.limitedGrants,
        limitWaitNs: m.limitWaitNs, waitP99: ((b.waitNs || {})[who] || {}).p99, responseWaitP99: (m.responseWaitNs || {}).p99,
        split: m.split || 0, pieces: m.pieces || 0, orderHeld: m.orderHeld || 0, orderWaitNs: m.orderWaitNs || 0,
      })),
    })),
    memories: (stats.memories || []).map((m) => ({
      label: lastPart(m.name), name: m.name, bandwidthMBps: m.bandwidthMBps, dataBusUtilization: m.dataBusUtilization, rowHitRate: m.rowHitRate,
      rowHits: m.rowHits, rowMisses: m.rowMisses, rowConflicts: m.rowConflicts, refreshes: m.refreshes, turnarounds: m.turnarounds || 0, turnaroundNs: m.turnaroundNs || 0, groupWaits: m.groupWaits || 0, serviceMean: m.serviceNs.mean, serviceP99: m.serviceNs.p99,
      model: m.model || '', rejected: m.rejected || 0, firstRejection: m.firstRejection || '', series: m.series || null,
      // What a model with a configuration of its own ran (dramsys_ctrl): the part, the file, its size and its ceiling.
      setup: memorySetup(m.detail),
      // Energy and average power, when the model works them out (dramsys_ctrl with DRAMPower).
      power: memoryPower(m),
      // Why there is none though the model could work it out (a memory specification without currents).
      powerNote: m.detail && typeof m.detail === 'object' && typeof m.detail.powerNote === 'string' ? m.detail.powerNote : '',
    })),
    power: totalPower(stats),
  };
}

// ------------------------------------------------------------------ sweeps

/** "gen_cpu.max_outstanding" -> {instance: "gen_cpu", param: "max_outstanding"} (the last dot splits). */
function splitParam(key) {
  const i = String(key).lastIndexOf('.');
  if (i <= 0 || i === key.length - 1) throw new Error(`${key}: write <module>.<parameter>, e.g. gen_cpu.max_outstanding`);
  return { instance: key.slice(0, i), param: key.slice(i + 1) };
}

/**
 * Problems of a sweep file (strings), against the platform when given.
 * {platform, sweep: [{param, values: [...]}], metrics?: [paths], checks?: [{metric, min?, max?, where?}],
 *  jobs?, timeoutSeconds?}
 */
function checkSweep(spec, doc) {
  const out = [];
  if (!spec || typeof spec !== 'object') return ['the sweep file is not a JSON object'];
  const hasScenarios = Array.isArray(spec.scenarios) && spec.scenarios.length > 0;
  if (spec.scenarios !== undefined && !hasScenarios) out.push('"scenarios" must list at least one scenario: [{"name": "playback", "set": {"vdec.rate_mbps": 1950}, "off": ["isp"]}]');
  if (!hasScenarios && (!Array.isArray(spec.sweep) || !spec.sweep.length)) out.push('"sweep" must list at least one parameter: [{"param": "gen_cpu.max_outstanding", "values": [1, 2, 4]}] (or give "scenarios")');
  if (spec.sweep !== undefined && !Array.isArray(spec.sweep)) out.push('"sweep" must be a list');
  const mods = doc ? core.modulesOf(doc) : null;
  // Scenarios: named use cases, each a set of parameter values and of masters that are off.
  const names = new Set();
  for (const [i, sc] of (hasScenarios ? spec.scenarios : []).entries()) {
    const at = `scenarios[${i}]` + (sc && typeof sc.name === 'string' ? ` (${sc.name})` : '');
    if (!sc || typeof sc.name !== 'string' || !sc.name.trim()) { out.push(`scenarios[${i}]: "name" is missing`); continue; }
    if (names.has(sc.name)) out.push(`${at}: the name is used twice`);
    names.add(sc.name);
    const off = sc.off === undefined ? [] : sc.off;
    if (!Array.isArray(off) || off.some((n) => typeof n !== 'string')) { out.push(`${at}: "off" must be a list of module names`); continue; }
    if (sc.set !== undefined && (!sc.set || typeof sc.set !== 'object' || Array.isArray(sc.set))) { out.push(`${at}: "set" must be an object, {"<module>.<parameter>": value}`); continue; }
    for (const n of off) {
      if (mods && !mods[n]) out.push(`${at}: "off" names ${n}, which the platform does not have`);
      else if (mods && mods[n].type !== 'traffic_gen') out.push(`${at}: "off" names ${n}, a ${mods[n].type}; only a traffic_gen can be turned off`);
    }
    if (mods && !off.some((n) => !mods[n])) {
      const gens = Object.entries(mods).filter(([, m]) => m && m.type === 'traffic_gen').map(([n]) => n);
      if (gens.length && gens.every((g) => off.includes(g))) out.push(`${at}: every traffic_gen is off`);
    }
    for (const k of Object.keys(sc.set || {})) {
      const q = qos.qosPath(k);
      let instance;
      try { instance = q ? q.instance : splitParam(k).instance; } catch (e) { out.push(`${at}: ${e.message}`); continue; }
      if (mods && !mods[instance]) out.push(`${at}: "set" names ${k}, but the platform has no module ${instance}`);
      else if (off.includes(instance)) out.push(`${at}: "set" names ${k}, but ${instance} is off in this scenario`);
      const v = sc.set[k];
      if (!['number', 'string', 'boolean'].includes(typeof v)) out.push(`${at}: the value of ${k} must be a number, a string or true/false`);
    }
  }
  for (const [i, s] of (spec.sweep || []).entries()) {
    if (!s || typeof s.param !== 'string') { out.push(`sweep[${i}]: "param" is missing`); continue; }
    const q = qos.qosPath(s.param);
    if (q) {
      if (mods && !mods[q.instance]) out.push(`sweep[${i}]: the platform has no module ${q.instance}`);
      else if (mods && mods[q.instance].type !== 'at_bus') out.push(`sweep[${i}]: ${q.instance} is a ${mods[q.instance].type}; QoS settings (masters) belong to an at_bus`);
    } else {
      try {
        const { instance } = splitParam(s.param);
        if (mods && !mods[instance]) out.push(`sweep[${i}]: the platform has no module ${instance}`);
      } catch (e) { out.push(`sweep[${i}]: ${e.message}`); }
    }
    if (!Array.isArray(s.values) || !s.values.length) out.push(`sweep[${i}] (${s.param}): "values" must be a non-empty list`);
  }
  const keys = new Set((spec.sweep || []).map((s) => s && s.param));
  if (hasScenarios) keys.add('scenario');
  for (const [i, c] of (spec.checks || []).entries()) {
    if (!c || typeof c.metric !== 'string') out.push(`checks[${i}]: "metric" is missing`);
    else if (c.min === undefined && c.max === undefined) out.push(`checks[${i}] (${c.metric}): give "min", "max" or both`);
    for (const k of Object.keys((c && c.where) || {})) if (!keys.has(k)) out.push(`checks[${i}]: "where" names ${k}, which the sweep does not vary`);
  }
  const n = runCount(spec);
  if (n > 1000) out.push(`the sweep has ${n} runs; split it (at most 1000)`);
  return out;
}

const runCount = (spec) => (Array.isArray(spec.sweep) ? spec.sweep : []).reduce((n, s) => n * (Array.isArray(s && s.values) ? Math.max(1, s.values.length) : 1), 1)
  * (Array.isArray(spec.scenarios) && spec.scenarios.length ? spec.scenarios.length : 1);

/**
 * Every combination: [{index, values: {param: value}, overrides: [{instance, param, value}], scenario?, off: [names]}],
 * the first parameter slowest. With "scenarios" each of them is run (for every combination of "sweep", when
 * there is one too); values then has "scenario", its name.
 */
function expandSweep(spec) {
  const scenarios = Array.isArray(spec.scenarios) && spec.scenarios.length ? spec.scenarios : null;
  let runs = scenarios ? scenarios.map((sc) => ({ scenario: sc.name })) : [{}];
  for (const s of spec.sweep || []) {
    const next = [];
    for (const r of runs) for (const v of s.values) next.push(Object.assign({}, r, { [s.param]: v }));
    runs = next;
  }
  return runs.map((values, index) => {
    const sc = scenarios ? scenarios.find((x) => x.name === values.scenario) : null;
    // The scenario's own values first: a swept parameter of the same name wins.
    const set = Object.assign({}, sc ? sc.set : null, Object.fromEntries(Object.entries(values).filter(([k]) => !(sc && k === 'scenario'))));
    return {
      index, values, scenario: sc ? sc.name : undefined, off: sc && Array.isArray(sc.off) ? sc.off.slice() : [],
      // A master that is off stays in the platform (its bus keeps its connection) and is told not to run.
      overrides: Object.entries(set).map(([k, value]) => Object.assign(splitParam(k), { value }))
        .concat((sc && Array.isArray(sc.off) ? sc.off : []).map((instance) => ({ instance, param: 'enabled', value: false }))),
    };
  });
}

/** "gen_cpu.max_outstanding=4, bus.arbitration=priority"; a scenario by its name alone ("playback, cpu.max_outstanding=4"). */
const runLabel = (values, scenario) => Object.entries(values).map(([k, v]) => (scenario && k === 'scenario' ? String(v) : `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)).join(', ') || 'default';

/** The perf version from which traffic_gen has "enabled" (a scenario's "off"). */
const SCENARIO_OFF_VERSION = '1.8.0';
const versionAtLeast = (have, want) => {
  const a = String(have || '0').split('.').map(Number), b = want.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return true;
};

/** What a run did, in short, for a table of runs: every master, the busiest bus channel and memory, and why the failing masters fail. */
function runDigest(stats) {
  const sum = summary(stats);
  const why = new Map(sum.attribution.map((a) => [a.label, a.text]));
  for (const [label, text] of jobBlame(stats)) why.set(label, text);
  let bus = null;
  for (const b of sum.buses) {
    const chans = b.topology === 'crossbar' || b.channelMode === 'axi'
      ? [...Object.entries(b.channels.request).map(([n, u]) => [`${b.label} request ${n}`, u]), ...Object.entries(b.channels.response).map(([n, u]) => [`${b.label} response ${n}`, u])]
      : [[`${b.label} request`, b.requestUtilization], [`${b.label} response`, b.responseUtilization]];
    for (const [text, u] of chans) if (typeof u === 'number' && (!bus || u > bus.use)) bus = { text, use: u };
  }
  let mem = null;
  for (const m of sum.memories) if (typeof m.dataBusUtilization === 'number' && (!mem || m.dataBusUtilization > mem.use)) mem = { text: m.label, use: m.dataBusUtilization };
  return {
    masters: sum.initiators.map((g) => ({ label: g.label, off: g.enabled === false, check: g.check, mbps: g.bandwidthMBps, need: g.requiredMBps || 0, reasons: g.reasons, why: g.check === 'fail' ? why.get(g.label) || '' : '' })),
    busiestBus: bus, busiestMemory: mem, power: sum.power,
  };
}

// ------------------------------------------------------------------ running

/**
 * Overrides with the QoS ones ("mau0.masters.display.min_mbps" = 6000, from a
 * sweep or vp-run --param) folded into one "masters" text per at_bus, starting
 * from the platform's own text (or an earlier plain override of it).
 */
function foldQos(doc, overrides) {
  const mods = core.modulesOf(doc);
  const out = [];
  const texts = new Map(); // instance -> override object in out
  for (const o of overrides) {
    const q = qos.qosPath(`${o.instance}.${o.param}`);
    if (q && mods[q.instance] && mods[q.instance].type === 'at_bus') {
      let t = texts.get(q.instance);
      if (!t) {
        const own = (mods[q.instance].params || {}).masters;
        t = { instance: q.instance, param: 'masters', value: typeof own === 'string' ? own : '' };
        texts.set(q.instance, t);
        out.push(t);
      }
      t.value = qos.setMaster(t.value, q.master, q.key, o.value);
      continue;
    }
    if (o.param === 'masters' && texts.has(o.instance)) { texts.get(o.instance).value = String(o.value); continue; }
    if (o.param === 'masters' && mods[o.instance] && mods[o.instance].type === 'at_bus') {
      const t = Object.assign({}, o, { value: String(o.value) });
      texts.set(o.instance, t);
      out.push(t);
      continue;
    }
    out.push(o);
  }
  return out;
}

/**
 * Generate the Lua for one run: the platform with the overrides, and the
 * statistics written to outFile (a perf_stats module is added when the
 * platform has none). generateOptions: what the caller passes to
 * core.generate anyway (libraries, variableValues).
 */
function runLua(doc, { overrides = [], outFile, generateOptions = {} }) {
  const options = Object.assign({}, generateOptions);
  const stats = statsInstance(doc);
  const extra = [...(options.extraModules || [])];
  const ov = [...(options.overrides || []), ...overrides];
  if (stats) {
    ov.push({ instance: stats, param: 'output', value: outFile }, { instance: stats, param: 'stop_when_done', value: true });
  } else {
    extra.push({ name: 'perf_stats', type: 'perf_stats', dylib: LIBRARY, params: { output: outFile, stop_when_done: true } });
  }
  options.extraModules = extra;
  options.overrides = foldQos(doc, ov);
  return core.generate(doc, options);
}

/**
 * Run the simulator once. Resolves {code, signal, output, timedOut, seconds}.
 * The output keeps the last 64 KiB.
 */
function runSim({ exe, cwd, luaFile, timeoutMs = 600000, onOutput, signal }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = '';
    let timedOut = false;
    let p;
    try {
      p = cp.spawn(exe, ['-l', luaFile], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: null, signal: null, output: e.message, timedOut: false, seconds: 0, error: e.message });
      return;
    }
    const add = (b) => {
      const s = b.toString('utf8');
      output = (output + s).slice(-65536);
      if (onOutput) onOutput(s);
    };
    p.stdout.on('data', add);
    p.stderr.on('data', add);
    const stop = () => { if (p.exitCode === null) { p.kill('SIGHUP'); setTimeout(() => p.exitCode === null && p.kill('SIGKILL'), 5000); } };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    if (signal) signal.onAbort = stop;
    let error;
    p.on('error', (e) => { error = e.message; });
    p.on('close', (code, sig) => {
      clearTimeout(timer);
      resolve({ code, signal: sig, output, timedOut, seconds: (Date.now() - started) / 1000, error });
    });
  });
}

/**
 * Waits for a run a user can stop (start() gives its promise; signal is the
 * object whose "aborted" the Stop button sets) and says how it ended:
 * { stopped, value, error }. A stopped run usually still resolves, with what
 * the stopped simulator left, and a run that cannot be made rejects; the
 * caller needs all three to say "Stopped", "Failed" or to show the results.
 * Never rejects.
 */
async function outcome(start, signal) {
  let value, error;
  try { value = await start(); } catch (e) { error = e; }
  return { stopped: !!(signal && signal.aborted), value, error };
}

/**
 * One experiment: write the Lua next to the platform (so ${TOP} paths hold),
 * run it, read the statistics. Resolves {ok, stats?, error?, file, output, seconds}.
 * The Lua file is removed afterwards.
 */
async function runExperiment({ doc, platformFile, exe, cwd, outFile, overrides = [], generateOptions, timeoutMs, onOutput, signal, tag = 'run' }) {
  const luaFile = path.join(path.dirname(platformFile), `.${path.basename(platformFile, '.platform.json')}.perf-${tag}-${process.pid}.lua`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  try { fs.unlinkSync(outFile); } catch (e) { /* none yet */ }
  let r;
  try {
    fs.writeFileSync(luaFile, runLua(doc, { overrides, outFile, generateOptions }));
    r = await runSim({ exe, cwd, luaFile, timeoutMs, onOutput, signal });
  } catch (e) {
    return { ok: false, error: e.message, file: outFile, output: '', seconds: 0 };
  } finally {
    try { fs.unlinkSync(luaFile); } catch (e) { /* gone */ }
  }
  let stats;
  try { stats = parseStats(fs.readFileSync(outFile, 'utf8')); } catch (e) { /* below */ }
  return judgeRun({ stats, outFile, exe, timeoutMs, output: r.output, seconds: r.seconds, code: r.code, signal: r.signal, error: r.error, timedOut: r.timedOut });
}

/**
 * What a finished run amounts to: { ok, error?, stats?, file, output, seconds, exit }.
 * The same rules for a run on this machine and one on a simulation host.
 */
function judgeRun({ stats, outFile, exe, timeoutMs, output = '', seconds = 0, code = 0, signal = null, error = undefined, timedOut = false }) {
  const base = { file: outFile, output, seconds, exit: { code, signal } };
  if (error) return Object.assign(base, { ok: false, error: `cannot start ${exe}: ${error}` });
  if (timedOut) return Object.assign(base, { ok: false, stats, error: `timed out after ${Math.round(timeoutMs / 1000)} s` });
  if (!stats) {
    const last = output.trim().split('\n').slice(-3).join(' | ');
    return Object.assign(base, { ok: false, error: `no statistics were written (exit ${signal || code})${last ? ': ' + last : ''}` });
  }
  if (!stats.complete) return Object.assign(base, { ok: false, stats, error: 'the simulation ended before every traffic_gen was done' });
  if (code !== 0) return Object.assign(base, { ok: false, stats, error: `the simulator ended with ${signal || 'exit code ' + code}` });
  const failed = failures(stats);
  if (failed.length) return Object.assign(base, { ok: false, stats, error: `${failed.join('; ')}. ${failureHint(stats)}` });
  return Object.assign(base, { ok: true, stats });
}

/** Parallel runs: QBox runs one SystemC thread per process, so about half the CPUs. */
const defaultJobs = () => Math.max(1, Math.floor(os.cpus().length / 2));

/**
 * Run every combination of a sweep. outDir gets run-<n>.json per run and
 * results.json. onProgress({done, total, run}) after each run. Resolves the
 * results object (see writeResults). signal: {aborted, onAbort} to cancel.
 */
/**
 * batch (optional): runs all of them somewhere else in one go (a simulation host, lib/analysis/perfremote.js)
 * instead of one after the other here. batch.outFile(index) is where a run's Lua must tell perf_stats to
 * write; batch.run(items, { timeoutMs, signal, onDone }) with items [{ index, lua }] resolves to a Map
 * index -> { statsText, output, seconds, code, timedOut }, calling onDone(index, r) as each one ends.
 */
async function runSweep({ spec, doc, platformFile, exe, cwd, outDir, generateOptions, jobs, onProgress, signal, specFile, timeoutMs: fallbackMs, batch = undefined }) {
  const runs = expandSweep(spec);
  const timeoutMs = spec.timeoutSeconds ? spec.timeoutSeconds * 1000 : fallbackMs || 600000;
  const n = Math.max(1, Math.min(jobs || spec.jobs || defaultJobs(), runs.length));
  fs.mkdirSync(outDir, { recursive: true });
  const results = new Array(runs.length);
  let next = 0;
  let done = 0;
  const aborters = new Set();
  if (signal) signal.onAbort = () => { for (const a of aborters) if (a.onAbort) a.onAbort(); };
  // What a run that ended becomes in the results, here or on a simulation host.
  const record = (run, r) => {
      // traffic_gen knows "enabled" from perf 1.8.0; an older perf.so ignores it and runs the master anyway.
      if (r.ok && run.off.length && !versionAtLeast(r.stats && r.stats.perfVersion, SCENARIO_OFF_VERSION)) {
        r.ok = false;
        r.error = `turning a master off needs perf ${SCENARIO_OFF_VERSION} or newer in QBox (this perf.so is ${(r.stats && r.stats.perfVersion) || 'older'}): ${run.off.join(', ')} ran anyway`;
        r.stats = null;
      }
      results[run.index] = { index: run.index, values: run.values, scenario: run.scenario, off: run.off, label: runLabel(run.values, run.scenario), ok: r.ok, error: r.error, file: path.basename(r.file), seconds: r.seconds, stats: r.stats, output: r.ok ? undefined : r.output.slice(-4000) };
      done++;
      if (onProgress) onProgress({ done, total: runs.length, run: results[run.index] });
  };
  const worker = async () => {
    while (next < runs.length && !(signal && signal.aborted)) {
      const run = runs[next++];
      const sig = { onAbort: null };
      aborters.add(sig);
      const r = await runExperiment({
        doc, platformFile, exe, cwd, generateOptions, timeoutMs, signal: sig, tag: String(run.index), onOutput: undefined,
        outFile: path.join(outDir, `run-${run.index}.json`), overrides: run.overrides,
      });
      aborters.delete(sig);
      record(run, r);
    }
  };
  if (batch) {
    const items = runs.map((run) => ({ index: run.index, lua: runLua(doc, { overrides: run.overrides, outFile: batch.outFile(run.index), generateOptions }) }));
    const byIndex = new Map(runs.map((run) => [run.index, run]));
    await batch.run(items, { timeoutMs, signal, onEnded: (k) => { if (onProgress) onProgress({ done: k, total: runs.length, run: null, remote: true }); }, onDone: (index, b) => {
      const outFile = path.join(outDir, `run-${index}.json`);
      let stats;
      if (b.statsText) {
        try { fs.writeFileSync(outFile, b.statsText); stats = parseStats(b.statsText); } catch (e) { /* judged below */ }
      }
      record(byIndex.get(index), judgeRun({ stats, outFile, exe, timeoutMs, output: b.output || '', seconds: b.seconds || 0, code: b.code, timedOut: b.timedOut, error: b.error }));
    } });
  } else {
    await Promise.all(Array.from({ length: n }, worker));
  }
  const out = {
    format: 'vp-perf-sweep', version: 1, created: new Date().toISOString(),
    platform: path.basename(platformFile), sweep: spec.sweep || [], scenarios: spec.scenarios || undefined, metrics: spec.metrics || [], checks: spec.checks || [],
    specFile: specFile ? path.basename(specFile) : undefined, cancelled: !!(signal && signal.aborted),
    runs: results.filter(Boolean).map((r) => Object.assign({}, r, { stats: undefined, verdict: r.stats ? verdict(r.stats).result : 'none', failed: r.stats ? verdict(r.stats).failed : [], digest: r.stats ? runDigest(r.stats) : undefined, metrics: r.stats ? metricsOf(r.stats, spec.metrics, (spec.checks || []).map((c) => c.metric)) : {} })),
  };
  out.checkResults = evaluateChecks(out, spec.checks || []);
  // A scenario is a use case that must work: each one is a check of its own (every master gets what it needs).
  if (out.scenarios) {
    for (const r of out.runs) {
      if (!r.ok) continue; // a failed run is reported as such
      out.checkResults.push({ name: `requirements (${r.label})`, ok: r.verdict !== 'fail',
        message: r.verdict === 'fail' ? `${r.failed.join(', ')} ${r.failed.length === 1 ? 'does' : 'do'} not get what ${r.failed.length === 1 ? 'it needs' : 'they need'}` : r.verdict === 'pass' ? 'every master gets what it needs' : 'no master asks for anything' });
    }
  }
  writeResults(outDir, out);
  return out;
}

/** The metrics of one run: the listed paths, or every initiator's bandwidth and latency and every memory's. */
function metricsOf(stats, paths, also = []) {
  const list = [...new Set([...(paths && paths.length ? paths : defaultMetrics(stats)), ...also.filter((x) => typeof x === 'string')])];
  const m = {};
  for (const p of list) m[p] = metric(stats, p);
  return m;
}

function defaultMetrics(stats) {
  const out = [];
  for (const g of stats.initiators || []) {
    const n = g.label || lastPart(g.name);
    out.push(`initiators.${n}.bandwidthMBps`, `initiators.${n}.latencyNs.mean`, `initiators.${n}.latencyNs.p99`);
    if (g.jobs) out.push(`initiators.${n}.jobs.timeNs.max`, ...(g.jobs.after && g.jobs.after.length ? [`initiators.${n}.jobs.chainNs.max`] : []), `initiators.${n}.jobs.maxBacklog`);
  }
  for (const c of stats.caches || []) out.push(`caches.${lastPart(c.name)}.hitRate`, `caches.${lastPart(c.name)}.bandwidthBehindMBps`);
  for (const x of stats.translations || []) out.push(`translations.${lastPart(x.name)}.hitRate`, `translations.${lastPart(x.name)}.walkNs.mean`);
  for (const mm of stats.memories || []) {
    out.push(`memories.${lastPart(mm.name)}.bandwidthMBps`, `memories.${lastPart(mm.name)}.rowHitRate`);
    if (typeof mm.powerMw === 'number') out.push(`memories.${lastPart(mm.name)}.powerMw`);
  }
  return out;
}

/** The metric names over every run, in order of first appearance. */
const metricNames = (results) => {
  const seen = new Set();
  for (const r of results.runs) for (const k of Object.keys(r.metrics || {})) seen.add(k);
  return [...seen];
};

/** CSV: one row per run, the swept parameters then the metrics. */
function resultsCsv(results) {
  const params = (results.scenarios ? ['scenario'] : []).concat((results.sweep || []).map((s) => s.param));
  const metrics = metricNames(results);
  const q = (v) => {
    const s = v === undefined || v === null ? '' : typeof v === 'string' ? v : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [['run', ...params, 'ok', ...metrics, 'error'].map(q).join(',')];
  for (const r of results.runs) {
    lines.push([r.index, ...params.map((p) => r.values[p]), r.ok, ...metrics.map((m) => r.metrics[m]), r.error || ''].map(q).join(','));
  }
  return lines.join('\n') + '\n';
}

/** CSV of one run: a row per initiator, then a row per memory. */
function runCsv(stats) {
  const s = summary(stats);
  const lines = ['kind,name,reads,writes,bytes,bandwidth_MBps,latency_mean_ns,latency_p50_ns,latency_p99_ns,latency_max_ns,row_hit_rate,data_bus_utilization'];
  const q = (v) => (v === undefined || v === null ? '' : String(v));
  for (const g of s.initiators) lines.push(['initiator', g.label, g.reads, g.writes, g.bytes, g.bandwidthMBps, g.mean, g.p50, g.p99, g.max, '', ''].map(q).join(','));
  for (const m of s.memories) lines.push(['memory', m.label, '', '', '', m.bandwidthMBps, m.serviceMean, '', m.serviceP99, '', m.rowHitRate, m.dataBusUtilization].map(q).join(','));
  return lines.join('\n') + '\n';
}

function writeResults(outDir, results) {
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'results.csv'), resultsCsv(results));
}

/**
 * The checks of a sweep, on each run they apply to (where: {param: value}):
 * [{name, ok, message}]. A run that failed fails every check on it.
 */
function evaluateChecks(results, checks) {
  const out = [];
  for (const c of checks) {
    for (const r of results.runs) {
      if (c.where && Object.entries(c.where).some(([k, v]) => JSON.stringify(r.values[k]) !== JSON.stringify(v))) continue;
      const name = `${c.metric} (${r.label})`;
      if (!r.ok) { out.push({ name, ok: false, message: `run failed: ${r.error}` }); continue; }
      const v = r.metrics[c.metric];
      if (typeof v !== 'number') { out.push({ name, ok: false, message: `${c.metric} is not in the statistics` }); continue; }
      const low = c.min !== undefined && v < c.min;
      const high = c.max !== undefined && v > c.max;
      const bound = [c.min !== undefined ? `>= ${c.min}` : '', c.max !== undefined ? `<= ${c.max}` : ''].filter(Boolean).join(' and ');
      out.push({ name, ok: !low && !high, value: v, message: `${fmt(v)} (expected ${bound})` });
    }
  }
  return out;
}

/** A metric value for display: integers as they are, others to 4 significant digits. */
function fmt(v) {
  if (typeof v !== 'number' || !isFinite(v)) return String(v);
  if (Number.isInteger(v)) return String(v);
  const a = Math.abs(v);
  return a >= 1000 ? v.toFixed(0) : a >= 1 ? Number(v.toPrecision(4)).toString() : Number(v.toPrecision(3)).toString();
}

/** Where a sweep's results go: <sweep folder>/perf-results/<sweep name>-<time>. */
function resultsDir(specFile, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  return path.join(path.dirname(specFile), 'perf-results', `${path.basename(specFile, SWEEP_SUFFIX)}-${stamp}`);
}

/** Read a sweep file and the platform it names (relative to the sweep file). */
function loadSweep(specFile) {
  const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  if (!spec.platform || typeof spec.platform !== 'string') throw new Error(`${path.basename(specFile)}: "platform" (the platform file) is missing`);
  const platformFile = path.resolve(path.dirname(specFile), spec.platform);
  const doc = JSON.parse(fs.readFileSync(platformFile, 'utf8'));
  return { spec, platformFile, doc };
}

/** A starting sweep file for a platform: its generators' max_outstanding, its buses' arbitration. */
function sweepTemplate(doc, platformRel) {
  const mods = core.modulesOf(doc);
  const gens = Object.entries(mods).filter(([, m]) => m && m.type === 'traffic_gen').map(([n]) => n);
  const buses = Object.entries(mods).filter(([, m]) => m && m.type === 'at_bus').map(([n]) => n);
  const sweep = [];
  if (gens.length) sweep.push({ param: `${gens[gens.length - 1]}.max_outstanding`, values: [1, 2, 4, 8, 16] });
  if (buses.length) sweep.push({ param: `${buses[0]}.arbitration`, values: ['round_robin', 'priority'] });
  const metrics = [];
  for (const g of gens) metrics.push(`initiators.${lastPart(g)}.bandwidthMBps`, `initiators.${lastPart(g)}.latencyNs.p99`);
  const mems = Object.entries(mods).filter(([, m]) => m && MEMORY_TYPES.includes(m.type)).map(([n]) => n);
  for (const m of mems) metrics.push(`memories.${lastPart(m)}.dataBusUtilization`, `memories.${lastPart(m)}.rowHitRate`);
  return { platform: platformRel, sweep, metrics, checks: [] };
}

module.exports = {
  foldQos, failures, failureHint, verdict, verdictLines, attribution, STAGES,
  LIBRARY, TYPES, MEMORY_TYPES, OPTIONAL_LIBRARIES, SWEEP_SUFFIX, STATS_FORMAT,
  isPerfPlatform, missingLibraries, statsInstance, parseStats, metric, listMetrics, summary, splitParam, checkSweep, runCount, expandSweep, runLabel,
  runLua, runSim, outcome, runExperiment, judgeRun, runSweep, metricsOf, defaultMetrics, metricNames, resultsCsv, runCsv, writeResults, evaluateChecks, fmt,
  resultsDir, loadSweep, sweepTemplate, defaultJobs, runDigest, SCENARIO_OFF_VERSION, memoryPower, totalPower, jobBlame,
};

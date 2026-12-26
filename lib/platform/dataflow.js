'use strict';
// Data flow of a platform: which address ranges an initiator (CPU, loader,
// PCIe master) reaches through the routers, and which initiators reach a
// target. Computed from core.analyze's connections and memory map, without
// running the simulation. No VS Code dependency.
//
// A router decodes an access to the target whose range holds the address; when
// ranges overlap, the lower priority number answers (priority > 0 is a
// background region such as a fallback memory). A router that is itself a
// target of another router sees addresses relative to its window (QBox's
// router: relative_addresses, default true), so its targets appear at
// window start + their own address; with relative_addresses false the
// addresses go on unchanged and the targets appear at their own address.

// Between a master and its bus there may be a module that passes accesses on
// with their addresses unchanged (perf's at_cache and at_smmu): the master
// reaches what that module's bus decodes, and is an initiator of that bus.
// An at_bus with "interleave" gives a group of its targets one shared range,
// interleave_bytes to each in turn.

const { interleaveGroups } = require('./core');

const MAX_DEPTH = 4;
const PASS_TYPES = new Set(['at_cache', 'at_smmu']);

/** The names of the modules that pass accesses on (at_cache, at_smmu). */
function passes(analysis) {
  return new Set((analysis.instances || []).filter((i) => PASS_TYPES.has(i.type)).map((i) => i.name));
}

/**
 * Who sends its accesses through pass (a module of passes()): [{ base, port, instances: [names], via: [passes,
 * the one next to the master first] }]. A pass behind a pass is followed; a bus in front of one stands for itself.
 */
function behind(analysis, pass, set = passes(analysis), seen = new Set()) {
  if (seen.has(pass)) return [];
  const inner = new Set(seen).add(pass);
  const by = new Map();
  for (const c of analysis.connections) {
    if (c.to !== pass) continue;
    if (set.has(c.from)) {
      for (const x of behind(analysis, c.from, set, inner)) {
        const key = `${x.base}.${x.port}`;
        if (!by.has(key)) by.set(key, { base: x.base, port: x.port, instances: x.instances.slice(), via: [...x.via, pass] });
      }
      continue;
    }
    const key = `${c.fromBase}.${c.fromPort}`;
    if (!by.has(key)) by.set(key, { base: c.fromBase, port: c.fromPort, instances: [], via: [pass] });
    by.get(key).instances.push(c.from);
  }
  return [...by.values()];
}

/**
 * The targets of an at_bus that share a range in turn (its "interleave"), keyed "instance.port":
 * { bus, start, end (of the shared range, BigInt), step (bytes each takes), members: [instances in turn], index }.
 */
function shares(analysis) {
  const out = new Map();
  for (const bus of (analysis.instances || []).filter((i) => i.type === 'at_bus' && typeof (i.params || {}).interleave === 'string')) {
    const step = Number.isInteger(bus.params.interleave_bytes) && bus.params.interleave_bytes > 0 ? bus.params.interleave_bytes : 4096;
    const mine = analysis.memoryMap.filter((r) => r.bus === bus.name);
    for (const group of interleaveGroups(bus.params.interleave)) {
      const regions = group.map((n) => mine.find((m) => m.instance === n || m.instance.split('.').pop() === n));
      if (regions.length < 2 || regions.some((r) => !r || typeof r.start !== 'bigint' || typeof r.size !== 'bigint')) continue;
      const sorted = regions.slice().sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
      const each = sorted[0].size;
      if (!sorted.every((r, i) => r.size === each && r.start === sorted[0].start + BigInt(i) * each)) continue; // analyze reports it
      const start = sorted[0].start;
      const end = start + each * BigInt(sorted.length) - 1n;
      // The turns go in the order the group names its targets.
      regions.forEach((r, index) => out.set(`${r.instance}.${r.port}`, { bus: bus.name, start, end, step, members: regions.map((x) => x.instance), index }));
    }
  }
  return out;
}

/** Initiator ports bound to bus: [{ base, port, instances: [names], count }], one per module and port. */
function busInitiators(analysis, bus) {
  const by = new Map();
  const set = passes(analysis);
  for (const c of analysis.connections) {
    if (c.to !== bus || analysis.buses.includes(c.fromBase)) continue;
    const key = `${c.fromBase}.${c.fromPort}`;
    if (!by.has(key)) by.set(key, { base: c.fromBase, port: c.fromPort, instances: [] });
    by.get(key).instances.push(c.from);
    // What a cache or an address translation passes on: the masters in front of it are initiators of this bus too.
    if (set.has(c.from)) {
      for (const x of behind(analysis, c.from, set)) {
        const k = `${x.base}.${x.port}`;
        if (!by.has(k)) by.set(k, { base: x.base, port: x.port, instances: x.instances.slice(), via: x.via });
      }
    }
  }
  return [...by.values()].map((x) => ({ ...x, count: x.instances.length }));
}

/**
 * The addresses module base can issue, when the platform says so: { start, end } (BigInt) for a
 * traffic_gen with plain address and size parameters (not one that replays a file), else null.
 */
function initiatorRange(analysis, base) {
  const inst = (analysis.instances || []).find((i) => i.base === base);
  if (!inst || inst.type !== 'traffic_gen') return null;
  const p = inst.params || {};
  if (p.replay) return null;
  const big = (v) => {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return BigInt(v);
    if (typeof v === 'string' && /^(0x[0-9a-f]+|\d+)$/i.test(v.trim())) return BigInt(v.trim());
    return null;
  };
  const start = big(p.address), size = big(p.size);
  if (start === null || size === null || size === 0n) return null;
  return { start, end: start + size - 1n };
}
const overlaps = (r, start, end) => !r || (Array.isArray(r) ? r.some((x) => x.start <= end && x.end >= start) : r.start <= end && r.end >= start);

/**
 * The addresses module base can issue as a list of ranges, or null when the platform does not say: a traffic_gen's
 * own range; for a cache or an address translation those of the masters in front of it (null when one of them is not
 * known), and for an at_smmu also where its page tables are.
 */
function initiatorRanges(analysis, base) {
  const inst = (analysis.instances || []).find((i) => i.base === base);
  if (!inst || !PASS_TYPES.has(inst.type)) { const r = initiatorRange(analysis, base); return r ? [r] : null; }
  const out = [];
  for (const x of behind(analysis, inst.name)) {
    const r = initiatorRange(analysis, x.base);
    if (!r) return null;
    out.push(r);
  }
  if (!out.length) return null;
  if (inst.type === 'at_smmu') {
    const big = (v, d) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? BigInt(v) : typeof v === 'string' && /^(0x[0-9a-f]+|\d+)$/i.test(v.trim()) ? BigInt(v.trim()) : d);
    const start = big((inst.params || {}).table_address, 0n);
    const size = big((inst.params || {}).table_bytes, 1048576n);
    if (size > 0n) out.push({ start, end: start + size - 1n, tables: true });
  }
  return out;
}

/**
 * What bus decodes to, sorted by address: [{ base, instance, port, start, end,
 * size, priority, background, bus, depth }] with start/end as seen by an
 * initiator of the top bus (BigInt). A nested router is listed, then its own
 * targets at depth + 1.
 */
function decode(analysis, bus, offset = 0n, depth = 0, seen = new Set()) {
  if (seen.has(bus) || depth > MAX_DEPTH) return [];
  const inner = new Set(seen).add(bus);
  const out = [];
  const shared = shares(analysis);
  for (const m of analysis.memoryMap.filter((r) => r.bus === bus).sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.priority - b.priority))) {
    const start = offset + m.start;
    const row = { base: m.base, instance: m.instance, port: m.port, start, end: start + m.size - 1n, size: m.size, priority: m.priority || 0, background: (m.priority || 0) > 0, bus, depth };
    // A target that shares a range in turn with others answers anywhere in that range.
    const sh = shared.get(`${m.instance}.${m.port}`);
    if (sh) {
      row.share = { members: sh.members, step: sh.step, index: sh.index, own: { start: row.start, end: row.end } };
      row.start = offset + sh.start; row.end = offset + sh.end; row.size = BigInt(sh.end) - BigInt(sh.start) + 1n;
    }
    out.push(row);
    if (analysis.buses.includes(m.instance)) out.push(...decode(analysis, m.instance, m.relative === false ? 0n : start, depth + 1, inner));
  }
  return out;
}

/**
 * Where module base's initiator ports lead: [{ port, bus, instances: count,
 * targets: decode(bus) }], one per port and bus (the replicas of a CPU share
 * one entry). Empty for a module that drives no bus. A module with a known address range
 * (initiatorRange) only lists the targets that range touches; range is then set on the entry.
 */
function reachFrom(analysis, base) {
  const by = new Map();
  const set = passes(analysis);
  // The buses a cache or an address translation hands its accesses to, through further ones: [{ bus, via }].
  const beyond = (pass, via, depth) => {
    const out = [];
    if (depth > MAX_DEPTH) return out;
    for (const c of analysis.connections) {
      if (c.from !== pass) continue;
      if (analysis.buses.includes(c.to)) out.push({ bus: c.to, via });
      else if (set.has(c.to) && !via.includes(c.to)) out.push(...beyond(c.to, [...via, c.to], depth + 1));
    }
    return out;
  };
  for (const c of analysis.connections) {
    if (c.fromBase !== base) continue;
    const ways = analysis.buses.includes(c.to) ? [{ bus: c.to, via: [] }] : set.has(c.to) ? beyond(c.to, [c.to], 0) : [];
    for (const w of ways) {
      const key = `${c.fromPort}\u0000${w.bus}`;
      if (!by.has(key)) by.set(key, { port: c.fromPort, bus: w.bus, instances: 0, via: w.via });
      by.get(key).instances++;
    }
  }
  const range = initiatorRange(analysis, base);
  const ranges = initiatorRanges(analysis, base);
  return [...by.values()].map((r) => ({ ...r, range, ranges, targets: decode(analysis, r.bus).filter((t) => overlaps(ranges, t.start, t.end)) }));
}

/**
 * Who reaches module base's target ports: [{ port, bus, start, end, size,
 * priority, path: [buses from the outermost router in], initiators:
 * [{ base, port, count }] }]. start/end are the addresses the initiators use. An initiator whose
 * known address range (initiatorRange) misses the region is left out, unless opts.wired.
 */
function reachedBy(analysis, base, opts = {}) {
  const out = [];
  // Climb from a region to every router above it, adding window offsets.
  const climb = (bus, start, path, depth) => {
    const here = busInitiators(analysis, bus);
    const res = [{ bus, start, path: [bus, ...path], initiators: here }];
    if (depth >= MAX_DEPTH) return res;
    for (const w of analysis.memoryMap.filter((r) => r.instance === bus)) {
      if (path.includes(w.bus) || w.bus === bus) continue;
      res.push(...climb(w.bus, w.relative === false ? start : w.start + start, [bus, ...path], depth + 1));
    }
    return res;
  };
  const shared = shares(analysis);
  for (const m of analysis.memoryMap.filter((r) => r.base === base)) {
    // With others in turn: the initiators use the whole shared range.
    const sh = shared.get(`${m.instance}.${m.port}`);
    const first = sh ? sh.start : m.start;
    const size = sh ? BigInt(sh.end) - BigInt(sh.start) + 1n : m.size;
    for (const v of climb(m.bus, first, [], 0)) {
      const end = v.start + size - 1n;
      const initiators = opts.wired ? v.initiators : v.initiators.filter((x) => overlaps(initiatorRanges(analysis, x.base), v.start, end));
      if (!initiators.length) continue;
      out.push({ port: m.port, instance: m.instance, bus: v.bus, path: v.path, start: v.start, end, size, priority: m.priority || 0, initiators,
        share: sh ? { members: sh.members, step: sh.step, index: sh.index } : undefined });
    }
  }
  return out;
}

/** Region of each bus target port, keyed "instance.port": { start, size, bus } (for the socket list). */
function regionsByPort(analysis) {
  const out = new Map();
  for (const m of analysis.memoryMap) {
    const k = `${m.instance}.${m.port}`;
    if (!out.has(k)) out.set(k, { start: m.start, size: m.size, bus: m.bus, priority: m.priority || 0 });
  }
  return out;
}

/** Whether base takes part in any bus traffic (drives a bus, is decoded by one, or is a bus). */
function hasDataFlow(analysis, base) {
  const set = passes(analysis);
  return analysis.buses.includes(base) || analysis.connections.some((c) => c.fromBase === base && (analysis.buses.includes(c.to) || set.has(c.to))) ||
    analysis.memoryMap.some((m) => m.base === base);
}

/**
 * What the platform view needs to draw a transaction's route, as plain JSON:
 * { inst: { instance name: [base, replica index or null] },
 *   pass: { base: [the caches and address translations its accesses go through, nearest first] },
 *   regions: { "instance.port": { base, ways: [{ path: [buses, outermost first], initiators: [bases] }] } } }.
 */
function routeTable(analysis) {
  const inst = {};
  for (const i of analysis.instances) inst[i.name] = [i.base, i.index === undefined ? null : i.index];
  const regions = {};
  const bases = [...new Set(analysis.memoryMap.map((m) => m.base))];
  for (const base of bases) {
    for (const r of reachedBy(analysis, base, { wired: true })) {
      const k = `${r.instance}.${r.port}`;
      if (!regions[k]) regions[k] = { base, ways: [] };
      regions[k].ways.push({ path: r.path, initiators: [...new Set(r.initiators.map((x) => x.base))] });
    }
  }
  for (const m of analysis.memoryMap) {
    const k = `${m.instance}.${m.port}`;
    if (!regions[k]) regions[k] = { base: m.base, ways: [{ path: [m.bus], initiators: [] }] };
  }
  const pass = {};
  for (const p of passes(analysis)) for (const x of behind(analysis, p)) if (!pass[x.base] || pass[x.base].length < x.via.length) pass[x.base] = x.via;
  return { inst, regions, pass };
}

/**
 * The route of one transaction, or null when the region is unknown.
 * spec: { region: "instance.port" of the target, initiator: "cpu_3.mem" (as
 * the trace names it) or from: base (with index), bus: a bus the route must
 * use (a router's own decode table) }.
 * Returns { from: base|null, index: replica|null, port, via: [caches and translations between the initiator and
 * its bus], buses: [outermost first], target: base, region }.
 * Self-contained: the platform view embeds it with toString().
 */
function routeFor(table, spec) {
  const reg = table.regions[spec.region];
  if (!reg) return null;
  let from = spec.from || null, index = spec.index === undefined ? null : spec.index, port = spec.port || null;
  if (spec.initiator) {
    const dot = spec.initiator.lastIndexOf('.');
    const name = dot < 0 ? spec.initiator : spec.initiator.slice(0, dot);
    port = dot < 0 ? null : spec.initiator.slice(dot + 1);
    const hit = table.inst[name];
    if (hit) { from = hit[0]; index = hit[1]; }
  }
  const ways = reg.ways;
  const way = (from && ways.find((w) => w.initiators.includes(from))) ||
    (spec.bus && ways.find((w) => w.path.includes(spec.bus))) || ways[0];
  let buses = way ? way.path.slice() : [];
  // No initiator named, only a bus (a bus's own decode table): the route starts at that bus; the
  // buses above it would be those of whichever way came first.
  if (!from && spec.bus && buses.includes(spec.bus)) buses = buses.slice(buses.indexOf(spec.bus));
  return { from, index, port, via: (from && table.pass && table.pass[from]) || [], buses, target: reg.base, region: spec.region };
}

module.exports = { passes, behind, shares, initiatorRanges, initiatorRange, busInitiators, decode, reachFrom, reachedBy, regionsByPort, hasDataFlow, routeTable, routeFor };

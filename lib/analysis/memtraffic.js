'use strict';
// Memory traffic of real software: what the sim agent's cache model
// (memtrace.*, sim agent 0.18.0) let through to the memory while the guest
// ran. Reads the file the agent saves and turns it into a traffic_gen replay
// file (time_ns,R|W,address,length) for a performance platform, with a
// summary. No VS Code dependency.

const MAGIC = 'VPMTRC01';
const MIN_AGENT = '0.18.0';
const RECORD = 24;

const GEOMETRY = [
  ['lineBytes', 'memtrace_line_bytes'], ['l1Bytes', 'memtrace_l1_bytes'], ['l1Ways', 'memtrace_l1_ways'],
  ['l1iBytes', 'memtrace_l1i_bytes'], ['l1iWays', 'memtrace_l1i_ways'],
  ['llcBytes', 'memtrace_llc_bytes'], ['llcWays', 'memtrace_llc_ways'],
];

/**
 * What is wrong with a cache geometry ({lineBytes, l1Bytes, l1Ways, l1iBytes, l1iWays, llcBytes, llcWays}; missing: the
 * agent's default), or ''. l1i is the instruction cache (sim agent 0.19.0; 0: the code the guest runs is not modelled).
 */
function geometryProblem(g = {}) {
  const v = Object.assign({ lineBytes: 64, l1Bytes: 32768, l1Ways: 4, l1iBytes: 32768, l1iWays: 4, llcBytes: 1048576, llcWays: 16 }, clean(g));
  for (const [k] of GEOMETRY) if (!Number.isInteger(v[k]) || v[k] < 0) return `${k} must be a whole number`;
  if (v.lineBytes < 64 || v.lineBytes > 4096 || (v.lineBytes & (v.lineBytes - 1))) return 'the line size must be a power of two from 64 to 4096 bytes';
  if (v.l1Ways < 1 || v.l1Ways > 64 || v.llcWays < 1 || v.llcWays > 64 || v.l1iWays < 1 || v.l1iWays > 64) return 'the number of ways must be from 1 to 64';
  if (v.l1Bytes && Math.floor(v.l1Bytes / v.lineBytes / v.l1Ways) === 0) return 'the first-level cache is smaller than one set (line size x ways)';
  if (v.l1iBytes && Math.floor(v.l1iBytes / v.lineBytes / v.l1iWays) === 0) return 'the instruction cache is smaller than one set (line size x ways)';
  if (v.l1iBytes > 2 ** 30) return 'the cache is too large';
  if (v.llcBytes && Math.floor(v.llcBytes / v.lineBytes / v.llcWays) === 0) return 'the last-level cache is smaller than one set (line size x ways)';
  if (v.l1Bytes > 2 ** 30 || v.llcBytes > 2 ** 32) return 'the cache is too large';
  return '';
}

function clean(g) {
  const out = {};
  for (const [k] of GEOMETRY) if (g && g[k] !== undefined && g[k] !== null && g[k] !== '') out[k] = Number(g[k]);
  return out;
}

/** The sim agent's module parameters for the model: memtrace, the geometry given and the buffer. */
function agentParams(g = {}, buffer) {
  const out = { memtrace: true };
  const c = clean(g);
  for (const [k, p] of GEOMETRY) if (c[k] !== undefined) out[p] = c[k];
  if (Number.isInteger(Number(buffer)) && Number(buffer) > 0) out.memtrace_buffer = Number(buffer);
  return out;
}

/** "32 KiB", "1 MiB", "0" for a number of bytes. */
function size(bytes) {
  const b = Number(bytes);
  if (!b) return '0';
  for (const u of ['GiB', 'MiB', 'KiB']) {
    const n = u === 'GiB' ? 2 ** 30 : u === 'MiB' ? 2 ** 20 : 1024;
    if (b >= n) return `${Number((b / n).toFixed(b % (n / 4) === 0 ? 2 : 1))} ${u}`;
  }
  return `${b} bytes`;
}

/** "32k", "1M", "64" → bytes; throws on anything else. */
function parseSize(text) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(k|kb|kib|m|mb|mib|g|gb|gib|b|bytes)?\s*$/i.exec(String(text));
  if (!m) throw new Error(`"${text}" is not a size (for example 32k, 1M, 0)`);
  const u = (m[2] || 'b')[0].toLowerCase();
  const v = Number(m[1]) * (u === 'k' ? 1024 : u === 'm' ? 2 ** 20 : u === 'g' ? 2 ** 30 : 1);
  if (!Number.isInteger(v)) throw new Error(`"${text}" is not a whole number of bytes`);
  return v;
}

/** One line for a geometry or a file's header. */
function describeGeometry(h) {
  const data = Number(h.l1Bytes) ? `${size(h.l1Bytes)} ${h.l1Ways}-way first level for each CPU` : 'no first level';
  // A recording of sim agent 0.18.0 has no instruction cache (no l1iBytes at all).
  const code = h.l1iBytes === undefined ? '' : Number(h.l1iBytes) ? ` (and ${size(h.l1iBytes)} ${h.l1iWays}-way for its code)` : ' (code not modelled)';
  const l1 = data + code;
  const llc = Number(h.llcBytes) ? `${size(h.llcBytes)} ${h.llcWays}-way last level shared` : 'no last level';
  return `${l1}, ${llc}, ${h.lineBytes}-byte lines`;
}

/**
 * The file the agent wrote (memtrace.save).
 * Returns { header, count, insns, vns, address (Float64Array each), cpu, write (Uint8Array each) }.
 */
function parse(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.toString('latin1', 0, 8) !== MAGIC) throw new Error('not a memory traffic file (it does not start with VPMTRC01)');
  const len = buf.readUInt32LE(8);
  if (12 + len > buf.length) throw new Error('the memory traffic file is cut short');
  let header;
  try { header = JSON.parse(buf.toString('utf8', 12, 12 + len)); } catch (e) { throw new Error(`the header of the memory traffic file is not JSON: ${e.message}`); }
  if (!header || header.format !== 'vp-memtrace') throw new Error('the header of the memory traffic file is not a vp-memtrace header');
  const body = buf.length - 12 - len;
  if (body % RECORD) throw new Error('the memory traffic file is cut short');
  const count = body / RECORD;
  const insns = new Float64Array(count);
  const vns = new Float64Array(count);
  const address = new Float64Array(count);
  const cpu = new Uint8Array(count);
  const write = new Uint8Array(count);
  const u64 = (o) => buf.readUInt32LE(o) + buf.readUInt32LE(o + 4) * 4294967296;
  const mask = (Number(header.lineBytes) || 64) - 1;
  for (let i = 0, o = 12 + len; i < count; i++, o += RECORD) {
    insns[i] = u64(o);
    vns[i] = u64(o + 8);
    const low = buf.readUInt32LE(o + 16);
    address[i] = (low - (low & mask)) + buf.readUInt32LE(o + 20) * 4294967296; // the low bits carry cpu and direction
    write[i] = low & 1;
    cpu[i] = (low >>> 1) & 31;
  }
  return { header, count, insns, vns, address, cpu, write };
}

function clockOf(opts) {
  const clock = opts.clock === 'virtual' ? 'virtual' : 'instructions';
  const mips = opts.mips === undefined || opts.mips === null || opts.mips === '' ? 1000 : Number(opts.mips);
  if (clock === 'instructions' && !(mips > 0)) throw new Error('the speed (million instructions a second) must be greater than 0');
  const scale = opts.timeScale === undefined || opts.timeScale === null || opts.timeScale === '' ? 1 : Number(opts.timeScale);
  if (!(scale > 0)) throw new Error('timeScale must be greater than 0');
  return { clock, mips, scale };
}

/**
 * The time of every record in ns, from 0.
 * clock 'instructions' (default): each CPU's own count of executed instructions
 * at `mips` million instructions a second (default 1000: 1 ns each), from the
 * count it had when recording was cleared. A CPU that sleeps makes no time.
 * clock 'virtual': QEMU's virtual clock (which follows the host's, so it
 * depends on how fast the simulation ran), times `timeScale`.
 */
function times(trace, opts = {}) {
  const { clock, mips, scale } = clockOf(opts);
  const t = new Float64Array(trace.count);
  if (clock === 'virtual') {
    const from = Number(trace.header.fromNs) || 0;
    for (let i = 0; i < trace.count; i++) t[i] = Math.max(0, trace.vns[i] - from) * scale;
    return t;
  }
  const start = new Map((trace.header.cpus || []).map((c) => [Number(c.cpu), Number(c.insnsFrom) || 0]));
  for (let i = 0; i < trace.count; i++) t[i] = Math.max(0, trace.insns[i] - (start.get(trace.cpu[i]) || 0)) * 1000 / mips;
  return t;
}

/**
 * The RAM of a platform (core.analyze's result): the regions of its gs_memory
 * modules that are not background memories, [{ name, start, size }] (numbers).
 */
function ramRegions(analysis) {
  const types = new Map(analysis.instances.map((i) => [i.name, i.type]));
  return analysis.memoryMap.filter((r) => types.get(r.instance) === 'gs_memory' && !(r.priority > 0))
    .map((r) => ({ name: r.instance, start: Number(r.start), size: Number(r.size) }));
}

/**
 * The replay file.
 * opts: regions (ramRegions: records outside them are left out, and the origin
 *   defaults to the start of the region with the most records); clock, mips, timeScale (see times); cpus (array of CPU numbers; default
 *   all); origin (the address that becomes `base`; default the lowest line
 *   recorded), base, span (where the addresses go: base + (address - origin),
 *   wrapped at span; span 0: no wrap); fromNs, untilNs (keep this part of the
 *   converted time); title.
 * Returns { text, lines, reads, writes, bytes, spanNs, mbps, origin, cpus, outside (records left out as not in RAM), region }.
 * Throws when nothing is left.
 */
function toReplay(trace, opts = {}) {
  const t = times(trace, opts);
  const want = opts.cpus && opts.cpus.length ? new Set(opts.cpus.map(Number)) : null;
  const from = opts.fromNs === undefined || opts.fromNs === null || opts.fromNs === '' ? 0 : Number(opts.fromNs);
  const until = opts.untilNs === undefined || opts.untilNs === null || opts.untilNs === '' ? Infinity : Number(opts.untilNs);
  if (!(from >= 0) || !(until > from)) throw new Error('the time window is empty');
  const regions = opts.regions && opts.regions.length ? opts.regions : null;
  const hits = regions ? regions.map(() => 0) : [];
  let outside = 0;
  const idx = [];
  for (let i = 0; i < trace.count; i++) {
    if ((want && !want.has(trace.cpu[i])) || t[i] < from || t[i] > until) continue;
    if (regions) {
      const a = trace.address[i];
      const k = regions.findIndex((r) => a >= r.start && a < r.start + r.size);
      if (k < 0) { outside++; continue; }
      hits[k]++;
    }
    idx.push(i);
  }
  if (!idx.length) throw new Error(outside ? 'no record is left: none of them is in the platform\'s RAM' : 'no record is left: nothing reached the memory in that part of the recording');
  idx.sort((a, b) => t[a] - t[b] || a - b);
  let low = Infinity;
  for (const i of idx) if (trace.address[i] < low) low = trace.address[i];
  const region = regions ? regions[hits.indexOf(Math.max(...hits))] : null;
  const origin = opts.origin === undefined || opts.origin === null || opts.origin === '' ? BigInt(region ? region.start : low) : BigInt(opts.origin);
  const base = BigInt(opts.base || 0);
  const span = BigInt(opts.span || 0);
  const line = Number(trace.header.lineBytes) || 64;
  if (span && span < BigInt(line)) throw new Error('the span is smaller than one line');
  const lineN = BigInt(line);
  const out = [];
  let reads = 0;
  let writes = 0;
  const t0 = t[idx[0]];
  for (const i of idx) {
    let off = BigInt(trace.address[i]) - origin;
    if (off < 0n) {
      if (!span) throw new Error(`address 0x${BigInt(trace.address[i]).toString(16)} is below the origin 0x${origin.toString(16)}`);
      off = ((off % span) + span) % span;
    }
    if (span) off = (off % span) / lineN * lineN;
    if (trace.write[i]) writes++; else reads++;
    out.push(`${(t[i] - t0).toFixed(1)},${trace.write[i] ? 'W' : 'R'},0x${(base + off).toString(16)},${line}`);
  }
  const spanNs = t[idx[idx.length - 1]] - t0;
  const bytes = idx.length * line;
  const { clock, mips, scale } = clockOf(opts);
  const cpus = [...new Set(idx.map((i) => trace.cpu[i]))].sort((a, b) => a - b);
  const header = [
    `# traffic_gen replay file: time_ns,R|W,address,length${opts.title ? ` — ${opts.title}` : ''}`,
    `# memory traffic of guest software behind a cache model: ${describeGeometry(trace.header)}`,
    `# ${reads} line reads and ${writes} line writes of CPU ${cpus.join(', ')}; time from ${clock === 'virtual' ? `QEMU's virtual clock${scale !== 1 ? ` scaled by ${scale}` : ''}` : `the instructions each CPU executed at ${mips} million a second`}`,
    `# addresses from 0x${base.toString(16)}${span ? ` within 0x${span.toString(16)} bytes` : ''} (0x${origin.toString(16)} of the guest is 0x${base.toString(16)})`,
  ];
  return {
    text: header.concat(out).join('\n') + '\n', lines: out.length, reads, writes, bytes, spanNs,
    mbps: spanNs > 0 ? bytes / (spanNs / 1e9) / 1e6 : 0, origin: `0x${origin.toString(16)}`, cpus, outside, region: region ? region.name : null,
  };
}

/**
 * What the recording says: per CPU and in all.
 * Returns { geometry (text), lost (records the ring dropped), cpus: [{ cpu,
 *   insns, loads, stores, l1Misses, l1MissRate, fetches (lines of code run), l1iMisses, l1iMissRate, reads, writes, mpki (line reads
 *   per 1000 instructions), readMBps, writeMBps }], total: the same summed,
 *   spanNs, footprintBytes (distinct lines in the stored records), clock, mips }.
 * The MB/s are at the clock chosen (see times).
 */
function summary(trace, opts = {}) {
  const { clock, mips, scale } = clockOf(opts);
  const h = trace.header;
  const line = Number(h.lineBytes) || 64;
  const wall = Math.max(0, (Number(h.untilNs) || 0) - (Number(h.fromNs) || 0)) * scale;
  const rows = [];
  const total = { cpu: 'all', insns: 0, loads: 0, stores: 0, l1Misses: 0, fetches: 0, l1iMisses: 0, reads: 0, writes: 0 };
  const code = Number(h.l1iBytes) > 0;
  let longest = 0;
  for (const c of h.cpus || []) {
    const insns = Math.max(0, Number(c.insns) - Number(c.insnsFrom));
    const ns = clock === 'virtual' ? wall : insns * 1000 / mips;
    longest = Math.max(longest, ns);
    const row = {
      cpu: Number(c.cpu), insns, loads: Number(c.loads), stores: Number(c.stores), l1Misses: Number(c.l1Misses),
      fetches: Number(c.fetches) || 0, l1iMisses: Number(c.l1iMisses) || 0, reads: Number(c.reads), writes: Number(c.writes), ns,
    };
    for (const k of ['insns', 'loads', 'stores', 'l1Misses', 'fetches', 'l1iMisses', 'reads', 'writes']) total[k] += row[k];
    rows.push(row);
  }
  total.ns = longest;
  const finish = (r) => {
    const acc = r.loads + r.stores;
    r.l1MissRate = acc ? r.l1Misses / acc : 0;
    r.l1iMissRate = r.fetches ? r.l1iMisses / r.fetches : 0;
    r.mpki = r.insns ? r.reads / (r.insns / 1000) : 0;
    r.readMBps = r.ns > 0 ? r.reads * line / (r.ns / 1e9) / 1e6 : 0;
    r.writeMBps = r.ns > 0 ? r.writes * line / (r.ns / 1e9) / 1e6 : 0;
    return r;
  };
  rows.forEach(finish);
  finish(total);
  const seen = new Set();
  for (let i = 0; i < trace.count; i++) seen.add(trace.address[i]);
  return {
    geometry: describeGeometry(h), lost: Math.max(0, (Number(h.records) || 0) - trace.count), cpus: rows, total,
    spanNs: longest, footprintBytes: seen.size * line, clock, mips, lineBytes: line, code,
  };
}

const num = (v, d = 0) => Number(v).toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });

/** The summary as Markdown; replay: toReplay's result (optional), files: { trace, replay } names to mention. */
function markdown(s, replay, files = {}) {
  const out = ['# Memory traffic', ''];
  out.push(`Cache model: ${s.geometry}.`, '');
  out.push(s.clock === 'virtual'
    ? 'Time is QEMU\'s virtual clock: it follows the host\'s, so the rates depend on how fast the simulation ran.'
    : `Time is counted in executed instructions, at ${num(s.mips)} million a second for each CPU; a CPU that sleeps makes no time.`, '');
  const codeHead = s.code ? ' Instruction-cache misses |' : '';
  out.push(`| CPU | Instructions | Loads | Stores | First-level misses |${codeHead} Line reads from memory | Line writes to memory | Reads per 1000 instructions | Read MB/s | Write MB/s |`);
  out.push(`|---|---:|---:|---:|---:|${s.code ? '---:|' : ''}---:|---:|---:|---:|---:|`);
  for (const r of s.cpus.concat(s.cpus.length > 1 ? [s.total] : [])) {
    const codeCell = s.code ? ` ${num(r.l1iMisses)} (${num(r.l1iMissRate * 100, 2)}%) |` : '';
    out.push(`| ${r.cpu} | ${num(r.insns)} | ${num(r.loads)} | ${num(r.stores)} | ${num(r.l1Misses)} (${num(r.l1MissRate * 100, 1)}%) |${codeCell} ${num(r.reads)} | ${num(r.writes)} | ${num(r.mpki, 2)} | ${num(r.readMBps, 1)} | ${num(r.writeMBps, 1)} |`);
  }
  if (s.code) out.push('', 'The line reads include the code the CPUs ran: a miss of the instruction cache is a read like a miss of the data cache. Its rate is counted in lines of code run.');
  out.push('');
  out.push(`The stored records touch ${size(s.footprintBytes)} of memory (${num(s.footprintBytes / s.lineBytes)} lines).`);
  if (s.lost) out.push('', `**${num(s.lost)} records were dropped**: the buffer keeps the newest ones. The counts above cover the whole recording; the replay file only the part that was kept.`);
  if (replay) {
    out.push('', '## Replay file', '');
    out.push(`${num(replay.lines)} accesses (${num(replay.reads)} reads, ${num(replay.writes)} writes), ${num(replay.bytes / 1048576, 1)} MiB over ${num(replay.spanNs / 1000, 1)} µs: ${num(replay.mbps, 1)} MB/s on average.`);
    if (replay.outside) out.push('', `${num(replay.outside)} records outside the platform's RAM were left out.`);
    if (files.replay) out.push('', `Give it to a \`traffic_gen\` of a performance platform: \`"replay": "\${TOP}${files.replay}"\`.`);
  }
  out.push('', `Not in these numbers: ${s.code ? '' : 'instruction fetches, '}the accesses of devices (DMA), and prefetching. The caches are a model with LRU replacement; a real processor's differ.`);
  return out.join('\n') + '\n';
}

module.exports = { MAGIC, MIN_AGENT, geometryProblem, agentParams, size, parseSize, describeGeometry, ramRegions, parse, times, toReplay, summary, markdown };

'use strict';
// A bus trace (AXI or alike) as text, one transaction a row, turned into
// traffic_gen replay files (the perf models of QBox's
// systemc-components/perf): time_ns,R|W,address,length, one file for each
// master. No VS Code dependency.
//
// The format is not fixed: the columns are found by their names (or given),
// in any order, separated by commas, semicolons, tabs or spaces. What a row
// must tell: when, read or write, the address, and how many bytes (as bytes,
// or as AXI's len and size). An id or the master's name is optional and
// decides how the trace is split.

const ROLES = ['time', 'dir', 'address', 'bytes', 'len', 'size', 'id', 'master'];
const NEEDED = ['time', 'dir', 'address'];

// Column names (lower case, letters and digits only) for each role, in order of preference.
const ALIASES = {
  time: ['timens', 'timeps', 'timeus', 'timems', 'times', 'time', 'timestamp', 'ts', 't', 'ns', 'ps', 'us', 'tick', 'ticks', 'cycle', 'cycles', 'clk'],
  dir: ['dir', 'direction', 'rw', 'rnw', 'wnr', 'write', 'wr', 'iswrite', 'op', 'cmd', 'command', 'type', 'access', 'channel', 'chan', 'kind'],
  address: ['address', 'addr', 'axaddr', 'araddr', 'awaddr', 'paddr', 'haddr', 'adr'],
  bytes: ['bytes', 'nbytes', 'length', 'lengthbytes', 'bytecount', 'count', 'datalen', 'totalbytes'],
  len: ['len', 'axlen', 'arlen', 'awlen', 'burstlen', 'blen', 'beats', 'nbeats'],
  size: ['size', 'axsize', 'arsize', 'awsize', 'bsize'],
  id: ['id', 'axid', 'arid', 'awid', 'tid', 'txid', 'tag'],
  master: ['master', 'initiator', 'source', 'src', 'port', 'ip', 'name', 'manager'],
};
const UNITS = { fs: 1e-6, ps: 1e-3, ns: 1, us: 1e3, 'µs': 1e3, ms: 1e6, s: 1e9 };
const TIME_UNITS = ['ps', 'ns', 'us', 'ms', 's', 'cycles'];
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

function splitter(line) {
  if (line.includes('\t')) return (l) => l.split('\t').map((x) => x.trim());
  if (line.includes(',')) return (l) => l.split(',').map((x) => x.trim());
  if (line.includes(';')) return (l) => l.split(';').map((x) => x.trim());
  return (l) => l.trim().split(/\s+/);
}
const delimiterName = (line) => (line.includes('\t') ? 'tab' : line.includes(',') ? 'comma' : line.includes(';') ? 'semicolon' : 'space');

/** The data lines of the text and, when the first one is a header, its cells. */
function rowsOf(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim() && !/^\s*(#|\/\/)/.test(l));
  if (!lines.length) throw new Error('the file has no rows');
  const split = splitter(lines[0]);
  const first = split(lines[0]).map((c) => c.replace(/^"|"$/g, ''));
  // A header: no cell of the first row is a plain number (a time always is one).
  const header = first.some((c) => /^[+-]?(0x[0-9a-f]+|\d+(\.\d+)?(e[+-]?\d+)?)$/i.test(c)) ? null : first;
  return { lines, split, header, delimiter: delimiterName(lines[0]) };
}

/**
 * Which column is which: { role: index (from 0) } for the roles found.
 * given: { role: column name or number from 1 } overrides the guess.
 */
function columnsOf(header, given = {}, width = 0) {
  const cols = {};
  const names = header ? header.map(norm) : [];
  for (const role of ROLES) {
    const g = given[role];
    if (g === undefined || g === null || g === '') continue;
    if (/^\d+$/.test(String(g)) && !(header && names.includes(norm(g)))) {
      const k = Number(g) - 1;
      if (k < 0 || (width && k >= width)) throw new Error(`column ${g} for ${role}: the rows have ${width} columns`);
      cols[role] = k;
    } else {
      const k = names.indexOf(norm(g));
      if (k < 0) throw new Error(`no column named ${g} for ${role}${header ? ` (the file has ${header.join(', ')})` : ': the file has no header row, give column numbers'}`);
      cols[role] = k;
    }
  }
  if (header) {
    const taken = new Set(Object.values(cols));
    for (const role of ROLES) {
      if (cols[role] !== undefined || given[role] === false) continue;
      for (const a of ALIASES[role]) {
        const k = names.indexOf(a);
        if (k >= 0 && !taken.has(k)) { cols[role] = k; taken.add(k); break; }
      }
    }
  } else if (!Object.keys(given).length) {
    // No header and nothing said: the order of a replay file, then an id.
    ['time', 'dir', 'address', 'bytes', 'id'].forEach((r, k) => { if (!width || k < width) cols[r] = k; });
  }
  return cols;
}

/** The unit a time column's name tells ('time_ps', 'time (us)', 'cycle'), or null. */
function unitOfName(name) {
  const n = norm(name || '');
  if (/^(cycle|cycles|clk|tick|ticks)$/.test(n)) return 'cycles';
  const m = /(fs|ps|ns|us|ms)$/.exec(n);
  if (m) return m[1];
  return n === 'times' ? 's' : null;
}

function direction(v, role) {
  const s = String(v).toLowerCase();
  if (role === 'rnw') return s === '1' || s === 'r' || s === 'read' ? 'R' : s === '0' || s === 'w' || s === 'write' ? 'W' : null;
  if (/^(r|rd|read|ar|load|get|in)$/.test(s)) return 'R';
  if (/^(w|wr|write|aw|store|put|out)$/.test(s)) return 'W';
  if (s === '0' || s === 'false') return 'R';
  if (s === '1' || s === 'true') return 'W';
  return null;
}

/**
 * Parse a trace.
 * opts: columns ({ role: name or number from 1 }), timeUnit ('ps', 'ns', 'us',
 *   'ms', 's', 'cycles'; default: what the column's name says, else ns),
 *   clockMhz (for cycles), addressRadix ('hex', 'dec'; default: found out),
 *   dataBytes (bytes a beat when the trace has len but no size).
 * Returns { count, time (Float64Array, ns), write (Uint8Array), address
 *   (BigUint64Array), bytes (Uint32Array), group (Int32Array into names),
 *   names (the masters or ids; ['all'] when the trace has neither), by
 *   ('master', 'id' or null), header, columns ({ role: column name or number }),
 *   delimiter, timeUnit, addressRadix, lengthFrom (text), skipped (rows left
 *   out), channelRows (rows of the data and response channels left out),
 *   notes: [text] }.
 * Throws with what is missing: the error has `.missing` (roles) and `.header`.
 */
function parse(text, opts = {}) {
  const { lines, split, header, delimiter } = rowsOf(text);
  const data = header ? lines.slice(1) : lines;
  if (!data.length) throw new Error('the file has a header and no rows');
  const width = split(data[0]).length;
  const cols = columnsOf(header, opts.columns || {}, width);
  const haveLength = cols.bytes !== undefined || cols.len !== undefined || cols.size !== undefined;
  const missing = NEEDED.filter((r) => cols[r] === undefined).concat(haveLength ? [] : ['bytes']);
  if (missing.length) {
    const e = new Error(`cannot tell which column is the ${missing.map((m) => ({ time: 'time', dir: 'direction (read or write)', address: 'address', bytes: 'length in bytes (or len and size)' }[m])).join(', the ')}`
      + (header ? `; the file has ${header.join(', ')}` : '; the file has no header row'));
    throw Object.assign(e, { missing, header, width });
  }
  const colName = (k) => (header ? header[k] : String(k + 1));
  const notes = [];

  // Time
  let unit = opts.timeUnit || (header && unitOfName(header[cols.time])) || 'ns';
  if (!TIME_UNITS.includes(unit) && unit !== 'fs') throw new Error(`time unit ${unit}: one of ${TIME_UNITS.join(', ')}`);
  let perUnit;
  if (unit === 'cycles') {
    const mhz = Number(opts.clockMhz);
    if (!(mhz > 0)) throw new Error('the time is in clock cycles: give the clock in MHz');
    perUnit = 1000 / mhz;
  } else perUnit = UNITS[unit];

  // Length
  let lengthFrom;
  const lenIsBeats = cols.len !== undefined && header && /beats$/.test(norm(header[cols.len]));
  let beat = 0;
  if (cols.bytes !== undefined) lengthFrom = `bytes in ${colName(cols.bytes)}`;
  else if (cols.len !== undefined && cols.size !== undefined) lengthFrom = `(${colName(cols.len)}${lenIsBeats ? '' : ' + 1'}) beats of 2^${colName(cols.size)} bytes`;
  else if (cols.len !== undefined) {
    beat = Number(opts.dataBytes);
    if (!(Number.isInteger(beat) && beat > 0)) {
      const e = new Error(`the trace has ${colName(cols.len)} (beats) and no size: give the bytes of a beat (the data width in bytes)`);
      throw Object.assign(e, { needs: 'dataBytes' });
    }
    lengthFrom = `(${colName(cols.len)}${lenIsBeats ? '' : ' + 1'}) beats of ${beat} bytes`;
  } else { cols.bytes = cols.size; delete cols.size; lengthFrom = `bytes in ${colName(cols.bytes)}`; }

  // Address radix: 0x anywhere or a hex digit anywhere means hex without prefix is hex too.
  let radix = opts.addressRadix || null;
  if (radix && radix !== 'hex' && radix !== 'dec') throw new Error('addressRadix is hex or dec');
  const cells = new Array(data.length);
  let channel = false;
  for (let i = 0; i < data.length; i++) {
    const c = split(data[i]);
    cells[i] = c;
    const a = c[cols.address];
    if (!radix && a !== undefined && (/^0x/i.test(a) || /[a-f]/i.test(a) || /^[0-9a-f]+h$/i.test(a))) radix = 'hex';
    if (!channel && c[cols.dir] !== undefined && /^(ar|aw)$/i.test(c[cols.dir])) channel = true;
  }
  if (!radix) { radix = 'dec'; notes.push('the addresses have no 0x and no hex digit: read as decimal (say so if they are hex)'); }
  const dirRole = header && /^(rnw)$/.test(norm(header[cols.dir])) ? 'rnw' : 'dir';
  const by = cols.master !== undefined ? 'master' : cols.id !== undefined ? 'id' : null;
  const byCol = by ? cols[by] : -1;

  const n = data.length;
  const time = new Float64Array(n);
  const write = new Uint8Array(n);
  const address = new BigUint64Array(n);
  const bytes = new Uint32Array(n);
  const group = new Int32Array(n);
  const names = [];
  const index = new Map();
  let count = 0;
  let skipped = 0;
  let channelRows = 0;
  let firstBad = null;
  for (let i = 0; i < n; i++) {
    const c = cells[i];
    const bad = (why) => { skipped++; if (!firstBad) firstBad = `row ${i + (header ? 2 : 1)}: ${why}`; };
    const d = c[cols.dir];
    if (channel && d !== undefined && /^(r|w|b)$/i.test(d)) { channelRows++; continue; }
    const rw = d === undefined ? null : direction(d, dirRole);
    if (!rw) { bad(`${d === undefined ? 'no' : `"${d}" is not a`} direction`); continue; }
    // time: a number, or a number with its own unit
    const tm = /^([+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*(fs|ps|ns|us|µs|ms|s)?$/i.exec(c[cols.time] || '');
    if (!tm) { bad(`"${c[cols.time]}" is not a time`); continue; }
    const t = Number(tm[1]) * (tm[2] ? UNITS[tm[2].toLowerCase()] : perUnit);
    let a;
    try {
      let s = (c[cols.address] || '').replace(/_/g, '');
      if (/^[0-9a-f]+h$/i.test(s)) s = `0x${s.slice(0, -1)}`;
      a = /^0x/i.test(s) ? BigInt(s) : radix === 'hex' ? BigInt(`0x${s}`) : BigInt(s);
    } catch (e) { bad(`"${c[cols.address]}" is not an address`); continue; }
    let len;
    if (cols.bytes !== undefined) len = Number(c[cols.bytes]);
    else {
      const beats = Number(c[cols.len]) + (lenIsBeats ? 0 : 1);
      len = cols.size !== undefined ? beats * 2 ** Number(c[cols.size]) : beats * beat;
    }
    if (!(Number.isInteger(len) && len > 0 && len < 2 ** 32)) { bad('the length is not a whole number of bytes above 0'); continue; }
    let g = 0;
    if (by) {
      const key = c[byCol] === undefined || c[byCol] === '' ? '?' : c[byCol];
      g = index.get(key);
      if (g === undefined) { g = names.length; names.push(key); index.set(key, g); }
    }
    time[count] = t; write[count] = rw === 'W' ? 1 : 0; address[count] = BigInt.asUintN(64, a); bytes[count] = len; group[count] = g;
    count++;
  }
  if (!by) names.push('all');
  if (!count) throw new Error(`no row could be read${firstBad ? ` (${firstBad})` : ''}`);
  if (skipped) notes.push(`${skipped} row${skipped === 1 ? '' : 's'} left out (${firstBad})`);
  if (channelRows) notes.push(`${channelRows} rows of the data and response channels (R, W, B) left out: a transaction is its AR or AW row`);
  const columns = {};
  for (const r of Object.keys(cols)) columns[r] = colName(cols[r]);
  return {
    count, time: time.subarray(0, count), write: write.subarray(0, count), address: address.subarray(0, count),
    bytes: bytes.subarray(0, count), group: group.subarray(0, count), names, by, header, columns, delimiter,
    timeUnit: unit, addressRadix: radix, lengthFrom, skipped, channelRows, notes,
  };
}

const pow2Up = (n) => { let p = 1; while (p < n) p *= 2; return p; };

/**
 * What each master (or id) of the trace does.
 * Returns [{ index, name, count, reads, writes, bytes, fromNs, untilNs, spanNs,
 *   mbps (mean), peakMBps (the busiest hundredth of the trace), readRatio,
 *   burstBytes (the most common length), maxBytes, low, high (addresses, BigInt),
 *   sequential (share of accesses that start where the one before ended),
 *   suggestion: traffic_gen parameters that look like it }], busiest first.
 */
function groups(trace) {
  const g = trace.names.map((name, index) => ({
    index, name, count: 0, reads: 0, writes: 0, bytes: 0, fromNs: Infinity, untilNs: -Infinity,
    maxBytes: 0, low: null, high: null, lens: new Map(), follow: 0, last: null, order: [],
  }));
  let t0 = Infinity;
  let t1 = -Infinity;
  for (let i = 0; i < trace.count; i++) {
    const x = g[trace.group[i]];
    const t = trace.time[i];
    const a = trace.address[i];
    const len = trace.bytes[i];
    if (t < t0) t0 = t;
    if (t > t1) t1 = t;
    x.count++;
    if (trace.write[i]) x.writes++; else x.reads++;
    x.bytes += len;
    if (t < x.fromNs) x.fromNs = t;
    if (t > x.untilNs) x.untilNs = t;
    if (len > x.maxBytes) x.maxBytes = len;
    if (x.low === null || a < x.low) x.low = a;
    const end = a + BigInt(len);
    if (x.high === null || end > x.high) x.high = end;
    x.lens.set(len, (x.lens.get(len) || 0) + 1);
    if (x.last !== null && a === x.last) x.follow++;
    x.last = end;
    x.order.push(i);
  }
  const whole = Math.max(t1 - t0, 0);
  const bin = whole > 0 ? whole / 100 : 0;
  const out = [];
  for (const x of g) {
    if (!x.count) continue;
    const spanNs = x.untilNs - x.fromNs;
    let peak = 0;
    if (bin > 0) {
      const b = new Float64Array(101);
      for (const i of x.order) b[Math.min(100, Math.floor((trace.time[i] - t0) / bin))] += trace.bytes[i];
      for (const v of b) if (v > peak) peak = v;
      peak = peak / (bin / 1e9) / 1e6;
    }
    // The rate over the whole trace: a master that is silent at the ends is still that slow on average.
    const mbps = whole > 0 ? x.bytes / (whole / 1e9) / 1e6 : 0;
    let burstBytes = 0;
    let most = 0;
    for (const [len, c] of x.lens) if (c > most || (c === most && len > burstBytes)) { most = c; burstBytes = len; }
    const sequential = x.count > 1 ? x.follow / (x.count - 1) : 0;
    const readRatio = x.reads / x.count;
    const range = Number(x.high - x.low);
    const r = {
      index: x.index, name: x.name, count: x.count, reads: x.reads, writes: x.writes, bytes: x.bytes,
      fromNs: x.fromNs, untilNs: x.untilNs, spanNs, mbps, peakMBps: peak, readRatio, burstBytes, maxBytes: x.maxBytes,
      low: x.low, high: x.high, sequential,
    };
    r.suggestion = {
      address: `0x${x.low.toString(16)}`, size: `0x${pow2Up(Math.max(range, burstBytes)).toString(16)}`,
      pattern: sequential >= 0.7 ? 'sequential' : 'random', burst_bytes: burstBytes,
      read_ratio: Math.round(readRatio * 100) / 100, rate_mbps: Math.max(1, Math.round(mbps)),
    };
    out.push(r);
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

/** A group's name as part of a file name. */
function fileLabel(trace, index) {
  const raw = String(trace.names[index]);
  const safe = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'x';
  return trace.by === 'id' ? `id${safe}` : safe;
}

/**
 * The replay file of one master (or of all: group undefined).
 * opts: group (index into names), base, origin, span (addresses become base +
 *   (address - origin), wrapped at span; without base they stay as they are),
 *   timeScale, fromNs, untilNs (of the trace's own time, from its first row),
 *   title.
 * Times count from the first row of the whole trace, so that the files of
 * several masters stay in step.
 * Returns { text, lines, reads, writes, bytes, spanNs, mbps } or null when the
 * choice leaves nothing.
 */
function toReplay(trace, opts = {}) {
  const scale = Number(opts.timeScale === undefined || opts.timeScale === '' ? 1 : opts.timeScale);
  if (!(scale > 0)) throw new Error('timeScale must be greater than 0');
  let t0 = Infinity;
  for (let i = 0; i < trace.count; i++) if (trace.time[i] < t0) t0 = trace.time[i];
  const from = opts.fromNs === undefined || opts.fromNs === null || opts.fromNs === '' ? 0 : Number(opts.fromNs);
  const until = opts.untilNs === undefined || opts.untilNs === null || opts.untilNs === '' ? Infinity : Number(opts.untilNs);
  if (!(from >= 0) || !(until > from)) throw new Error('the time window is empty');
  const move = opts.base !== undefined && opts.base !== null && opts.base !== '';
  const base = move ? BigInt(opts.base) : 0n;
  const span = BigInt(opts.span || 0);
  let low = 0n;
  const idx = [];
  for (let i = 0; i < trace.count; i++) {
    if (opts.group !== undefined && opts.group !== null && trace.group[i] !== opts.group) continue;
    const t = trace.time[i] - t0;
    if (t < from || t > until) continue;
    idx.push(i);
  }
  if (!idx.length) return null;
  // The origin is the same for every master unless given: the lowest address of the whole trace.
  if (move) {
    if (opts.origin !== undefined && opts.origin !== null && opts.origin !== '') low = BigInt(opts.origin);
    else { low = trace.address[0]; for (let i = 1; i < trace.count; i++) if (trace.address[i] < low) low = trace.address[i]; }
  }
  idx.sort((a, b) => trace.time[a] - trace.time[b] || a - b);
  const out = [];
  let reads = 0;
  let writes = 0;
  let bytes = 0;
  for (const i of idx) {
    let a = trace.address[i];
    if (move) {
      let off = a - low;
      if (off < 0n) {
        if (!span) throw new Error(`address 0x${a.toString(16)} is below the origin 0x${low.toString(16)}`);
        off = ((off % span) + span) % span;
      }
      if (span) {
        if (BigInt(trace.bytes[i]) > span) throw new Error('the span is smaller than one access');
        off %= span;
        if (off + BigInt(trace.bytes[i]) > span) off = 0n;
      }
      a = base + off;
    }
    if (trace.write[i]) writes++; else reads++;
    bytes += trace.bytes[i];
    out.push(`${((trace.time[i] - t0 - from) * scale).toFixed(1)},${trace.write[i] ? 'W' : 'R'},0x${a.toString(16)},${trace.bytes[i]}`);
  }
  const spanNs = (trace.time[idx[idx.length - 1]] - trace.time[idx[0]]) * scale;
  const who = opts.group === undefined || opts.group === null ? 'every master' : `${trace.by || 'master'} ${trace.names[opts.group]}`;
  const header = [
    `# traffic_gen replay file: time_ns,R|W,address,length${opts.title ? ` — ${opts.title}` : ''}`,
    `# ${reads} reads and ${writes} writes of ${who} in a bus trace; times from the trace's first row${scale !== 1 ? `, scaled by ${scale}` : ''}`,
    move ? `# addresses from 0x${base.toString(16)}${span ? ` within 0x${span.toString(16)} bytes` : ''} (0x${low.toString(16)} of the trace is 0x${base.toString(16)})` : '# addresses as in the trace',
  ];
  return { text: header.concat(out).join('\n') + '\n', lines: out.length, reads, writes, bytes, spanNs, mbps: spanNs > 0 ? bytes / (spanNs / 1e9) / 1e6 : 0 };
}

/**
 * Every master's replay file.
 * Returns [{ index, name, label (for the file name), replay (toReplay's result) }], masters with nothing left out.
 */
function replays(trace, opts = {}) {
  const out = [];
  const seen = new Set();
  for (const g of groups(trace)) {
    const replay = toReplay(trace, Object.assign({}, opts, { group: g.index }));
    if (!replay) continue;
    let label = fileLabel(trace, g.index);
    for (let k = 2; seen.has(label.toLowerCase()); k++) label = `${fileLabel(trace, g.index)}-${k}`;
    seen.add(label.toLowerCase());
    out.push({ index: g.index, name: g.name, label, replay });
  }
  return out;
}

const num = (v, d = 0) => Number(v).toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });

/** How the trace was read, in a line. */
function describe(trace) {
  const c = trace.columns;
  return `time in ${c.time} (${trace.timeUnit}), direction in ${c.dir}, address in ${c.address} (${trace.addressRadix === 'hex' ? 'hexadecimal' : 'decimal'}), ${trace.lengthFrom}`
    + (trace.by ? `, split by ${trace.by} in ${c[trace.by]}` : ', one master');
}

/** The summary as Markdown; files: [{ name, file }] the replay files written, opts.name the trace's file name. */
function markdown(trace, files = [], opts = {}) {
  const gs = groups(trace);
  const out = [`# Bus trace${opts.name ? `: ${opts.name}` : ''}`, ''];
  out.push(`${num(trace.count)} transactions read: ${describe(trace)}.`, '');
  for (const n of trace.notes) out.push(`- ${n}`);
  if (trace.notes.length) out.push('');
  const who = trace.by === 'id' ? 'Id' : 'Master';
  out.push(`| ${who} | Transactions | Reads | Writes | MiB | Mean MB/s | Peak MB/s | Usual length | Longest | In order | Addresses |`);
  out.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const g of gs) {
    out.push(`| ${g.name} | ${num(g.count)} | ${num(g.reads)} | ${num(g.writes)} | ${num(g.bytes / 1048576, 2)} | ${num(g.mbps, 1)} | ${num(g.peakMBps, 1)} | ${num(g.burstBytes)} | ${num(g.maxBytes)} | ${num(g.sequential * 100)}% | 0x${g.low.toString(16)} – 0x${(g.high - 1n).toString(16)} |`);
  }
  out.push('', 'Mean MB/s is over the whole trace; Peak is the busiest hundredth of it. "In order" is the share of accesses that start where the one before ended.');
  if (files.length) {
    out.push('', '## Replay files', '', 'One for each master; their times count from the same moment, so they can run together. Give each to a `traffic_gen` of a performance platform:', '');
    for (const f of files) out.push(`- ${f.name}: \`"replay": "\${TOP}${f.file}"\``);
    out.push('', 'A `traffic_gen` with a replay file sends the whole file, each access at its time or as soon after as its `max_outstanding` allows; `duration_ns` and `rate_mbps` do not apply, except that `rate_mbps` stays what the master is judged against: set `min_required_mbps` to what it must get (or to 0).');
  }
  out.push('', '## As generated traffic', '', 'When the trace is too short, or only its character matters, these `traffic_gen` parameters make traffic that looks like each master (the mean rate, the usual length, the share of reads, where it goes). Peaks are lost: see `on_ns`, `off_ns` and `peak_mbps` for bursts.', '');
  out.push('```json');
  const sug = {};
  for (const g of gs) sug[fileLabel(trace, g.index)] = g.suggestion;
  out.push(JSON.stringify(sug, null, 2));
  out.push('```');
  out.push('', 'Not in a trace of the address channels: when the responses came back. The replay keeps when each access was sent, which already includes what the traced system made its masters wait.');
  return out.join('\n') + '\n';
}

/** "0x0,0x20000000" or "0x0,0x20000000,0x80000000" (base, span, origin) as toReplay's options; '' keeps the addresses. */
function parseWhere(text) {
  const t = String(text || '').trim();
  if (!t) return {};
  const p = t.split(',').map((x) => x.trim());
  if (p.length > 3 || !p[0]) throw new Error('an address, then optionally the size to wrap at and the trace address that becomes it, separated by commas');
  try { p.forEach((x) => { if (x) BigInt(x); }); } catch (e) { throw new Error('numbers such as 0x40000000'); }
  return { base: p[0], span: p[1] || 0, origin: p[2] || undefined };
}

module.exports = { ROLES, TIME_UNITS, rowsOf, columnsOf, parse, groups, fileLabel, toReplay, replays, describe, markdown, parseWhere };

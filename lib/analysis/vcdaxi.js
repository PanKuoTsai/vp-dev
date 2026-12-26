'use strict';
// AXI transactions out of a waveform: a VCD file of an RTL simulation, with
// the pins of one or more AXI interfaces (AWVALID, AWREADY, AWADDR, ...), read
// into the table that axitrace.js takes: one transaction a row. No VS Code
// dependency.
//
// An interface is a set of signals of one scope whose names differ only in
// the AXI part: <prefix>awvalid<suffix>, <prefix>awready<suffix>, ... (any
// case). A transaction is a handshake on AR or AW: valid and ready both 1 at
// a rising edge of the interface's clock, with the values of before the edge.
// When the R and B channels are there too, each transaction also gets the
// time its response ended (the last R beat, or B), matched by id in order.
//
// Only VCD: FST and FSDB are binary formats of their tools, which can write
// VCD (fst2vcd, fsdb2vcd).

const fs = require('fs');

const PART = /^(.*?)(aw|ar|w|r|b)(valid|ready|addr|len|size|id|last|data)(.*)$/i;
const CLOCK = /^(a?clk|aclk|clock|clk_i|i_clk|.*_aclk|.*_clk|clk.*)$/i;
const SCALE = { s: 1e9, ms: 1e6, us: 1e3, ns: 1, ps: 1e-3, fs: 1e-6 };

/** True when the text (or its start) is a VCD file. */
function isVcd(head) {
  const s = String(head).slice(0, 65536);
  return /^\s*\$(date|version|timescale|comment|scope|var)\b/.test(s) && /\$(var|scope|timescale)\b/.test(s);
}

/** A VCD value ("1", "b1010", "x") as a BigInt, or null when it has x or z. */
function valueOf(v) {
  if (v === '1') return 1n;
  if (v === '0') return 0n;
  if (/[^01]/.test(v)) return null;
  return BigInt('0b' + v);
}

class Extractor {
  /** opts: { clock: signal name to use as every interface's clock, dataBytes: bytes of a beat when there is no size } */
  constructor(opts = {}) {
    this.opts = opts;
    this.scale = 1;                 // ns a time unit
    this.scope = [];
    this.vars = [];                 // { code, name, width, scope: 'a.b' }
    this.header = true;
    this.section = null;
    this.values = new Map();        // code -> string
    this.watch = new Set();
    this.clocks = new Map();        // code -> [interface]
    this.interfaces = [];
    this.now = 0;
    this.changes = [];              // of the current time: [code, value]
    this.rows = [];                 // { t, master, write, address, bytes, id, done }
    this.notes = [];
    this.unknown = 0;
  }

  /** Feed one line of the file. */
  line(l) {
    if (this.header) { this.headerLine(l); return; }
    const c = l.charCodeAt(0);
    if (c === 35) {                 // #time
      this.flush();
      this.now = Number(l.slice(1));
      return;
    }
    if (c === 36 || Number.isNaN(c)) return;   // $dumpvars, $end, empty
    let code; let value;
    if (c === 98 || c === 66) {     // b1010 code
      const sp = l.indexOf(' ');
      if (sp < 0) return;
      value = l.slice(1, sp); code = l.slice(sp + 1).trim();
    } else if (c === 114 || c === 82 || c === 115) return;   // real, string
    else { value = l[0]; code = l.slice(1).trim(); }
    if (this.watch.has(code)) this.changes.push([code, value]);
  }

  headerLine(l) {
    // Sections are "$keyword words... $end"; an id code may itself be "$" or start with it, so split on words.
    for (const w of l.split(/\s+/)) {
      if (!w) continue;
      if (!this.section) { if (w[0] === '$') this.section = [w.slice(1)]; continue; }
      if (w !== '$end') { this.section.push(w); continue; }
      const [key, ...body] = this.section; this.section = null;
      if (key === 'timescale') {
        const t = /^(\d+)([munpf]?s)$/.exec(body.join(''));
        if (!t) throw new Error(`the timescale "${body.join(' ')}" is not one this reads`);
        this.scale = Number(t[1]) * SCALE[t[2]];
      } else if (key === 'scope') this.scope.push(body[body.length - 1]);
      else if (key === 'upscope') this.scope.pop();
      else if (key === 'var') {
        if (body.length >= 4) this.vars.push({ code: body[2], name: body[3], width: Number(body[1]), scope: this.scope.join('.') });
      } else if (key === 'enddefinitions') { this.header = false; this.discover(); return; }
    }
  }

  /** Find the interfaces among the variables. */
  discover() {
    const groups = new Map();
    for (const v of this.vars) {
      const m = PART.exec(v.name);
      if (!m) continue;
      const key = `${v.scope}|${m[1].toLowerCase()}|${m[4].toLowerCase()}`;
      if (!groups.has(key)) groups.set(key, { scope: v.scope, prefix: m[1], suffix: m[4], sig: {} });
      const role = (m[2] + m[3]).toLowerCase();
      if (!groups.get(key).sig[role]) groups.get(key).sig[role] = v;
    }
    const seen = new Map();
    const byScope = (scope) => this.vars.filter((v) => v.scope === scope && v.width === 1);
    for (const g of groups.values()) {
      const s = g.sig;
      const read = s.arvalid && s.arready && s.araddr;
      const write = s.awvalid && s.awready && s.awaddr;
      if (!read && !write) continue;
      const same = [read ? s.arvalid.code + s.araddr.code : '', write ? s.awvalid.code + s.awaddr.code : ''].join('|');
      if (seen.has(same)) { seen.get(same).also.push(g.scope); continue; }
      let clock = null;
      const want = this.opts.clock && String(this.opts.clock).toLowerCase();
      for (let scope = g.scope; ; scope = scope.includes('.') ? scope.slice(0, scope.lastIndexOf('.')) : null) {
        if (scope === null) break;
        const here = byScope(scope);
        clock = want ? here.find((v) => v.name.toLowerCase() === want)
          : here.find((v) => /^aclk$/i.test(v.name) || v.name.toLowerCase() === `${g.prefix}aclk${g.suffix}`.toLowerCase()) || here.find((v) => CLOCK.test(v.name));
        if (clock || !scope) break;
      }
      const tidy = g.prefix.replace(/[_.]+$/, '').replace(/_?axi$/i, '').replace(/^[_.]+/, '');
      const last = g.scope.split('.').pop() || 'axi';
      const beat = s.rdata ? s.rdata.width / 8 : s.wdata ? s.wdata.width / 8 : this.opts.dataBytes;
      const it = {
        name: tidy || last, scope: g.scope, prefix: g.prefix, suffix: g.suffix, sig: s, clock, also: [],
        read: !!read, write: !!write, dataBytes: beat,
        reads: 0, writes: 0, open: { r: new Map(), w: new Map() }, responses: !!(s.rvalid && s.rready) || !!(s.bvalid && s.bready),
        latency: { r: [0, 0], w: [0, 0] }, wasBoth: { ar: false, aw: false, r: false, b: false },
      };
      if (((read && !s.arsize) || (write && !s.awsize)) && !beat && (s.arlen || s.awlen)) {
        throw Object.assign(new Error(`the interface ${it.scope}.${g.prefix}* has the number of beats and neither a size nor a data signal`), { needs: 'dataBytes' });
      }
      seen.set(same, it);
      this.interfaces.push(it);
    }
    if (!this.interfaces.length) {
      throw new Error('no AXI interface in the waveform: it takes signals named like awvalid, awready and awaddr (or arvalid, arready, araddr) in one scope');
    }
    const names = new Map();
    for (const it of this.interfaces) names.set(it.name, (names.get(it.name) || 0) + 1);
    for (const it of this.interfaces) if (names.get(it.name) > 1) it.name = `${it.scope.split('.').pop()}_${it.name}`.replace(/_+$/, '');
    for (const it of this.interfaces) {
      for (const v of Object.values(it.sig)) this.watch.add(v.code);
      if (it.clock) {
        this.watch.add(it.clock.code);
        if (!this.clocks.has(it.clock.code)) this.clocks.set(it.clock.code, []);
        this.clocks.get(it.clock.code).push(it);
      } else this.notes.push(`${it.name}: no clock found in ${it.scope || 'the top scope'} or above it, so a handshake is counted each time valid and ready become 1 together; back-to-back transfers count as one (name the clock to read them all)`);
      if (it.also.length) this.notes.push(`${it.name}: the same wires are also in ${it.also.join(', ')}, read once`);
    }
  }

  bit(v) { return v && this.values.get(v.code) === '1'; }
  num(v) { return v ? valueOf(this.values.get(v.code) || 'x') : null; }

  /** The handshakes of one interface with the values as they are now. */
  sample(it, edge) {
    const s = it.sig;
    const t = this.now * this.scale;
    const fire = (key, valid, ready) => {
      const both = this.bit(valid) && this.bit(ready);
      const was = it.wasBoth[key]; it.wasBoth[key] = both;
      return edge ? both : both && !was;
    };
    const start = (write, addr, len, size, id) => {
      const a = this.num(addr);
      if (a === null) { this.unknown++; return; }
      const n = this.num(len); const z = this.num(size);
      const beats = n === null ? 1 : Number(n) + 1;
      const each = z === null ? (it.dataBytes || 1) : 2 ** Number(z);
      const i = this.num(id);
      const row = { t, master: it.name, write, address: a, bytes: beats * each, id: i === null ? null : Number(i), done: null };
      this.rows.push(row);
      if (write) it.writes++; else it.reads++;
      const q = it.open[write ? 'w' : 'r']; const k = row.id === null ? -1 : row.id;
      if (!q.has(k)) q.set(k, []);
      q.get(k).push(row);
    };
    const end = (write, id) => {
      const q = it.open[write ? 'w' : 'r'];
      const i = this.num(id);
      const list = q.get(i === null ? -1 : Number(i)) || (i !== null && q.get(-1));
      const row = list && list.shift();
      if (!row) return;
      row.done = t;
      const l = it.latency[write ? 'w' : 'r']; l[0] += t - row.t; l[1]++;
    };
    if (it.read && fire('ar', s.arvalid, s.arready)) start(false, s.araddr, s.arlen, s.arsize, s.arid);
    if (it.write && fire('aw', s.awvalid, s.awready)) start(true, s.awaddr, s.awlen, s.awsize, s.awid);
    if (s.rvalid && s.rready && fire('r', s.rvalid, s.rready) && (!s.rlast || this.bit(s.rlast))) end(false, s.rid);
    if (s.bvalid && s.bready && fire('b', s.bvalid, s.bready)) end(true, s.bid);
  }

  /** Apply the changes of the time that just ended. */
  flush() {
    if (!this.changes.length) return;
    // A clock that rises now samples what was there before this time's changes.
    const rising = [];
    for (const [code, value] of this.changes) {
      if (this.clocks.has(code) && value === '1' && this.values.get(code) !== '1') rising.push(code);
    }
    for (const code of rising) for (const it of this.clocks.get(code)) this.sample(it, true);
    for (const [code, value] of this.changes) this.values.set(code, value);
    this.changes.length = 0;
    for (const it of this.interfaces) if (!it.clock) this.sample(it, false);
  }

  /** After the last line. */
  finish() {
    if (this.header) throw new Error('the file ends before $enddefinitions: not a complete VCD');
    this.flush();
    this.rows.sort((a, b) => a.t - b.t);
    if (!this.rows.length) throw new Error(`no transaction on ${this.interfaces.map((i) => i.name).join(', ')}: valid and ready are never 1 together at a clock edge`);
    if (this.unknown) this.notes.push(`${this.unknown} handshake${this.unknown === 1 ? '' : 's'} with an unknown (x or z) address left out`);
    const anyId = this.rows.some((r) => r.id !== null);
    const anyDone = this.rows.some((r) => r.done !== null);
    const head = ['time_ns', 'dir', 'address', 'bytes', 'master'].concat(anyId ? ['id'] : [], anyDone ? ['response_ns'] : []);
    const out = [head.join(',')];
    const f = (x) => (Number.isInteger(x) ? String(x) : x.toFixed(3));
    for (const r of this.rows) {
      const cells = [f(r.t), r.write ? 'W' : 'R', '0x' + r.address.toString(16), r.bytes, r.master];
      if (anyId) cells.push(r.id === null ? '' : r.id);
      if (anyDone) cells.push(r.done === null ? '' : f(r.done - r.t));
      out.push(cells.join(','));
    }
    const mean = (l) => (l[1] ? l[0] / l[1] : null);
    return {
      csv: out.join('\n') + '\n',
      count: this.rows.length,
      fromNs: this.rows[0].t, untilNs: this.rows[this.rows.length - 1].t,
      interfaces: this.interfaces.map((it) => ({
        name: it.name, scope: it.scope, signals: `${it.prefix}*${it.suffix}`, clock: it.clock ? it.clock.name : null,
        reads: it.reads, writes: it.writes, dataBytes: it.dataBytes || null,
        readLatencyNs: mean(it.latency.r), writeLatencyNs: mean(it.latency.w),
        unanswered: [...it.open.r.values(), ...it.open.w.values()].reduce((n, l) => n + l.length, 0),
      })),
      notes: this.notes,
    };
  }
}

/** The transactions of a VCD given as text. See Extractor for opts. */
function extract(text, opts = {}) {
  const x = new Extractor(opts);
  let from = 0;
  for (;;) {
    const nl = text.indexOf('\n', from);
    const l = nl < 0 ? text.slice(from) : text.slice(from, nl);
    x.line(l.charCodeAt(l.length - 1) === 13 ? l.slice(0, -1) : l);
    if (nl < 0) break;
    from = nl + 1;
  }
  return x.finish();
}

/** The same for a file of any size, read a piece at a time. */
function extractFile(file, opts = {}) {
  const x = new Extractor(opts);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let rest = '';
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      const piece = rest + buf.toString('latin1', 0, n);
      const lines = piece.split('\n');
      rest = lines.pop();
      for (const l of lines) x.line(l.charCodeAt(l.length - 1) === 13 ? l.slice(0, -1) : l);
    }
    if (rest) x.line(rest);
  } finally { fs.closeSync(fd); }
  return x.finish();
}

/** True when the file starts like a VCD. */
function isVcdFile(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return isVcd(buf.toString('latin1', 0, n));
  } finally { fs.closeSync(fd); }
}

const num = (x, d = 0) => Number(x).toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });

/** One line for a log or a message. */
function describe(w) {
  return `${num(w.count)} transactions on ${w.interfaces.length} AXI interface${w.interfaces.length === 1 ? '' : 's'} (${w.interfaces.map((i) => i.name).join(', ')}) between ${num(w.fromNs / 1000, 1)} and ${num(w.untilNs / 1000, 1)} µs`;
}

/** A section for the bus trace's summary: what was read out of the waveform. opts.table: the file the transactions were written to. */
function markdown(w, opts = {}) {
  const out = ['## From the waveform', ''];
  out.push(`The transactions were read out of the pins: a handshake on AR or AW (valid and ready both 1 at a rising clock edge) is one transaction${opts.table ? `; they are listed in \`${opts.table}\`` : ''}.`, '');
  const lat = w.interfaces.some((i) => i.readLatencyNs !== null || i.writeLatencyNs !== null);
  out.push(`| Interface | Signals | Clock | Reads | Writes |${lat ? ' Read answered after | Write answered after |' : ''}`);
  out.push(`|---|---|---|---:|---:|${lat ? '---:|---:|' : ''}`);
  const ns = (x) => (x === null ? '' : `${num(x, 1)} ns`);
  for (const i of w.interfaces) {
    out.push(`| ${i.name} | \`${i.scope ? i.scope + '.' : ''}${i.signals}\` | ${i.clock || 'none'} | ${num(i.reads)} | ${num(i.writes)} |${lat ? ` ${ns(i.readLatencyNs)} | ${ns(i.writeLatencyNs)} |` : ''}`);
  }
  if (lat) {
    out.push('', 'Answered after: the mean time from the address handshake to the end of the response (the last R beat, or B), matched by id in order. It is what the traced system took, and a figure to calibrate a model against (Calibrate, with `initiators.<master>.latencyNs.mean`).');
  }
  const open = w.interfaces.filter((i) => i.unanswered);
  if (open.length && lat) out.push('', `Still waiting for a response when the waveform ends: ${open.map((i) => `${i.name} ${num(i.unanswered)}`).join(', ')}.`);
  for (const n of w.notes) out.push('', `- ${n}`);
  return out.join('\n') + '\n';
}

/**
 * The text of a bus trace file for axitrace.parse: the file itself, or, for a
 * VCD, the transactions read out of it. Returns { text, waveform } with
 * waveform undefined for a text trace.
 */
function traceText(file, opts = {}) {
  if (!isVcdFile(file)) return { text: fs.readFileSync(file, 'utf8'), waveform: undefined };
  const waveform = extractFile(file, opts);
  return { text: waveform.csv, waveform };
}

module.exports = { isVcd, isVcdFile, extract, extractFile, describe, markdown, traceText, Extractor };

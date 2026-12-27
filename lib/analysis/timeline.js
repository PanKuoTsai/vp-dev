'use strict';
/**
 * One timeline of what the software and the hardware did: the function calls
 * of every CPU, its exceptions and interrupts, the bus accesses of the probed
 * devices and the levels of the probed signals, in one Chrome trace event
 * file for ui.perfetto.dev.
 *
 * The clocks: exceptions carry the guest's virtual clock; a bus access by a
 * CPU carries the SystemC time plus the CPU's lead on it, which is the same
 * clock; the function trace carries it from sim agent 0.25.0 on (before that
 * it is host time, which cannot be lined up and is left out). A signal
 * carries the SystemC time of its change: exact when a SystemC model drove
 * it, the next synchronisation point (up to a quantum late) when a QEMU
 * device did.
 *
 * No VS Code dependency.
 */
const fs = require('fs');
const trace = require('./trace');
const exceptions = require('../debug/exceptions');

const FTRACE_CLOCK_AGENT = '0.25.0';
const PID = { cpus: 1000, bus: 2000 };

/** Everything the agent holds, through request(method, params): { records, dropped, exceptions, excTotal, notes }. */
async function collect(request, methods = []) {
  const out = { records: [], dropped: 0, exceptions: [], excTotal: 0, notes: [] };
  if (methods.includes('trace.read')) {
    let since = 0;
    for (;;) {
      const res = await request('trace.read', { since, max: 5000 });
      const recs = trace.decodeRecords(res);
      out.dropped = res.dropped || out.dropped;
      if (!recs.length) break;
      out.records.push(...recs);
      since = recs[recs.length - 1].seq;
      if (recs.length < 5000) break;
    }
    if (out.dropped) out.notes.push(`The trace store kept its newest ${out.records.length} records; ${out.dropped} older ones are gone.`);
  }
  if (methods.includes('exc.read')) {
    const st = await request('exc.getStatus', {});
    if (st.active) {
      const keep = st.capacity || 4096;
      let after = Math.max(0, (st.total || 0) - keep);
      for (;;) {
        const r = await request('exc.read', { after, max: 4096 });
        if (!r.events || !r.events.length) break;
        out.exceptions.push(...r.events.map(exceptions.decode));
        if (r.last === after) break;
        after = r.last;
        if (r.events.length < 4096) break;
      }
      out.excTotal = st.total || 0;
      if (out.excTotal > out.exceptions.length) out.notes.push(`The agent kept its newest ${out.exceptions.length} of ${out.excTotal} exceptions and interrupts.`);
    }
  }
  return out;
}

const short = (e) => (e.kind === 'sync' ? (e.ecName || 'exception') + (e.syscall !== undefined && e.detail ? `: ${e.detail.split(',')[0]}` : '') : e.kind === 'irq' ? 'IRQ' : e.kind === 'fiq' ? 'FIQ' : 'SError');

/**
 * Write the timeline. built: ftrace.build's result with clock 'virtual' (or
 * null); exceptions: decoded events; records: decoded trace records.
 * fromNs, untilNs: keep only what lies in between. Returns { file, startNs,
 * endNs, functions (slices), exceptions, accesses, changes, signals, notes }.
 */
function write(file, { built = null, clock = 'virtual', exceptions: excs = [], records = [], title = 'guest', fromNs = -Infinity, untilNs = Infinity, notes = [] } = {}) {
  notes = notes.slice();
  if (built && clock !== 'virtual') {
    notes.push(`The function trace has host times (a sim agent before ${FTRACE_CLOCK_AGENT}): it cannot be lined up with the rest and is left out.`);
    built = null;
  }
  const inside = (ns) => ns >= fromNs && ns <= untilNs;
  const recNs = (r) => r.time * 1e9;
  const bus = records.filter((r) => r.dir !== 'S' && inside(recNs(r)));
  const sig = records.filter((r) => r.dir === 'S' && inside(recNs(r)));
  const exc = excs.filter((e) => inside(e.timeNs));
  const slices = built ? built.cpus.map((c) => ({ cpu: c.cpu, slices: c.slices.filter((s) => s.end >= fromNs && s.start <= untilNs) })) : [];
  let start = Infinity, end = -Infinity;
  const see = (a, b = a) => { if (a < start) start = a; if (b > end) end = b; };
  for (const c of slices) for (const s of c.slices) see(Math.max(s.start, fromNs), Math.min(s.end, untilNs));
  for (const e of exc) see(e.timeNs);
  for (const r of bus) see(recNs(r));
  for (const r of sig) see(recNs(r));
  if (start === Infinity) throw new Error('nothing to put on the timeline: no function trace, exception or trace record in the time asked for');
  const us = (ns) => +((ns - start) / 1000).toFixed(3);
  const tid = (cpu) => cpu + 1;
  const fd = fs.openSync(file, 'w');
  let pending = '';
  let first = true;
  const put = (o) => {
    pending += (first ? '' : ',\n') + JSON.stringify(o);
    first = false;
    if (pending.length > 1 << 20) { fs.writeSync(fd, pending); pending = ''; }
  };
  const cpus = [...new Set([...slices.map((c) => c.cpu), ...exc.map((e) => e.cpu)])].sort((a, b) => a - b);
  const points = [...new Set(bus.map((r) => r.point))];
  const signals = [...new Set(sig.map((r) => r.point))];
  try {
    fs.writeSync(fd, '{"displayTimeUnit":"ns","otherData":' + JSON.stringify({ source: 'VP Studio unified timeline', time: "the guest's virtual clock", startNs: start, notes })
      + ',"traceEvents":[\n');
    put({ ph: 'M', name: 'process_name', pid: PID.cpus, args: { name: `${title}: CPUs (functions, exceptions, interrupts)` } });
    put({ ph: 'M', name: 'process_sort_index', pid: PID.cpus, args: { sort_index: 0 } });
    for (const c of cpus) {
      put({ ph: 'M', name: 'thread_name', pid: PID.cpus, tid: tid(c), args: { name: `cpu ${c}` } });
      put({ ph: 'M', name: 'thread_sort_index', pid: PID.cpus, tid: tid(c), args: { sort_index: c } });
    }
    for (const c of slices) {
      for (const s of c.slices) {
        const a = Math.max(s.start, fromNs), b = Math.min(s.end, untilNs);
        const ts = us(a);
        put({ ph: 'X', name: s.name, pid: PID.cpus, tid: tid(c.cpu), ts, dur: +(us(b) - ts).toFixed(3), args: s.open ? { insns: s.insns, open: true } : { insns: s.insns } });
      }
    }
    for (const e of exc) {
      put({ ph: 'i', s: 't', name: short(e), cat: e.kind === 'sync' ? 'exception' : 'interrupt', pid: PID.cpus, tid: tid(e.cpu), ts: us(e.timeNs),
        args: { what: e.title, from: `EL${e.fromEl} ${e.fromPc}`, to: `EL${e.toEl} ${e.toPc}`, ...(e.far ? { address: e.far } : {}) } });
    }
    if (points.length) {
      put({ ph: 'M', name: 'process_name', pid: PID.bus, args: { name: `${title}: bus accesses` } });
      put({ ph: 'M', name: 'process_sort_index', pid: PID.bus, args: { sort_index: 1 } });
      points.forEach((p, k) => put({ ph: 'M', name: 'thread_name', pid: PID.bus, tid: k + 1, args: { name: p } }));
      const at = new Map(points.map((p, k) => [p, k + 1]));
      for (const r of bus) {
        put({ ph: 'i', s: 't', name: `${r.dir === 'W' ? 'write' : 'read'} ${r.address}${r.value !== undefined && r.value !== '' ? ` ${r.dir === 'W' ? '←' : '→'} ${r.value}` : ''}`, cat: r.dir === 'W' ? 'write' : 'read',
          pid: PID.bus, tid: at.get(r.point), ts: us(recNs(r)), args: { by: r.initiator || 'unknown', bytes: r.length, status: r.status, ...(r.fault ? { fault: r.fault } : {}) } });
      }
    }
    // A signal is a counter of 0 and 1: Perfetto draws it as a level.
    for (const r of sig) put({ ph: 'C', name: `signal ${r.point}`, pid: PID.bus, ts: us(recNs(r)), args: { level: r.value === '1' ? 1 : 0 } });
    pending += '\n]}\n';
    fs.writeSync(fd, pending);
  } finally {
    fs.closeSync(fd);
  }
  return { file, startNs: start, endNs: end, functions: slices.reduce((n, c) => n + c.slices.length, 0), exceptions: exc.length, accesses: bus.length, changes: sig.length, signals: signals.length, cpus: cpus.length, notes };
}

/** What a timeline holds, in a sentence. */
function describe(t) {
  const n = (v, one, many) => `${v.toLocaleString('en-US')} ${v === 1 ? one : many}`;
  const parts = [];
  if (t.functions) parts.push(n(t.functions, 'function call', 'function calls'));
  if (t.exceptions) parts.push(n(t.exceptions, 'exception or interrupt', 'exceptions and interrupts'));
  if (t.accesses) parts.push(n(t.accesses, 'bus access', 'bus accesses'));
  if (t.changes) parts.push(`${n(t.changes, 'change', 'changes')} of ${n(t.signals, 'signal', 'signals')}`);
  return `${parts.join(', ')} over ${((t.endNs - t.startNs) / 1e6).toFixed(3)} ms of guest time`;
}

module.exports = { FTRACE_CLOCK_AGENT, collect, write, describe };

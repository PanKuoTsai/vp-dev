'use strict';
// The unified timeline: function calls, exceptions, bus accesses and signals on one clock.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, testAsync } = require('./harness');
const timeline = require('../lib/analysis/timeline');
const ftrace = require('../lib/analysis/ftrace');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-tl-')), 't.json');
const exc = (seq, timeNs, cpu, irq) => ({ seq, timeNs, cpu, kind: irq ? 'irq' : 'sync', ecName: 'SVC', title: irq ? `IRQ on CPU ${cpu}` : 'SVC', fromEl: 0, toEl: 1, fromPc: '0x400000', toPc: '0xffff800008010800' });
const rec = (seq, time, point, dir, value) => ({ seq, time, point, dir, address: dir === 'S' ? '' : '0x10', length: 4, value, status: 'ok', initiator: 'cpu_0.mem', fault: 0 });

test('timeline: the four kinds on one axis, from the earliest record; a window; host-time function traces are left out', () => {
  const built = { cpus: [{ cpu: 0, slices: [{ name: 'do_irq', start: 2000, end: 5000, insns: 10, self: 10 }, { name: 'late', start: 90000, end: 99000, insns: 1, self: 1 }] }], start: 2000, end: 99000 };
  const file = tmp();
  const t = timeline.write(file, { built, exceptions: [exc(1, 1500, 0, true), exc(2, 7000, 1, false)], title: 'p',
    records: [rec(1, 1e-6, 'uart.target_socket', 'W', '0x41'), rec(2, 3e-6, 'uart.irq', 'S', '1'), rec(3, 4e-6, 'uart.irq', 'S', '0')] });
  assert.deepStrictEqual([t.startNs, t.endNs, t.functions, t.exceptions, t.accesses, t.changes, t.signals, t.cpus], [1000, 99000, 2, 2, 1, 2, 1, 2]);
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ev = j.traceEvents;
  const slice = ev.find((e) => e.ph === 'X' && e.name === 'do_irq');
  assert.deepStrictEqual([slice.ts, slice.dur, slice.pid, slice.tid], [1, 3, 1000, 1]);     // µs from the first record; CPU 0 is thread 1
  const irq = ev.find((e) => e.ph === 'i' && e.name === 'IRQ');
  assert.deepStrictEqual([irq.ts, irq.pid, irq.tid, irq.cat], [0.5, 1000, 1, 'interrupt']);   // on its CPU's track, with the functions
  assert.strictEqual(ev.find((e) => e.ph === 'i' && e.name === 'SVC').tid, 2);
  const w = ev.find((e) => e.ph === 'i' && /^write/.test(e.name));
  assert.deepStrictEqual([w.name, w.ts, w.pid, w.args.by], ['write 0x10 ← 0x41', 0, 2000, 'cpu_0.mem']);
  assert.deepStrictEqual(ev.filter((e) => e.ph === 'C').map((e) => [e.name, e.ts, e.args.level]), [['signal uart.irq', 2, 1], ['signal uart.irq', 3, 0]]);
  assert.ok(/1 bus access, 2 changes of 1 signal/.test(timeline.describe(t)));
  // a window keeps what lies in it
  const cut = timeline.write(tmp(), { built, exceptions: [exc(1, 1500, 0, true)], records: [rec(1, 1e-6, 'u', 'W', '1')], fromNs: 1200, untilNs: 6000 });
  assert.deepStrictEqual([cut.functions, cut.exceptions, cut.accesses, cut.startNs], [1, 1, 0, 1500]);
  // a function trace of an older agent cannot be lined up
  const old = timeline.write(tmp(), { built, clock: 'host', exceptions: [exc(1, 1500, 0, true)] });
  assert.ok(old.functions === 0 && /host times/.test(old.notes.join(' ')));
  assert.throws(() => timeline.write(tmp(), {}), /nothing to put on the timeline/);
});

testAsync('timeline: everything the agent holds is read in pages; the function trace file says which clock it has', async () => {
  const asked = [];
  const request = async (m, p) => {
    asked.push([m, p.since !== undefined ? p.since : p.after]);
    if (m === 'trace.read') return p.since === 0 ? { points: ['a'], dropped: 7, records: Array.from({ length: 5000 }, (_, k) => [k + 1, k * 1e-6, 0, 'W', '0x0', 4, '01000000', 0, 'cpu_0.mem', 0]) } : { points: ['a'], records: [[5001, 1, 0, 'R', '0x0', 4, '00000000', 0, '', 0]] };
    if (m === 'exc.getStatus') return { active: true, capacity: 4096, total: 5000 };
    return p.after === 904 ? { events: [[905, 10, 0, 1, 17, 0, 1, '0x1', '0x2', '0x0', '0x0', '0x0']], last: 905 } : { events: [], last: p.after };
  };
  const got = await timeline.collect(request, ['trace.read', 'exc.read']);
  assert.deepStrictEqual([got.records.length, got.exceptions.length, got.notes.length], [5001, 1, 2]);
  assert.deepStrictEqual(asked.slice(0, 2), [['trace.read', 0], ['trace.read', 5000]]);
  const file = (version) => { const b = Buffer.alloc(16); b.write('VPFTRC01', 0, 'latin1'); b.writeUInt32LE(version, 8); return b; };
  assert.deepStrictEqual([ftrace.parse(file(1)).clock, ftrace.parse(file(2)).clock], ['host', 'virtual']);
});

'use strict';
// A repeatable run: every QEMU instance on one thread (QBox's coroutine mode,
// everything on the SystemC thread), with the guest's clock counted in
// executed instructions instead of read from the host (QEMU's icount). What
// the guest sees then no longer depends on how fast the host happens to be.
// Measured with two runs each (2026-12-26, QBox v7.4.5-vp9):
//  - Ubuntu example with one CPU: the console output with the kernel's
//    timestamps is identical up to the first access to the disk (417 lines,
//    14 s of guest time); after it the same messages, timestamps within a
//    millisecond (the host completes disk requests when it completes them).
//  - Ubuntu example with 8 CPUs, the example SoC with one or two: the same
//    messages, timestamps within a fraction of a millisecond to 0.1 s after
//    10 s (when QEMU goes from one CPU to the next still depends on the host,
//    and not every source has been found).
// So it makes runs much closer, not identical. What comes from outside stays
// as it is: typing on a console and when, the network, disk requests.
// No VS Code dependency.

const core = require('../platform/core');

/** QBox's QemuInstance parameters of the mode (qemu-instance.h). */
const MODE = { tcg_mode: 'COROUTINE', sync_policy: 'tlm2', icount: true };

/**
 * What a repeatable start of the platform takes.
 * shift: 2^shift ns of simulated time for each instruction (QEMU's icount
 * shift; 0 is 1 ns an instruction).
 * Returns { overrides: [{ instance, param, value }], qemus: [{ name, cpus }],
 * notes: [text] (said, the start goes on), error: text or null }.
 */
function plan(doc, { shift = 0 } = {}) {
  const out = { overrides: [], qemus: [], notes: [], error: null };
  const n = Number(shift);
  if (!Number.isInteger(n) || n < 0 || n > 10) {
    out.error = `The instruction time shift must be a whole number from 0 to 10 (it is ${JSON.stringify(shift)}): an instruction takes 2^shift ns`;
    return out;
  }
  const { instances } = core.expand(doc);
  const qemus = instances.filter((i) => i.type === 'QemuInstance');
  if (!qemus.length) {
    out.error = 'A repeatable run needs a QemuInstance in the platform: it is the CPUs of QEMU that are made repeatable';
    return out;
  }
  for (const q of qemus) {
    const accel = q.params && typeof q.params.accel === 'string' ? q.params.accel : '';
    if (/^(kvm|hvf|whpx)$/.test(accel)) {
      out.error = `A repeatable run counts the instructions QEMU translates, which ${q.name} does not do with accel "${accel}": set it to "tcg"`;
      return out;
    }
    const cpus = instances.filter((i) => String(i.type).startsWith('cpu_') && i.args.some((a) => a && typeof a === 'object' && a.ref === q.name)).map((i) => i.name);
    out.qemus.push({ name: q.name, cpus });
    for (const [param, value] of Object.entries(MODE)) out.overrides.push({ instance: q.name, param, value });
    if (n > 0) out.overrides.push({ instance: q.name, param: 'icount_mips_shift', value: n });
    if (cpus.length > 1) {
      out.notes.push(`${q.name} has ${cpus.length} CPUs: when QEMU goes from one CPU to the next still depends on the host, so two runs are close, not the same. One CPU repeats best.`);
    }
  }
  return out;
}

module.exports = { plan, MODE };

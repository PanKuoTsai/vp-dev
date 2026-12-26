'use strict';
// The choices of "Start Simulation with Options…": which there are for a
// platform on this machine, and what a selection means for the start.
// No VS Code dependency.

/**
 * The choices, in the order they are shown: [{ id, label, description }].
 * local: QBox runs on this machine (not on a simulation host); experimental:
 * the setting "vpStudio.experimental"; checkpoints: how many are saved.
 */
function choices({ local = true, experimental = false, checkpoints = 0 } = {}) {
  const out = [
    { id: 'debug', label: 'Target debug port', description: 'a gdb port, to attach a debugger to the guest software' },
    { id: 'trace', label: 'Tracing from the start…', description: 'choose the ports and signals to record (probes can also be turned on while it runs)' },
    { id: 'profile', label: 'Profiling', description: 'samples where the CPUs spend their instructions' },
    { id: 'ftrace', label: 'Function trace', description: 'records calls and returns while you record (slower)' },
  ];
  out.push({ id: 'deterministic', label: 'Repeatable timing', description: 'one thread and time counted in instructions: runs no longer depend on the host\'s speed (closest with one CPU)' });
  if (local && checkpoints > 0) out.push({ id: 'checkpoint', label: 'From a checkpoint…', description: `go on from a saved state (${checkpoints} saved)` });
  if (local && experimental) out.push({ id: 'openocd', label: 'OpenOCD debug port (experimental)', description: 'a JTAG debug access port for OpenOCD' });
  return out;
}

/** The ids of a remembered selection that are still on offer. */
const remembered = (saved, offered) => (Array.isArray(saved) ? saved.filter((id) => offered.some((c) => c.id === id)) : []);

/** Combinations that cannot work: a sentence, or '' when the selection is fine. */
function problem(ids) {
  if (ids.includes('openocd') && ids.includes('debug')) return 'Choose the target debug port or the OpenOCD port, not both: each stops the guest on its own breakpoints, and both see the other\'s.';
  if (ids.includes('deterministic') && ids.includes('checkpoint')) return 'Repeatable timing from a checkpoint is not offered: it works, but after the restore the guest\'s idle time passes about 27 times slower than real time. Start it from the beginning, or start from the checkpoint without it.';
  return '';
}

module.exports = { choices, remembered, problem };

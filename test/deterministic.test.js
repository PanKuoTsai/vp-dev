'use strict';
const assert = require('assert');
const { test } = require('./harness');
const { load: example } = require('./helpers');
const deterministic = require('../lib/sim/deterministic');
const startoptions = require('../lib/sim/startoptions');
const core = require('../lib/platform/core');

test('deterministic.plan: one thread and instruction counting on every QEMU instance, a note for several CPUs', () => {
  const doc = example();
  const d = deterministic.plan(doc);
  assert.strictEqual(d.error, null);
  assert.deepStrictEqual(d.qemus.map((q) => q.name), ['qemu_inst']);
  assert.strictEqual(d.qemus[0].cpus.length, 8);
  const set = Object.fromEntries(d.overrides.map((o) => [`${o.instance}.${o.param}`, o.value]));
  assert.deepStrictEqual(set, { 'qemu_inst.tcg_mode': 'COROUTINE', 'qemu_inst.sync_policy': 'tlm2', 'qemu_inst.icount': true });
  assert.strictEqual(d.notes.length, 1);
  assert.ok(/8 CPUs/.test(d.notes[0]) && /close, not the same/.test(d.notes[0]), d.notes[0]);
  // The overrides come after what the platform sets (MULTI) in the Lua the simulator reads, so they win.
  const lua = core.generate(doc, { overrides: d.overrides });
  for (const line of ['platform["qemu_inst"]["tcg_mode"] = "COROUTINE"', 'platform["qemu_inst"]["sync_policy"] = "tlm2"', 'platform["qemu_inst"]["icount"] = true']) {
    assert.ok(lua.includes(line), line);
    assert.ok(lua.indexOf(line) > lua.indexOf('tcg_mode = "MULTI"'), 'after the platform\'s own value');
  }
});

test('deterministic.plan: a shift, and what cannot be done', () => {
  const doc = example();
  const d = deterministic.plan(doc, { shift: 3 });
  assert.ok(d.overrides.some((o) => o.param === 'icount_mips_shift' && o.value === 3));
  assert.ok(/whole number from 0 to 10/.test(deterministic.plan(doc, { shift: 11 }).error));
  assert.ok(/whole number/.test(deterministic.plan(doc, { shift: 'x' }).error));
  const kvm = JSON.parse(JSON.stringify(doc));
  kvm.modules.qemu_inst.params.accel = 'kvm';
  assert.ok(/accel "kvm"/.test(deterministic.plan(kvm).error));
  const none = { schemaVersion: '0.2', name: 'x', modules: { m: { type: 'gs_memory' } } };
  assert.ok(/needs a QemuInstance/.test(deterministic.plan(none).error));
});

test('startoptions: repeatable timing is offered everywhere, and not with a checkpoint', () => {
  for (const local of [true, false]) assert.ok(startoptions.choices({ local }).some((c) => c.id === 'deterministic'));
  assert.ok(/27 times slower than real time/.test(startoptions.problem(['deterministic', 'checkpoint'])));
  assert.strictEqual(startoptions.problem(['deterministic', 'debug', 'profile']), '');
});

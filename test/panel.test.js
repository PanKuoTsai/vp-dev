'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test } = require('./harness');
const core = require('../lib/platform/core');
const panel = require('../lib/sim/panel');

const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8'));

/** A GPIO and a panel: two lights on the GPIO's outputs, a switch and an active-low button on its inputs. */
function platform(section) {
  return {
    schemaVersion: '0.2', name: 'p',
    modules: {
      router: { type: 'router' },
      qemu_inst_mgr: { type: 'QemuInstanceManager' },
      qemu_inst: { type: 'QemuInstance', args: [{ ref: 'qemu_inst_mgr' }, 'AARCH64'] },
      gpio0: { type: 'qemu_pl061', args: [{ ref: 'qemu_inst' }],
        ports: { mem: { address: '0x9060000', size: '0x1000', bind: 'router.initiator_socket' }, gpio_in_4: { bind: 'panel.out_0' }, gpio_in_5: { bind: 'panel.out_1' } } },
      panel: Object.assign({ type: 'panel_io', params: { inputs: 4, outputs: 2 },
        ports: { in_0: { bind: 'gpio0.gpio_out_0' }, in_3: { bind: 'gpio0.gpio_out_3' } } }, section ? { panel: section } : {}),
    },
  };
}

test('panel: the lights and controls of a platform, named by its "panel" section or by what they are bound to', () => {
  const named = panel.panels(platform({
    lights: [{ name: 'PWR', port: 'in_0', color: 'red', description: 'power' }, { name: 'ACT', port: 'in_3', activeLow: true }],
    controls: [{ name: 'SW', port: 'out_0' }, { name: 'KEY', port: 'out_1', kind: 'button', activeLow: true }],
  }));
  assert.strictEqual(named.length, 1);
  assert.deepStrictEqual(named[0].lights.map((l) => [l.name, l.bit, l.color, l.activeLow, l.peer]), [['PWR', 0, 'red', false, 'gpio0.gpio_out_0'], ['ACT', 3, 'green', true, 'gpio0.gpio_out_3']]);
  assert.deepStrictEqual(named[0].controls.map((c) => [c.name, c.bit, c.kind, c.activeLow, c.peer]), [['SW', 0, 'switch', false, 'gpio0.gpio_in_4'], ['KEY', 1, 'button', true, 'gpio0.gpio_in_5']]);
  // without the section: what is connected, under the name of the other end
  const plain = panel.panels(platform())[0];
  assert.deepStrictEqual(plain.lights.map((l) => [l.name, l.port]), [['gpio0.gpio_out_0', 'in_0'], ['gpio0.gpio_out_3', 'in_3']]);
  assert.deepStrictEqual(plain.controls.map((c) => [c.name, c.kind]), [['gpio0.gpio_in_4', 'switch'], ['gpio0.gpio_in_5', 'switch']]);
  assert.strictEqual(panel.param(plain, 'levels'), 'platform.panel.levels');
  // the generated Lua has the module and the bindings on both sides
  const lua = core.generate(platform());
  assert.ok(/moduletype = "panel_io"/.test(lua) && /in_3 = \{bind = "&gpio0.gpio_out_3"\}/.test(lua) && /gpio_in_5 = \{bind = "&panel.out_1"\}/.test(lua));
  assert.deepStrictEqual(core.analyze(platform(), { catalog }).problems.filter((p) => p.severity === 'error'), []);
});

test('panel: levels, edges and drive are bits of the module\'s parameters', () => {
  const p = panel.panels(platform({
    lights: [{ name: 'PWR', port: 'in_0' }, { name: 'ACT', port: 'in_3', activeLow: true }],
    controls: [{ name: 'SW', port: 'out_0' }, { name: 'KEY', port: 'out_1', kind: 'button', activeLow: true }],
  }))[0];
  // in_0 high, in_3 high: PWR is on, ACT (active low) is off; in_3 changed since the last look
  assert.deepStrictEqual(panel.shown(p, 9, 8), [{ name: 'PWR', on: true, blinked: false }, { name: 'ACT', on: false, blinked: true }]);
  assert.deepStrictEqual(panel.shown(p, '0'), [{ name: 'PWR', on: false, blinked: false }, { name: 'ACT', on: true, blinked: false }]);
  // an active-low button is released with its line high
  assert.strictEqual(panel.initialDrive(p), 2);
  assert.strictEqual(panel.driveWith(2, p.controls[1], true), 0);
  assert.strictEqual(panel.driveWith(0, p.controls[0], true), 1);
  assert.strictEqual(panel.driveWith(1, p.controls[0], true), 1);
  assert.deepStrictEqual(panel.driven(p, 3), [{ name: 'SW', on: true }, { name: 'KEY', on: false }]);
  // lines above 2^31 keep their value
  assert.strictEqual(panel.driveWith(0, { bit: 40, activeLow: false }, true), 2 ** 40);
});

test('panel: mistakes in the "panel" section are problems of the platform', () => {
  const bad = platform({
    lights: [{ name: 'A', port: 'out_0' }, { name: 'B', port: 'in_7' }, { name: 'C', port: 'in_1' }, { name: 'C', port: 'in_0' }],
    controls: [{ name: 'K', port: 'out_1' }, { name: 'K2', port: 'out_1' }],
  });
  const msgs = core.analyze(bad).problems.map((p) => `${p.severity}: ${p.message}`);
  assert.ok(msgs.some((m) => /error: panel: light "A": port "out_0" is not in_N/.test(m)), msgs.join('\n'));
  assert.ok(msgs.some((m) => /error: panel: light "B": in_7 is beyond the panel's 4 inputs/.test(m)));
  assert.ok(msgs.some((m) => /warning: panel: light "C": in_1 is not connected to anything/.test(m)));
  assert.ok(msgs.some((m) => /warning: panel: two items are named "C"/.test(m)));
  assert.ok(msgs.some((m) => /warning: panel: out_1 is listed twice/.test(m)));
  // on another kind of module it does nothing, and says so
  const other = platform();
  other.modules.gpio0.panel = { lights: [] };
  assert.ok(core.analyze(other).problems.some((p) => /"panel" is for a module of type panel_io/.test(p.message)));
  // the schema takes the section
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', 'qbox-platform.schema.json'), 'utf8'));
  const mod = JSON.stringify(schema);
  assert.ok(/"panel":\{"description":"For a module of type panel_io/.test(mod));
});

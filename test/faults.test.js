'use strict';
// Fault injection: the faults file, what the agent is sent, and the words shown.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test } = require('./harness');
const { catalog } = require('./helpers');
const faults = require('../lib/sim/faults');
const trace = require('../lib/analysis/trace');

const PROBES = [{ name: 'uart_0.target_socket', kind: 'bus' }, { name: 'ram_0.target_socket', kind: 'memory' }, { name: 'uart_0.irq', kind: 'signal' }];

test('faults: a good list has no problems, and the agent gets numbers as text', () => {
  const list = [
    { description: 'x', point: 'uart_0.target_socket', action: 'error', access: 'r', from: '0x10000000', size: 4, count: 1 },
    { point: 'uart_0.target_socket', action: 'flip', mask: '0x8000000000000000', access: 'w', from: 4096, to: '0x1fff', skip: 2 },
    { action: 'drop', fromNs: 1000, untilNs: '2000000' },
    { point: 'uart_0.irq', action: 'stuck', level: false },
  ];
  assert.deepStrictEqual(faults.check(list, PROBES), []);
  assert.deepStrictEqual(faults.check(list), []);
  assert.deepStrictEqual(faults.toAgent(list), [
    { point: 'uart_0.target_socket', action: 'error', access: 'r', from: '0x10000000', size: '0x4', count: 1 },
    { point: 'uart_0.target_socket', action: 'flip', access: 'w', from: '0x1000', to: '0x1fff', mask: '0x8000000000000000', skip: 2 },
    { action: 'drop', fromNs: 1000, untilNs: 2000000 },
    { point: 'uart_0.irq', action: 'stuck', level: false },
  ]);
  assert.deepStrictEqual(faults.parseFile(JSON.stringify({ faults: list }), PROBES), list);
  assert.deepStrictEqual(faults.parseFile(faults.template()).length, 1);
});

test('faults: what is wrong is said in words', () => {
  const bad = (f, re, probes = PROBES) => {
    const p = faults.check([f], probes);
    assert.ok(p.some((t) => re.test(t)), `${re}: ${JSON.stringify(p)}`);
  };
  bad({ action: 'burn' }, /"action" must be one of error, flip, drop, stuck/);
  bad({ action: 'error', point: 'nope.x' }, /no probe named nope\.x \(the simulation has: uart_0\.target_socket/);
  bad({ action: 'flip' }, /"flip" needs "mask"/);
  bad({ action: 'flip', mask: 0 }, /"mask" must not be 0/);
  bad({ action: 'error', mask: 1 }, /"mask" is for "flip"/);
  bad({ action: 'drop', access: 'r' }, /"drop" loses writes/);
  bad({ action: 'error', to: 8 }, /"to" and "size" need "from"/);
  bad({ action: 'error', from: 8, to: 4 }, /"to" is below "from"/);
  bad({ action: 'error', from: 8, to: 9, size: 2 }, /give "to" or "size", not both/);
  bad({ action: 'error', from: '8k' }, /"from" must be a number/);
  bad({ action: 'error', fromNs: 10, untilNs: 5 }, /"untilNs" is before "fromNs"/);
  bad({ action: 'error', when: 1 }, /"when" is not a setting of a fault/);
  bad({ action: 'stuck', level: true }, /"stuck" needs "point"/);
  bad({ action: 'stuck', point: 'uart_0.target_socket', level: true }, /is not a signal probe/);
  bad({ action: 'stuck', point: 'uart_0.irq' }, /"stuck" needs "level"/);
  bad({ action: 'stuck', point: 'uart_0.irq', level: true, count: 1 }, /"count" does not apply to a stuck signal/);
  bad({ action: 'error', point: 'uart_0.irq' }, /is a signal probe: it takes "stuck" only/);
  assert.ok(faults.check([{ point: 'uart_0.irq', action: 'stuck', level: true }, { point: 'uart_0.irq', action: 'stuck', level: false }], PROBES).some((t) => /held by another fault/.test(t)));
  assert.throws(() => faults.parseFile('{'), /not valid JSON/);
  assert.throws(() => faults.parseFile('{"faults": [{"action": "flip"}]}'), /fault 1: "flip" needs "mask"/);
  assert.deepStrictEqual(faults.check({}), ['"faults" must be a list']);
});

test('faults: a fault in words, and how often it has been applied', () => {
  assert.strictEqual(faults.describe({ point: 'uart_0.target_socket', action: 'error', access: 'r', from: '0x10000000', size: 4, count: 1 }),
    'uart_0.target_socket: reads of 0x10000000–0x10000003 fail, once');
  assert.strictEqual(faults.describe({ point: 'dev.target_socket', action: 'flip', mask: 1, access: 'w', from: 24, skip: 2, count: 3 }),
    'dev.target_socket: writes of 0x18 have the bits 0x1 flipped, after the first 2, 3 times');
  assert.strictEqual(faults.describe({ action: 'drop', fromNs: 1000, untilNs: 2000000 }), 'any device: writes are lost, between 1 µs and 2 ms');
  assert.strictEqual(faults.describe({ point: 'uart_0.irq', action: 'stuck', level: false }), 'uart_0.irq: held low');
  // As fault.list gives it back: the whole address space, counts of 0.
  assert.strictEqual(faults.describe({ id: 1, point: 'uart_0.target_socket', action: 'error', from: '0x0', to: '0xffffffffffffffff', access: 'rw', fromNs: 0, skip: 0, count: 0, seen: 0, applied: 0 }),
    'uart_0.target_socket: accesses fail');
  assert.strictEqual(faults.hits({ action: 'error', seen: 5, applied: 3 }), 'applied 3 of 5 seen');
  assert.strictEqual(faults.hits({ action: 'error', seen: 0, applied: 0 }), 'not hit yet');
  assert.strictEqual(faults.hits({ action: 'stuck', seen: 1, applied: 1 }), 'kept 1 change back');
});

test('faults: bits flipped in bytes read from memory, and what an agent can do', () => {
  assert.strictEqual(faults.flipHex('78563412', '0x80000000'), '78563492');
  assert.strictEqual(faults.flipHex('00000000', 1), '01000000');
  assert.strictEqual(faults.flipHex('ff', '0xff'), '00');
  assert.throws(() => faults.flipHex('00', 'x'), /mask/);
  assert.ok(faults.supported(['sim.pause', 'fault.set']));
  assert.ok(!faults.supported(['sim.pause']));
  assert.ok(!faults.supported(undefined));
});

test('faults: a signal a stub drives or listens to takes a probe, so it can be held', () => {
  const doc = {
    schemaVersion: '0.2', name: 'x',
    modules: {
      router: { type: 'router' },
      dev: { type: 'generic_lua_model', ports: { target_socket: { address: '0x1000', size: '0x100', bind: 'router.initiator_socket' }, kick: { bind: 'listener.go' } },
        stub: { registers: [{ name: 'ctrl', address: 0, reactions: [{ on: 'post_write', then: [{ signal: 'kick', level: true }] }] }] } },
      listener: { type: 'generic_lua_model', ports: { initiator_socket: { bind: 'router.target_socket' } }, stub: { signals: [{ name: 'go', onTrue: [{ write: '0x2000', data: 1 }] }] } },
    },
  };
  assert.deepStrictEqual(trace.signalPoints(doc, catalog).map((p) => `${p.id}>${p.dest}.${p.destPort}`), ['dev.kick>listener.go']);
});

test('faults: the schema of the faults file takes the examples and refuses a wrong action', () => {
  let Ajv;
  try { Ajv = require('ajv'); } catch (e) { return; }
  const validate = new Ajv({ allErrors: true, strict: false }).compile(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', 'vp-faults.schema.json'), 'utf8')));
  assert.ok(validate(JSON.parse(faults.template())), JSON.stringify(validate.errors));
  assert.ok(validate({ faults: [{ point: 'a.irq', action: 'stuck', level: true }, { action: 'flip', mask: '0x1', from: 16, size: 4, access: 'w' }] }));
  assert.ok(!validate({ faults: [{ action: 'burn' }] }));
  assert.ok(!validate({ faults: [{ action: 'error', when: 1 }] }));
});

test('faults: a record carries the fault injected into it, into the CSV too, and both tables can show it', () => {
  const recs = trace.decodeRecords({ points: ['uart_0.target_socket', 'uart_0.irq'], records: [
    [1, 0.5, 0, 'W', '0x10000000', 4, '41000000', 1, 'cpu_0.mem', 3],
    [2, 0.6, 0, 'R', '0x10000018', 4, '90000000', 1, 'cpu_0.mem', 0],
    [3, 0.7, 1, 'S', '0x0', 1, '00', 1, '', 4],
    [4, 0.8, 0, 'R', '0x10000018', 4, '90000000', 1, 'cpu_0.mem'], // an agent before 0.17.0: no tenth element
  ] });
  assert.deepStrictEqual(recs.map((r) => r.fault), [3, 0, 4, 0]);
  const csv = trace.toCsv(recs).split('\n');
  assert.ok(csv[0].endsWith(',initiator,fault'));
  assert.ok(csv[1].endsWith(',cpu_0.mem,3'));
  assert.ok(csv[2].endsWith(',cpu_0.mem,'));
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  // The panel and the Transactions tab: the tag, the filter and the count.
  assert.ok(/pill fault/.test(read('media/trace.js')) && /pill fault/.test(read('media/platform.js')));
  assert.ok(/<option value="F">with a fault<\/option>/.test(read('lib/webview/traceview.js')));
  assert.ok(/id="st-f"/.test(read('lib/webview/traceview.js')));
  assert.ok(/<option value="F">With a fault<\/option>/.test(read('lib/webview/view.js')));
  // A page that becomes ready is sent everything once: it replaces what the polling delivered while it loaded.
  assert.ok(/type: 'records', replace: true/.test(read('src/traceUi.js')) && /if \(m\.replace\) \{ all = \[\]/.test(read('media/trace.js')));
});

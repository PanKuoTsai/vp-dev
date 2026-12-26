'use strict';
// Stub devices: QBox's generic_lua_model described by "stub" in the platform.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test } = require('./harness');
const { catalog } = require('./helpers');
const core = require('../lib/platform/core');
const stub = require('../lib/platform/stub');
const modules = require('../lib/platform/modules');
const connect = require('../lib/platform/connect');
const registers = require('../lib/analysis/registers');

const doc = () => ({
  schemaVersion: '0.2',
  name: 'stubs',
  variables: [{ name: 'DEV', value: '0x09030000' }],
  modules: {
    router: { type: 'router' },
    ddr: { type: 'gs_memory', ports: { target_socket: { address: '0x40000000', size: '0x10000000', bind: 'router.initiator_socket' } } },
    dev: {
      type: 'generic_lua_model',
      ports: {
        target_socket: { address: '${DEV}', size: '0x1000', bind: 'router.initiator_socket' },
        initiator_socket: { bind: 'router.target_socket' },
        kick: { bind: 'listener.go' },
      },
      stub: {
        registers: [
          { name: 'id', address: '0x0', reset: '0x53545542', writeMask: '0x0' },
          { name: 'ctrl', address: '0x4', reactions: [
            { on: 'post_write', if: '0x1', then: [{ write: '0x50000000', data: '0xabcd1234' }] },
            { on: 'post_write', if: 4, then: [{ signal: 'kick', level: true, afterNs: 10 }] }] },
          { name: 'status', address: 8, reactions: [{ on: 'pre_read', set: '0x1', mask: '0x1' }] },
          { name: 'plain', address: '0xc', reset: '0x77' },
        ],
        atStart: [{ write: '0x50000008', data: '0x5a', afterNs: 100 }],
      },
    },
    listener: {
      type: 'generic_lua_model',
      ports: { initiator_socket: { bind: 'router.target_socket' } },
      stub: { signals: [{ name: 'go', onTrue: [{ write: '0x50000004', data: '0x600d' }] }] },
    },
  },
});
const problems = (d) => core.analyze(d, { catalog }).problems.filter((p) => p.severity !== 'info').map((p) => p.message);

test('stub: the Lua has the registers once for each reaction, the signals, the start actions and what the model needs', () => {
  const d = doc();
  assert.deepStrictEqual(problems(d), []);
  const lua = core.generate(d);
  assert.ok(lua.includes('args = {"&platform.vp_stub_regs", "&platform.vp_stub_memory"};'));
  // A register without reactions is kept by an entry that changes nothing; read only is reg_mask 0.
  assert.ok(lua.includes('{ name = "id", address = 0x0, reg_mask = 0x0, default = 0x53545542, on_post_read = { { mask = 0 } } };'));
  // Two conditions on one hook: two entries of the same name.
  assert.ok(lua.includes('{ name = "ctrl", address = 0x4, on_post_write = { { if_val = 0x1 }, { address = 0x50000000, data = 0xabcd1234 } } };'));
  assert.ok(lua.includes('{ name = "ctrl", address = 0x4, on_post_write = { { if_val = 4 }, { name = "kick", output = true, after_ns = 10 } } };'));
  assert.ok(lua.includes('{ name = "status", address = 8, on_pre_read = { { value = 0x1, mask = 0x1 } } };'));
  assert.ok(lua.includes('{ address = 0x50000008, data = 0x5a, after_ns = 100 };'));
  assert.ok(lua.includes('{ name = "go", on_true = { { address = 0x50000004, data = 0x600d } } };'));
  assert.ok(lua.includes('kick = {bind = "&listener.go"};'));
  // The register router and the memory for the values come after the platform table, sized to hold the stubs.
  assert.ok(lua.includes('platform["vp_stub_regs"] = { moduletype = "Container"; reg_router = { moduletype = "reg_router"; target_socket = {address = 0, size = 0x100000000} } }'));
  assert.ok(lua.includes('platform["vp_stub_memory"] = { moduletype = "gs_memory"; target_socket = {address = 0, size = 0x100000000, bind = "&vp_stub_regs.reg_router.initiator_socket"} }'));
  // Above 4 GiB the memory grows.
  d.variables[0].value = '0x200000000';
  assert.ok(core.generate(d).includes('size = 0x400000000, bind = "&vp_stub_regs'));
});

test('stub: a module with args of its own keeps them, and nothing is added without stubs', () => {
  const d = doc();
  delete d.modules.listener;
  delete d.modules.dev.ports.kick;
  d.modules.dev.stub.registers[1].reactions.pop();
  d.modules.regs = { type: 'Container', modules: { reg_router: { type: 'reg_router' } } };
  d.modules.dev.args = [{ ref: 'regs' }, { ref: 'ddr' }];
  const lua = core.generate(d);
  assert.ok(lua.includes('args = {"&platform.regs", "&platform.ddr"};'));
  assert.ok(!lua.includes('vp_stub_regs'));
  // The Ubuntu example has no stub: its Lua has none of this.
  const ubuntu = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'ubuntu-aarch64.platform.json'), 'utf8'));
  assert.ok(!/vp_stub|registers = \{/.test(core.generate(ubuntu)));
  // A platform module with the generator's names is refused.
  const clash = doc();
  clash.modules.vp_stub_memory = { type: 'gs_memory' };
  assert.throws(() => core.generate(clash), /vp_stub_memory.*already has a module with that name/);
});

test('stub: what is wrong with a stub is said before the simulator starts', () => {
  const has = (change, re) => {
    const d = doc();
    change(d.modules.dev, d);
    const p = problems(d);
    assert.ok(p.some((m) => re.test(m)), `${re}: ${JSON.stringify(p)}`);
  };
  has((m) => { m.stub.registers[1].address = '0x6'; }, /register ctrl: address 0x6 is not a multiple of 4/);
  has((m) => { m.stub.registers[3].address = '0x4'; }, /register plain and register ctrl are both at 0x4/);
  has((m) => { m.stub.registers[3].name = 'ctrl'; }, /two registers are named ctrl/);
  has((m) => { m.stub.registers[3].address = '0x1000'; }, /register plain: address 0x1000 is outside the stub's 0x1000 bytes/);
  has((m) => { m.stub.registers[0].reset = '0x100000000'; }, /register id: reset must be a 32-bit number/);
  has((m) => { m.stub.registers[2].reactions[0].on = 'read'; }, /"on" must be one of pre_read, pre_write, post_read, post_write/);
  has((m) => { m.stub.registers[1].reactions[1].if = '0x1'; }, /same "on" and "if"/);
  has((m) => { m.stub.atStart[0] = { write: '0x0' }; }, /atStart\[0\]: "data" must be a 32-bit number/);
  has((m) => { m.stub.atStart[0] = { write: '0x0', data: 1, signal: 'x', level: true }; }, /an action is one of \{write, data\}, \{signal, level\} and \{copy\}/);
  has((m) => { delete m.ports.initiator_socket; }, /writes to memory, but the stub's initiator_socket is not bound/);
  has((m) => { delete m.ports.kick; }, /drives the signal kick, but no port kick binds it/);
  has((m) => { m.ports.irq = { bind: 'listener.go' }; }, /port irq is not a port of the stub/);
  has((m) => { delete m.ports.target_socket; }, /has registers but no target_socket port/);
  has((m) => { m.count = 2; }, /a stub cannot be replicated/);
  has((m, d) => { d.modules.listener.stub.signals[0].onTrue = []; }, /signal go needs onTrue or onFalse/);
  has((m, d) => { d.modules.ddr.stub = {}; }, /ddr: "stub" is only read for modules of type generic_lua_model/);
  has((m, d) => { d.modules.listener.stub = {}; }, /listener: the stub has no registers, signals or start actions/);
});

test('stub: Add Module starts one without asking for constructor arguments, and its signals are ports', () => {
  assert.deepStrictEqual(modules.argSpecs(catalog, 'generic_lua_model'), []);
  const def = modules.moduleDef(catalog, 'generic_lua_model', [], '/tmp');
  assert.strictEqual(def.args, undefined);
  assert.deepStrictEqual(def.stub.registers.map((r) => r.name), ['id', 'ctrl', 'status']);
  const text = '{\n  "schemaVersion": "0.2",\n  "name": "x",\n  "modules": {\n    "router": { "type": "router" }\n  }\n}\n';
  const e = modules.addModuleEdit(text, 'dev', def);
  const out = JSON.parse(text.slice(0, e.start) + e.text + text.slice(e.end));
  assert.deepStrictEqual(out.modules.dev, def);
  assert.ok(e.text.split('\n').length > 6, 'the registers are one to a line');
  const rows = connect.portRows(doc(), catalog, 'dev');
  assert.deepStrictEqual(rows.map((r) => `${r.name}:${r.kind}`), ['target_socket:tlm_target', 'initiator_socket:tlm_initiator', 'reset:signal_in', 'kick:signal_out']);
  assert.ok(rows.every((r) => !r.unknown));
  assert.deepStrictEqual(connect.portRows(doc(), catalog, 'listener').map((r) => r.name), ['target_socket', 'initiator_socket', 'reset', 'go']);
});

test('stub: the registers view and the platform view know a stub from the platform itself', () => {
  const d = doc();
  const ps = registers.peripherals(d, [], ['router']);
  assert.deepStrictEqual(ps.map((p) => p.module), ['dev']);
  assert.strictEqual(ps[0].address, 0x09030000n);
  assert.deepStrictEqual(ps[0].registers.map((r) => `${r.name}@${r.offset} ${r.access}`), ['id@0 ro', 'ctrl@4 rw', 'status@8 rw', 'plain@12 rw']);
  assert.deepStrictEqual(stub.summary(d.modules.dev).map((r) => `${r.kind}|${r.name}|${r.text}`), [
    'register|id|reset 0x53545542. read only',
    'register|ctrl|after a write of 0x1: write 0xabcd1234 to 0x50000000. after a write of 0x4: drive kick high after 10 ns',
    'register|status|before a read: set bits 0x1 to 0x1',
    'register|plain|reset 0x77',
    'at start||write 0x5a to 0x50000008 after 100 ns',
  ]);
  const view = require('../lib/webview/view');
  const a = core.analyze(d, { catalog });
  const forms = require('../lib/platform/params').moduleForms(d, a, catalog);
  const html = view.render(d, a, 'n', 'csp', null, forms, { connections: new Map(Object.keys(core.modulesOf(d)).map((b) => [b, connect.portRows(d, catalog, b)])) });
  assert.ok(html.includes('data-tab="stub">Behavior <span class="count">5</span>'));
  assert.ok(html.includes('drive kick high after 10 ns'));
  assert.ok(!/ style="/.test(html));
});

test('stub: the platform schema takes a stub', () => {
  let Ajv;
  try { Ajv = require('ajv'); } catch (e) { return; }
  const validate = new Ajv({ allErrors: true, strict: false }).compile(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', 'qbox-platform.schema.json'), 'utf8')));
  assert.ok(validate(doc()), JSON.stringify(validate.errors));
  const bad = doc();
  bad.modules.dev.stub.registers[0].offset = 4;
  assert.ok(!validate(bad));
  const bad2 = doc();
  bad2.modules.dev.stub.atStart[0].value = 1;
  assert.ok(!validate(bad2));
});

// ---- movers: a stub that copies memory (stub_copy)
const dmaDoc = () => ({
  schemaVersion: '0.2',
  name: 'dma',
  modules: {
    router: { type: 'router' },
    ddr: { type: 'gs_memory', ports: { target_socket: { address: '0x40000000', size: '0x10000000', bind: 'router.initiator_socket' } } },
    dma: {
      type: 'generic_lua_model',
      ports: { target_socket: { address: '0x09040000', size: '0x1000', bind: 'router.initiator_socket' }, initiator_socket: { bind: 'router.target_socket' } },
      stub: {
        registers: [
          { name: 'src', address: '0x0' }, { name: 'src_hi', address: '0x14' }, { name: 'dst', address: '0x4' }, { name: 'len', address: '0x8' },
          { name: 'ctrl', address: '0xc', reactions: [{ on: 'post_write', if: '0x1', then: [{ copy: 'xfer', afterNs: 5 }] }] },
          { name: 'status', address: '0x10' },
        ],
        movers: [{ name: 'xfer', from: 'src', fromHigh: 'src_hi', to: 'dst', bytes: 'len', mbps: 100, onDone: [{ write: '0x09040010', data: '0x1' }] }],
      },
    },
  },
});

test('stub: a mover becomes a stub_copy module wired to the stub with signals', () => {
  const d = dmaDoc();
  assert.deepStrictEqual(core.analyze(d).problems, []);
  const lua = core.generate(d);
  // the action raises the start signal, and lowers it again
  assert.ok(lua.includes('{ name = "vp_copy_xfer", output = true, after_ns = 5 }, { name = "vp_copy_xfer", output = false, after_ns = 6 }'), lua);
  assert.ok(lua.includes('vp_copy_xfer = {bind = "&platform.vp_stub_copy_dma_xfer.start"};'));
  // onDone hangs on the mover's done signal; no onError, so no error signal
  assert.ok(lua.includes('{ name = "vp_copied_xfer", on_true = { { address = 0x09040010, data = 0x1 } } };'));
  assert.ok(!lua.includes('vp_copy_failed_xfer'));
  // the mover reads the stub's registers at their addresses on the bus
  assert.ok(lua.includes('platform["vp_stub_copy_dma_xfer"] = { moduletype = "stub_copy"; src_reg = 0x9040000; src_hi_reg = 0x9040014; dst_reg = 0x9040004; bytes_reg = 0x9040008; mbps = 100; '
    + 'initiator_socket = {bind = "&router.target_socket"}; done = {bind = "&dma.vp_copied_xfer"} }'), lua.split('\n').filter((l) => /stub_copy/.test(l)).join('\n'));
  assert.strictEqual(stub.hasMovers(core.modulesOf(d)), true);
  assert.ok(stub.summary(d.modules.dma).some((r) => r.kind === 'mover' && /copies len bytes from src to dst at 100 MB\/s\. when done: write 0x1 to 0x09040010/.test(r.text)));
  // numbers instead of registers, and a stub inside a subsystem
  const s = { schemaVersion: '0.2', name: 's', modules: { router: d.modules.router, io: { type: 'Container', modules: { dma: d.modules.dma } } } };
  s.modules.io.modules.dma.stub.movers[0] = { name: 'xfer', from: '0x40000000', to: '0x40100000', bytes: 4096 };
  s.modules.io.modules.dma.ports.initiator_socket.bind = 'router.target_socket';
  const l2 = core.generate(s);
  assert.ok(l2.includes('platform["vp_stub_copy_io_dma_xfer"] = { moduletype = "stub_copy"; src = 0x40000000; dst = 0x40100000; bytes = 0x1000; initiator_socket = {bind = "&router.target_socket"} }'), l2.split('\n').filter((l) => /stub_copy/.test(l)).join('\n'));
  assert.ok(l2.includes('vp_copy_xfer = {bind = "&platform.vp_stub_copy_io_dma_xfer.start"};'));
});

test('stub: mistakes in movers are reported', () => {
  const problems = (change) => { const d = dmaDoc(); change(d.modules.dma); return core.analyze(d).problems.map((p) => p.message); };
  const has = (list, re) => assert.ok(list.some((m) => re.test(m)), `${re} not in\n${list.join('\n')}`);
  has(problems((m) => { m.stub.movers[0].from = 'nothing'; }), /"from" is neither a number nor a register/);
  has(problems((m) => { m.stub.movers[0].toHigh = 'len'; m.stub.movers[0].to = '0x1000'; }), /"toHigh" only makes sense when "to" is a register/);
  has(problems((m) => { m.stub.registers[4].reactions[0].then[0].copy = 'other'; }), /the stub has no mover "other"/);
  has(problems((m) => { m.stub.registers[4].reactions[0].then[0].copy = 'other'; }), /mover xfer is never started/);
  has(problems((m) => { delete m.ports.initiator_socket; }), /initiator_socket is not bound to a router/);
  has(problems((m) => { delete m.stub.movers[0].onDone; }), /has no onDone/);
  has(problems((m) => { m.stub.movers[0].mbps = -1; }), /mbps must be a number, 0 or more/);
  has(problems((m) => { m.stub.movers.push({ name: 'xfer', from: 0, to: 0, bytes: 0 }); }), /two movers are named xfer/);
  has(problems((m) => { m.stub.signals = [{ name: 'vp_copied_x', onTrue: [{ write: '0x0', data: 0 }] }]; }), /names that begin with vp_copy_ and vp_copied_ are the mover's/);
});

test('stub: a mover that gathers from, or scatters into, a list of blocks', () => {
  const d = dmaDoc();
  d.modules.dma.stub.movers[0] = { name: 'xfer', from: 'src', fromList: true, to: 'dst', onDone: [{ write: '0x09040010', data: '0x1' }] };
  assert.deepStrictEqual(core.analyze(d).problems, []); // no "bytes": the list says how many
  const lua = core.generate(d);
  assert.ok(lua.includes('moduletype = "stub_copy"; src_reg = 0x9040000; dst_reg = 0x9040004; src_list = true; initiator_socket'), lua.split('\n').filter((l) => /stub_copy/.test(l)).join('\n'));
  assert.ok(stub.summary(d.modules.dma).some((r) => r.kind === 'mover' && /copies the bytes from the blocks listed at src to dst/.test(r.text)));
  d.modules.dma.stub.movers[0] = { name: 'xfer', from: '0x40000000', to: 'dst', toList: true, bytes: 4096 };
  assert.ok(core.generate(d).includes('src = 0x40000000; dst_reg = 0x9040004; bytes = 0x1000; dst_list = true;'));
  assert.ok(stub.summary(d.modules.dma).some((r) => /copies at most 0x1000 bytes from 0x40000000 to the blocks listed at dst/.test(r.text)));
  // without a list, "bytes" is still needed
  d.modules.dma.stub.movers[0] = { name: 'xfer', from: 'src', to: 'dst' };
  assert.ok(core.analyze(d).problems.some((p) => /"bytes" is missing/.test(p.message)));
  d.modules.dma.stub.movers[0] = { name: 'xfer', from: 'src', to: 'dst', fromList: 'yes' };
  assert.ok(core.analyze(d).problems.some((p) => /fromList must be true or false/.test(p.message)));
});

test('stub: a platform with movers needs stub_copy.so in the QBox build', () => {
  const launch = require('../lib/sim/launch');
  assert.ok(/stub_copy\.so/.test(launch.missingQboxLibrary(dmaDoc(), '/q/build', () => false)));
  assert.strictEqual(launch.missingQboxLibrary(dmaDoc(), '/q/build', (f) => f === '/q/build/stub_copy.so'), '');
  assert.strictEqual(launch.missingQboxLibrary(doc(), '/q/build', () => false), '');
});

test('stub: the platforms of these tests, and the model starters, are valid against the schemas', () => {
  // Needs ajv, a development dependency (as the schema tests do).
  let Ajv;
  try { Ajv = require('ajv'); } catch (e) { return; }
  const schema = (f) => new Ajv({ allErrors: true, strict: false }).compile(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', f), 'utf8')));
  const platform = schema('qbox-platform.schema.json');
  for (const d of [doc(), dmaDoc()]) assert.ok(platform(d), JSON.stringify(platform.errors));
  // operands as numbers too
  const fixed = dmaDoc();
  fixed.modules.dma.stub.movers[0] = { name: 'xfer', from: '0x40000000', to: 1024, bytes: 4096 };
  assert.ok(platform(fixed), JSON.stringify(platform.errors));
  const model = schema('qbox-model.schema.json');
  const modelgen = require('../lib/generate/modelgen');
  for (const k of [undefined, 'dma', 'timer']) assert.ok(model(modelgen.template('m', k)), `${k}: ${JSON.stringify(model.errors)}`);
});

'use strict';
// Run with: node test/model.test.js (every file: npm test)
const { test } = require('./harness');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const core = require('../lib/platform/core');
const { load } = require('./helpers');

// ------------------------------------------------------------------ modeling wizard
test('model: the starting description is valid and generates every file', () => {
  const modelgen = require('../lib/generate/modelgen');
  const spec = modelgen.template('my_timer');
  assert.deepStrictEqual(modelgen.check(spec).problems, []);
  const files = modelgen.files(spec);
  assert.deepStrictEqual(files.map((f) => `${f.path}${f.once ? ' (once)' : ''}`),
    ['include/my_timer_regs.h', 'test/my_timer_selftest.cc', 'include/my_timer.h (once)', 'src/my_timer.cc (once)', 'CMakeLists.txt (once)']);
  const regs = files[0].text;
  assert.match(regs, /class my_timer_regs : public sc_core::sc_module/);
  assert.match(regs, /tlm_utils::simple_target_socket<my_timer_regs, DEFAULT_TLM_BUSWIDTH> target_socket;/);
  assert.match(regs, /InitiatorSignalSocket<bool> irq; \/\/ Interrupt request/);
  assert.match(regs, /cci::cci_param<uint64_t> p_clock_hz;/);
  assert.match(regs, /p_clock_hz\("clock_hz", 1000000ull, "Input clock frequency in Hz"\)/);
  assert.match(regs, /static constexpr uint32_t CTRL_IRQ_EN_MASK = 0x2u;/);
  assert.match(regs, /r_ID = 0x10001u;/);
  // Access types: w1c clears written ones, ro has no write hook, everyone else calls it.
  assert.match(regs, /r_STATUS = \(uint32_t\)\(old & ~\(merged & written\)\); \/\/ write 1 to clear/);
  assert.match(regs, /write to read-only ID ignored/);
  assert.ok(!/after_write_ID/.test(regs));
  assert.match(regs, /virtual uint32_t read_CTRL\(uint32_t value\) \{ return value; \}/);
  assert.match(regs, /void set_irq\(bool value\) \{ if \(irq.size\(\)\) irq->write\(value\); \}/);
  assert.match(files[2].text, /class my_timer : public my_timer_regs/);
  assert.match(files[3].text, /void module_register\(\) \{ GSC_MODULE_REGISTER_C\(my_timer\); \}/);
  const st = files[1].text;
  assert.match(st, /expect\("ID ignores writes", rd\(0xfc, 4\), 0x10001ull\);/);
  assert.match(st, /expect\("STATUS write 1 clears that bit only", rd\(0x4, 4\), 0xfffffffeull\);/);
  assert.match(st, /Unmapped offset 0x8\./);
});

test('model: checks catch overlaps, bad sizes, fields and names', () => {
  const modelgen = require('../lib/generate/modelgen');
  const spec = modelgen.template('t');
  spec.registers.push(
    { name: 'BAD', offset: '0x2', size: 4 },                       // overlaps CTRL and STATUS, unaligned
    { name: 'BIG', offset: '0x20', size: 2, reset: '0x10000' },    // reset too big
    { name: 'FAR', offset: '0x1000', size: 4 },                    // beyond the region
    { name: 'F', offset: '0x30', fields: [{ name: 'A', bits: '3:0' }, { name: 'B', bits: '2' }, { name: 'C', bits: '40' }] },
    { name: 'CTRL', offset: '0x40' });                             // duplicate name
  spec.params.push({ name: 'irq', type: 'bool' }, { name: 'x', type: 'float' }, { name: 'n', type: 'uint32_t', default: -1 });
  spec.inputs.push({ name: 'class' });
  const msgs = modelgen.check(spec).problems.map((p) => `${p.severity}: ${p.message}`).join('\n');
  for (const want of [/error: CTRL and BAD overlap/, /warning: BAD: offset 0x2 is not aligned/, /BIG: reset value 0x10000 does not fit in 2 bytes/,
    /FAR: ends at 0x1004, beyond regionSize 0x1000/, /F.B: overlaps another field/, /F.C: bit 40 is beyond a 4-byte register/,
    /"CTRL" is already used/, /outputs\[0\].name: "irq" is already used by params\[1\].name/, /x: type must be one of/, /n: default cannot be negative/, /"class" is reserved/]) {
    assert.match(msgs, want);
  }
  assert.throws(() => modelgen.files(spec), /overlap/);
  assert.deepStrictEqual(modelgen.bitsOf('7:4'), { msb: 7, lsb: 4 });
  assert.strictEqual(modelgen.bitsOf('4:7'), null);
});

test('model: files on disk, catalog merge, and the dylib a platform writes', () => {
  const os = require('os');
  const modelgen = require('../lib/generate/modelgen');
  const models = require('../lib/generate/models');
  const modules = require('../lib/platform/modules');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-model-'));
  const dir = path.join(root, 'models', 'my_timer');
  fs.mkdirSync(dir, { recursive: true });
  const specFile = path.join(dir, 'my_timer.model.json');
  const spec = modelgen.template('my_timer');
  let r = models.writeFiles(specFile, spec);
  assert.strictEqual(r.written.length, 5);
  // The user's files survive regeneration; unchanged generated files are not rewritten.
  fs.writeFileSync(path.join(dir, 'include', 'my_timer.h'), '// mine\n');
  spec.registers.push({ name: 'EXTRA', offset: '0x8' });
  r = models.writeFiles(specFile, spec);
  assert.deepStrictEqual(r.written.sort(), ['include/my_timer_regs.h', 'test/my_timer_selftest.cc']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'include', 'my_timer.h'), 'utf8'), '// mine\n');
  assert.deepStrictEqual(models.writeFiles(specFile, spec).written, []);
  // A built model's catalog entry joins the QBox catalog, unless the name is taken.
  const cf = models.catalogFileFor(specFile, 'my_timer');
  fs.mkdirSync(path.dirname(cf));
  fs.writeFileSync(cf, JSON.stringify({ modules: { my_timer: { library: 'my_timer.so', introspection: { status: 'ok', ports: [{ name: 'target_socket', kind: 'tlm_target' }], params: [] } }, Pl011: { library: 'x.so' } } }));
  const base = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8'));
  const m = models.merge(base, [models.loadModelCatalog(cf)]);
  assert.deepStrictEqual(m.clashes, ['Pl011']);
  assert.strictEqual(m.catalog.modules.my_timer.library, path.join(dir, 'build', 'my_timer.so'));
  assert.strictEqual(m.catalog.modules.Pl011.library, base.modules.Pl011.library);
  assert.strictEqual(base.modules.my_timer, undefined);
  // Added to a platform in <root>/platforms/x: the library relative to the platform.
  const top = path.join(root, 'platforms', 'x');
  assert.deepStrictEqual(modules.moduleDef(m.catalog, 'my_timer', [], top), { type: 'my_timer', dylib: '${TOP}../../models/my_timer/build/my_timer' });
  assert.deepStrictEqual(modules.moduleDef(m.catalog, 'Pl011', []), { type: 'Pl011', dylib: 'uart-pl011' });
  // The generator expands ${TOP} in dylib; a plain name is emitted as before.
  const d = load();
  d.modules.t = { type: 'my_timer', dylib: '${TOP}../../models/my_timer/build/my_timer' };
  const lua = core.generate(d);
  assert.match(lua, /dylib_path = top\(\)\.\."\.\.\/\.\.\/models\/my_timer\/build\/my_timer";/);
  assert.match(lua, /dylib_path = "uart-pl011";/);
});

test('model: exact 64-bit defaults, and a debug transport that follows TLM-2', () => {
  const modelgen = require('../lib/generate/modelgen');
  const spec = modelgen.template('t64');
  spec.params.push({ name: 'mask', type: 'uint64_t', default: '0xffffffffffffffff' }, { name: 'w', type: 'uint32_t', default: '0xffffffff' },
    { name: 'neg', type: 'int64_t', default: -5 });
  const regs = modelgen.files(spec)[0].text;
  assert.match(regs, /p_mask\("mask", 18446744073709551615ull,/);
  assert.match(regs, /p_w\("w", 4294967295u,/);
  assert.match(regs, /p_neg\("neg", -5ll,/);
  // Values that do not fit, or a JSON number that already lost digits, are errors.
  const bad = modelgen.template('t65');
  bad.params.push({ name: 'a', type: 'uint64_t', default: '0x10000000000000000' }, { name: 'b', type: 'uint32_t', default: '0x100000000' },
    { name: 'c', type: 'uint64_t', default: 2 ** 64 }); // what JSON.parse makes of 18446744073709551615
  const msgs = modelgen.check(bad).problems.map((p) => p.message).join('\n');
  assert.match(msgs, /a: default .* does not fit in uint64_t/);
  assert.match(msgs, /b: default 4294967296 does not fit in uint32_t/);
  assert.match(msgs, /c: default .* too large to be exact/);
  // transport_dbg: 0 bytes on an error, and no streaming-width or byte-enable check (debug initiators leave them 0).
  assert.match(regs, /transport_dbg\(tlm::tlm_generic_payload& txn\) \{ access\(txn, true\); return txn.is_response_ok\(\) \? txn.get_data_length\(\) : 0; \}/);
  assert.match(regs, /if \(!debug && \(txn.get_byte_enable_ptr\(\) \|\| txn.get_streaming_width\(\) < len\)\)/);
});

test('model: a bus socket and timers, and the two starters that work as generated', () => {
  const modelgen = require('../lib/generate/modelgen');
  const dma = modelgen.template('my_dma', 'dma');
  assert.deepStrictEqual(modelgen.check(dma).problems, []);
  const files = Object.fromEntries(modelgen.files(dma).map((f) => [f.path, f.text]));
  const regs = files['include/my_dma_regs.h'];
  assert.ok(regs.includes('tlm_utils::simple_initiator_socket<my_dma_regs, DEFAULT_TLM_BUSWIDTH> bus;') && regs.includes(', bus("bus")'));
  assert.ok(regs.includes('bool bus_copy(uint64_t from, uint64_t to, uint64_t len, unsigned chunk = 4096)'));
  assert.ok(regs.includes('void start_transfer_ns(double ns)') && regs.includes('virtual void on_transfer() {}') && regs.includes('SC_THREAD(run_transfer);'));
  assert.ok(!regs.includes('SC_HAS_PROCESS'));
  const user = files['include/my_dma.h'];
  assert.ok(user.includes('void on_transfer() override') && user.includes('bus_copy(r_SRC, r_DST, r_LEN)') && !/^\s*\/\/ void after_write/m.test(user));
  assert.ok(files['test/my_dma_selftest.cc'].includes('dut.bus.bind(t.ram_socket);') && files['test/my_dma_selftest.cc'].includes('sc_core::sc_stop();'));
  const timer = modelgen.template('my_timer', 'timer');
  assert.deepStrictEqual(modelgen.check(timer).problems, []);
  const tfiles = Object.fromEntries(modelgen.files(timer).map((f) => [f.path, f.text]));
  assert.ok(tfiles['include/my_timer.h'].includes('void on_expire() override') && !tfiles['include/my_timer_regs.h'].includes('simple_initiator_socket'));
  // a starter whose registers were renamed falls back to the commented example
  const renamed = modelgen.template('my_dma', 'dma');
  renamed.registers[0].name = 'SOURCE';
  const fallback = Object.fromEntries(modelgen.files(renamed).map((f) => [f.path, f.text]))['include/my_dma.h'];
  assert.ok(!fallback.includes('bus_copy(r_SRC') && fallback.includes('// void after_write_') && fallback.includes('bus_copy(from, to, len)'));
  // the plain template is unchanged: no bus, no timers
  const plain = Object.fromEntries(modelgen.files(modelgen.template('p')).map((f) => [f.path, f.text]));
  assert.ok(!plain['include/p_regs.h'].includes('bus_copy') && !plain['test/p_selftest.cc'].includes('ram_socket'));
  // mistakes
  const bad = (change) => { const s = modelgen.template('x', 'dma'); change(s); return modelgen.check(s).problems.map((p) => p.message).join('\n'); };
  assert.ok(/bus must be true or false/.test(bad((s) => { s.bus = 'yes'; })));
  assert.ok(/already used/.test(bad((s) => { s.timers.push({ name: 'irq' }); })));
  assert.ok(/starter must be one of/.test(bad((s) => { s.starter = 'uart'; })));
});

test('model: the state a checkpoint keeps: registers, state variables, running timers', () => {
  const modelgen = require('../lib/generate/modelgen');
  const spec = modelgen.template('dev', 'dma');
  spec.state = [{ name: 'count', type: 'uint64_t', description: 'Transfers done' }, { name: 'armed', type: 'bool' }];
  assert.deepStrictEqual(modelgen.check(spec).problems, []);
  const regs = Object.fromEntries(modelgen.files(spec).map((f) => [f.path, f.text]))['include/dev_regs.h'];
  assert.ok(regs.includes('cci::cci_param<std::string> p_vp_state;') && regs.includes('p_vp_state("vp_state", ""'));
  assert.ok(regs.includes('uint64_t s_count = 0; // Transfers done') && regs.includes('bool s_armed = false;'));
  // what is written out, and what is read back
  assert.ok(regs.includes('o << "r.CTRL=" << (unsigned long long)r_CTRL << ";";') && regs.includes('o << "s.count=" << (unsigned long long)s_count << ";";'));
  assert.ok(regs.includes('if (armed_transfer) o << "t.transfer=" << due_transfer.to_seconds() * 1e9 << ";";'));
  assert.ok(regs.includes('if (key == "s.armed") s_armed = (bool)std::strtoull(val.c_str(), nullptr, 0);'));
  assert.ok(regs.includes('if (key == "t.transfer") start_transfer_ns(std::max(0.0, std::strtod(val.c_str(), nullptr) - sc_core::sc_time_stamp().to_seconds() * 1e9));'));
  assert.ok(regs.includes('virtual void after_restore() {}') && regs.includes('after_restore();'));
  // the starters drive their interrupt again after a restore, and keep nothing in members a checkpoint would lose
  for (const k of ['dma', 'timer']) {
    const user = Object.fromEntries(modelgen.files(modelgen.template('m', k)).map((f) => [f.path, f.text]))['include/m.h'];
    assert.ok(user.includes('void after_restore() override { update_irq(); }') && !/\bm_[a-z]+ = /.test(user), k);
  }
  const bad = (change) => { const s = modelgen.template('x'); change(s); return modelgen.check(s).problems.map((p) => p.message).join('\n'); };
  assert.ok(/type must be one of bool, uint32_t, uint64_t, double/.test(bad((s) => { s.state = [{ name: 'a', type: 'int' }]; })));
  assert.ok(/already used/.test(bad((s) => { s.state = [{ name: 'irq' }]; })));
  assert.ok(/vp_state is the name of the parameter/.test(bad((s) => { s.params.push({ name: 'vp_state', type: 'string' }); })));
});

test('model: the I/O starters (GPIO, PWM, I2C master, SPI master) work as generated and fall back when changed', () => {
  const modelgen = require('../lib/generate/modelgen');
  const starters = require('../lib/generate/starters');
  assert.deepStrictEqual(starters.KINDS, ['gpio', 'pwm', 'i2c', 'spi']);
  let Ajv;
  try { Ajv = require('ajv'); } catch (e) { Ajv = null; }
  const valid = Ajv ? new Ajv({ allErrors: true, strict: false }).compile(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', 'qbox-model.schema.json'), 'utf8'))) : null;
  for (const k of starters.KINDS) {
    const spec = modelgen.template('io_' + k, k);
    assert.deepStrictEqual(modelgen.check(spec).problems, [], k);
    if (valid) assert.ok(valid(spec), `${k}: ${JSON.stringify(valid.errors)}`);
    assert.ok(starters.LABELS[k].label && /works as generated/.test(starters.LABELS[k].description));
    const files = Object.fromEntries(modelgen.files(spec).map((f) => [f.path, f.text]));
    const user = files[`include/io_${k}.h`];
    // real behaviour, not the commented example; every hook it overrides exists in the generated base
    assert.ok(user.includes('void after_restore() override') && !user.includes('// Override the hooks'), k);
    const base = files[`include/io_${k}_regs.h`];
    for (const m of user.matchAll(/(?:void|uint32_t) ((?:after_write|read|on)_\w+)\([^)]*\) override/g)) assert.ok(new RegExp(`virtual \\w+ ${m[1]}\\(`).test(base), `${k}: ${m[1]}`);
    for (const m of user.matchAll(/\b(set_\w+|start_\w+|cancel_\w+|running_\w+)\(/g)) assert.ok(base.includes(m[1] + '('), `${k}: ${m[1]}`);
    // a register renamed before the first generation: the behaviour no longer fits, the example is written instead
    const changed = modelgen.template('io_' + k, k);
    changed.registers[0].name = 'RENAMED';
    assert.ok(Object.fromEntries(modelgen.files(changed).map((f) => [f.path, f.text]))[`include/io_${k}.h`].includes('// Override the hooks'), k);
  }
  // what each has to connect
  assert.deepStrictEqual(modelgen.template('g', 'gpio').inputs.map((i) => i.name), ['in_0', 'in_1', 'in_2', 'in_3']);
  assert.deepStrictEqual(modelgen.template('p', 'pwm').timers.map((t) => t.name), ['period', 'fall']);
});

'use strict';
// A table of registers (CSV, or copied out of a spreadsheet) into a stub, a model, a register description.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test } = require('./harness');
const { catalog } = require('./helpers');
const regtable = require('../lib/generate/regtable');
const ipxact = require('../lib/generate/ipxact');
const core = require('../lib/platform/core');
const modules = require('../lib/platform/modules');
const jsonedit = require('../lib/platform/jsonedit');
const registers = require('../lib/analysis/registers');

test('register table: the columns by name, numbers as people write them, fields, access', () => {
  const { doc, block } = regtable.parseAny(regtable.template(), '/x/my uart.csv');
  assert.strictEqual(block.name, 'my_uart');
  assert.strictEqual(block.range, 0x1000n);
  assert.deepStrictEqual(block.registers.map((r) => [r.name, Number(r.offset), r.access, Number(r.reset), r.fields.length]),
    [['ID', 0, 'ro', 0x12345678, 0], ['CTRL', 4, 'rw', 0, 3], ['STATUS', 8, 'ro', 1, 3], ['DATA', 12, 'rw', 0, 0], ['IRQ_STATUS', 16, 'rw', 0, 2]]);
  assert.ok(/w1c is taken as rw/.test(block.notes.join(' ')));
  // The same block is a model and a register description, through what the IP-XACT import uses.
  const m = ipxact.toModel(doc, block, { name: 'my_uart' });
  assert.deepStrictEqual(m.problems.filter((p) => p.severity === 'error'), []);
  assert.deepStrictEqual(m.spec.registers[1].fields, [{ name: 'EN', bits: '0' }, { name: 'MODE', bits: '3:1' }, { name: 'IRQ_EN', bits: '8' }]);
  registers.expand(ipxact.toDescription(doc, block, { types: ['x'] }), 'x.registers.json');
  for (const [text, value] of [['0x10', 16n], ['10h', 16n], ["8'h1f", 31n], ['1_000', 1000n], ['0b101', 5n]]) assert.strictEqual(regtable.number(text, 'n'), value);
});

test('register table: tab-separated with a field a row, a width column, a 64-bit register; what is wrong is said with its line', () => {
  const t = 'Register\tAddr\tField\tBits\tType\tDefault\tComment\tWidth\nCTRL\t10h\t\t\t\t0x3\tctl\t\n\t\tEN\t0\trw\t\tenable\t\n\t\tBUSY\t31\tro\t\tbusy\t\nWIDE\t0x18\t\t\t\t0x1_0000_0001\t\t64\n';
  const { block } = regtable.parse(t);
  assert.deepStrictEqual(block.registers[0].fields, [{ name: 'EN', msb: 0, lsb: 0, description: 'enable' }, { name: 'BUSY', msb: 31, lsb: 31, description: 'busy' }]);
  assert.strictEqual(block.registers[1].size, 8);
  const stub = regtable.toStub(block);
  // The read-only field of a written register keeps its reset value; 64 bits are two registers.
  assert.deepStrictEqual(stub.registers.map((r) => [r.name, r.address, r.reset, r.writeMask]),
    [['CTRL', '0x10', '0x3', '0x7fffffff'], ['WIDE_lo', '0x18', '0x1', undefined], ['WIDE_hi', '0x1c', '0x1', undefined]]);
  assert.throws(() => regtable.parse('name,offset\nA,zz\n'), /line 2: offset: "zz" is not a number/);
  assert.throws(() => regtable.parse('name\nA\n'), /needs a name column and an offset column/);
  assert.throws(() => regtable.parse('name,offset,access\nA,0,foo\nB,4,rw\nB2\n'), /line 2: A: access "foo"[\s\S]*line 4: B2 has no offset/);
});

test('register table: a stub added to a platform has no problem and generates; replacing keeps the reactions of the names that stay', () => {
  const file = path.join(__dirname, '..', 'templates', 'ubuntu-aarch64.platform.json');
  const text = fs.readFileSync(file, 'utf8');
  const { block } = regtable.parseAny(regtable.template(), 'dev.csv');
  const a0 = core.analyze(JSON.parse(text), { catalog });
  const { def } = regtable.stubModule(block, { address: '0x9100000', router: a0.routers[0] });
  const e = modules.addModuleEdit(text, 'dev', def);
  const added = jsonedit.apply(text, e);
  const doc = JSON.parse(added);
  assert.strictEqual(doc.modules.dev.stub.registers.length, 5);
  const a = core.analyze(doc, { catalog });
  assert.deepStrictEqual(a.problems.filter((p) => p.severity === 'error').map((p) => p.message), []);
  assert.ok(a.memoryMap.some((m) => m.instance === 'dev' && m.start === 0x9100000n && m.size === 0x1000n));
  assert.ok(/\bdev = \{[^\n]*generic_lua_model/.test(core.generate(doc, {})) || /dev = \{\s*\n?\s*moduletype = "generic_lua_model"/.test(core.generate(doc, {})), core.generate(doc, {}).split("\n").filter((l) => /dev/.test(l)).slice(0, 3).join("|"));
  const had = [{ name: 'CTRL', address: '0x4', reactions: [{ on: 'post_write', then: [] }] }, { name: 'GONE', address: '0x40', reactions: [{ on: 'pre_read', set: 1 }] }, { name: 'DATA', address: '0xc' }];
  const m = regtable.mergeStub(had, regtable.toStub(block).registers);
  assert.deepStrictEqual([m.kept, m.lost, m.registers.find((r) => r.name === 'CTRL').reactions.length], [['CTRL'], ['GONE'], 1]);
  const again = jsonedit.apply(added, jsonedit.setProperty(added, ['modules', 'dev', 'stub'], 'registers', (ind) => regtable.renderRegisters(m.registers, ind, jsonedit.stepOf(added))));
  assert.strictEqual(JSON.parse(again).modules.dev.stub.registers[1].reactions.length, 1);
});

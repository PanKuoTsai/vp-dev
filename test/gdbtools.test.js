'use strict';
// Run with: node test/run.js gdbtools (every file: npm test)
const { test, testAsync } = require('./harness');
const assert = require('assert');

test('jump to cursor: a breakpoint with several locations as CDT gives it (an array)', () => {
  const j = require('../lib/debug/jump');
  // CDT's MI parser: bkpt=[{head}, {loc 1}, {loc 2}] for <MULTIPLE>.
  const arr = { bkpt: [{ number: '7', addr: '<MULTIPLE>' }, { number: '7.1', addr: '0x100', func: 'f', line: '3' }, { number: '7.2', addr: '0x200', func: 'g', line: '3' }] };
  assert.deepStrictEqual(j.breakpointAddresses(arr).map((a) => [a.address, a.func]), [[0x100n, 'f'], [0x200n, 'g']]);
  assert.strictEqual(j.breakpointNumber(arr), '7'); // so the temporary breakpoint is deleted again
  assert.strictEqual(j.breakpointNumber({ bkpt: { number: '3', addr: '0x10' } }), '3');
  assert.strictEqual(j.breakpointNumber({}), undefined);
});

testAsync('find in memory: a short read over an unmapped page does not shift the addresses after it', async () => {
  const t = require('../lib/debug/gdbtools');
  // 0x0000-0x0fff mapped; 0x1000-0x1fff unmapped; 0x2000-0x2fff mapped. Chunks of 0x1800.
  const mem = Buffer.alloc(0x3000, 0);
  mem.write('AB', 0x0ffe, 'latin1'); // "AB" right before the hole
  mem.write('CD', 0x2000, 'latin1'); // "CD" right after it: "BC" must not be found across the hole
  mem.write('ABCD', 0x2800, 'latin1');
  const read = async (a, n) => {
    const s = Number(a);
    if (s >= 0x1000 && s < 0x2000) return null;
    const stop = s < 0x1000 ? Math.min(s + n, 0x1000) : s + n; // readMemory stops at the hole
    return mem.subarray(s, stop);
  };
  const r = await t.search(read, 0n, 0x3000n, Buffer.from('BC'), { chunk: 0x1800 });
  assert.deepStrictEqual(r.hits, [0x2801n]);
  assert.strictEqual(r.unreadable, 0x1000n);
  const r2 = await t.search(read, 0n, 0x3000n, Buffer.from('CD'), { chunk: 0x1800 });
  assert.deepStrictEqual(r2.hits, [0x2000n, 0x2802n]);
});

test('gdb file arguments: backslashes of Windows paths are kept', () => {
  const t = require('../lib/debug/gdbtools');
  const km = require('../lib/debug/kmodules');
  assert.strictEqual(t.addSymbolFileCommand('C:\\work\\app.elf', '0x400b40'), 'add-symbol-file "C:\\\\work\\\\app.elf" 0x400b40');
  assert.strictEqual(t.addSymbolFileCommand('/a/m.ko', '0x1000'), 'add-symbol-file "/a/m.ko" 0x1000');
  assert.throws(() => t.gdbFileArg('a"b'), /without quotes/);
  assert.strictEqual(km.addSymbolFile('D:\\mods\\x.ko', { name: 'x', base: '0xffff000000001000', sections: [] }), 'add-symbol-file "D:\\\\mods\\\\x.ko" 0xffff000000001000');
});

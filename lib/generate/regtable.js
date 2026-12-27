'use strict';
/**
 * Registers from a table (CSV or tab-separated, as copied out of a
 * spreadsheet), in the shape the IP-XACT import
 * gives (so its toModel and toDescription take them), and as the registers
 * of a stub (lib/platform/stub.js).
 *
 * The table has a header row; the columns are found by name, in any order:
 *   name | register            the register (letters, digits, _)
 *   offset | address | addr    in the block; hexadecimal with 0x or an h suffix
 *   reset | default            the value after reset
 *   access | type | rw         rw, ro, wo (also r/w, r, w, w1c, rc, ...)
 *   size | bytes, width | bits bytes, or bits
 *   fields                     "EN[0]; MODE[3:1]; BUSY[31] ro"
 *   field, bits                one field a row, under its register's row
 *   description | comment
 * Other columns are left out, and said so in the notes.
 *
 * SystemRDL is not read here: convert it with PeakRDL (to IP-XACT, or to CSV).
 */
const { cells } = require('./perftable');

const MAX_REGISTERS = 4096;
const hex = (v) => '0x' + BigInt(v).toString(16);
const ident = (s, fallback = 'r') => {
  let n = String(s || '').trim().replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!n) n = fallback;
  if (/^[0-9]/.test(n)) n = fallback + '_' + n;
  return n;
};

/** A number as people write it in a register table: 0x10, 10h, 16, 0b101, 8'h10, 1_000. */
function number(text, what) {
  let t = String(text).trim().replace(/_/g, '');
  const v = /^\d*'([hdbo])([0-9a-f]+)$/i.exec(t);
  if (v) t = { h: '0x', d: '', b: '0b', o: '0o' }[v[1].toLowerCase()] + v[2];
  else if (/^[0-9a-f]+h$/i.test(t)) t = '0x' + t.slice(0, -1);
  if (!/^(0x[0-9a-f]+|0b[01]+|0o[0-7]+|\d+)$/i.test(t)) throw new Error(`${what}: "${text}" is not a number`);
  return BigInt(t);
}

const ACCESS = new Map([
  ['rw', 'rw'], ['r/w', 'rw'], ['wr', 'rw'], ['readwrite', 'rw'], ['read-write', 'rw'], ['read/write', 'rw'],
  ['ro', 'ro'], ['r', 'ro'], ['readonly', 'ro'], ['read-only', 'ro'], ['read', 'ro'],
  ['wo', 'wo'], ['w', 'wo'], ['writeonly', 'wo'], ['write-only', 'wo'], ['write', 'wo'],
]);
// Access types that need behaviour a table cannot give: kept as rw, with a note.
const SPECIAL = /^(w1c|rw1c|w1s|rw1s|w0c|rc|rs|wc|w1t|rwc|rw1t|wclr|rclr|rset|woclr|woset)$/i;

function accessOf(text, what, notes) {
  const t = String(text || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!t) return 'rw';
  if (ACCESS.has(t)) return ACCESS.get(t);
  if (SPECIAL.test(t)) { notes.push(`${what}: access ${text} is taken as rw; what a write or a read changes needs a reaction (a stub) or a hook (a model).`); return 'rw'; }
  throw new Error(`${what}: access "${text}" is not rw, ro or wo`);
}

/** "EN[0]; MODE[3:1] ro; BUSY" (the last: the next free bit) as [{ name, msb, lsb, access? }]. */
function fieldsOf(text, what, notes) {
  const out = [];
  let next = 0;
  for (const part of String(text || '').split(/[;\n]+/).map((x) => x.trim()).filter(Boolean)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[\s*(\d+)\s*(?::\s*(\d+)\s*)?\])?\s*([A-Za-z0-9/-]*)\s*(?:[:=-]\s*(.*))?$/.exec(part);
    if (!m) throw new Error(`${what}: field "${part}" is not NAME[msb:lsb]`);
    let msb = m[2] === undefined ? next : Number(m[2]);
    let lsb = m[3] === undefined ? msb : Number(m[3]);
    if (lsb > msb) [msb, lsb] = [lsb, msb];
    const f = { name: m[1], msb, lsb, description: (m[5] || '').trim() };
    if (m[4]) f.access = accessOf(m[4], `${what}.${m[1]}`, notes);
    out.push(f);
    next = msb + 1;
  }
  return out;
}

const COLUMNS = {
  name: ['name', 'register', 'reg', 'registername', 'regname'],
  offset: ['offset', 'address', 'addr', 'off'],
  reset: ['reset', 'default', 'resetvalue', 'defaultvalue', 'por', 'init'],
  access: ['access', 'type', 'rw', 'sw', 'mode', 'attr', 'attribute'],
  bytes: ['size', 'bytes'],
  bits: ['width', 'bits', 'regwidth'],
  fields: ['fields', 'bitfields'],
  field: ['field', 'fieldname', 'bitfield'],
  fieldBits: ['bit', 'bitrange', 'range', 'position', 'pos'],
  description: ['description', 'desc', 'comment', 'comments', 'note', 'notes', 'function'],
};

/** The register block of a doc for ipxact.toModel and toDescription: { doc, block }. */
function wrap(name, registers, notes, description = '') {
  registers.sort((a, b) => (a.offset < b.offset ? -1 : a.offset > b.offset ? 1 : 0));
  const seen = new Set();
  for (const r of registers) {
    let n = r.name;
    for (let k = 2; seen.has(n.toLowerCase()); k++) n = `${r.name}_${k}`;
    if (n !== r.name) notes.push(`Two registers would be named ${r.name}; the one at ${hex(r.offset)} is ${n}.`);
    r.name = n;
    seen.add(n.toLowerCase());
  }
  for (let i = 1; i < registers.length; i++) {
    const a = registers[i - 1], b = registers[i];
    if (a.offset + BigInt(a.size) > b.offset) notes.push(`${a.name} (${hex(a.offset)}) and ${b.name} (${hex(b.offset)}) overlap.`);
  }
  if (!registers.length) throw new Error('no registers found');
  if (registers.length > MAX_REGISTERS) throw new Error(`${registers.length} registers: more than ${MAX_REGISTERS}`);
  const last = registers[registers.length - 1];
  const end = last.offset + BigInt(last.size);
  let range = 0x1000n;
  while (range < end) range *= 2n;
  const block = { name, key: name, description, range, registers, notes };
  return { doc: { standard: 'table', vlnv: { name }, description, blocks: [block], notes: [] }, block };
}

function finishRegister(r, what, notes) {
  if (![1, 2, 4, 8].includes(r.size)) throw new Error(`${what}: a register of ${r.size} bytes; 1, 2, 4 or 8`);
  const top = r.size * 8 - 1;
  for (const f of r.fields) if (f.msb > top) throw new Error(`${what}: field ${f.name} goes up to bit ${f.msb} of a ${r.size * 8}-bit register`);
  const with_ = r.fields.filter((f) => f.access);
  if (with_.length && !r.accessGiven) {
    const set = new Set(with_.map((f) => f.access));
    if (set.size === 1 && with_.length === r.fields.length) r.access = [...set][0];
    else if (set.size > 1) notes.push(`${what}: fields of different access (${[...set].join(', ')}); the register is rw.`);
  }
  // A stub can keep the read-only bits of a register that is otherwise written.
  r.readOnlyBits = r.fields.reduce((m, f) => (f.access === 'ro' ? m | (((1n << BigInt(f.msb - f.lsb + 1)) - 1n) << BigInt(f.lsb)) : m), 0n);
  for (const f of r.fields) delete f.access;
  delete r.accessGiven;
  if (r.reset >= (1n << BigInt(r.size * 8))) throw new Error(`${what}: reset ${hex(r.reset)} does not fit ${r.size} bytes`);
  return r;
}

/** Registers of a table. name: what to call the block (the file's name). Returns { doc, block }. */
function parse(text, name = 'registers') {
  const rows = cells(text);
  if (rows.length < 2) throw new Error('a register table needs a header row and at least one register');
  const head = rows[0].cells.map((c) => c.trim().toLowerCase().replace(/[^a-z0-9]+/g, ''));
  const col = {};
  const used = new Set();
  for (const [key, names] of Object.entries(COLUMNS)) {
    const i = head.findIndex((h, k) => !used.has(k) && names.includes(h));
    col[key] = i;
    if (i >= 0) used.add(i);
  }
  // "bits" beside a field column is the field's bit range, not the register's width.
  if (col.field >= 0 && col.fieldBits < 0 && col.bits >= 0 && head[col.bits] === 'bits') {
    col.fieldBits = col.bits;
    col.bits = head.findIndex((h, k) => !used.has(k) && COLUMNS.bits.includes(h));
    if (col.bits >= 0) used.add(col.bits);
  }
  if (col.name < 0 || col.offset < 0) {
    throw new Error(`the header row needs a name column and an offset column; it has: ${rows[0].cells.map((c) => c.trim()).filter(Boolean).join(', ')}`);
  }
  const notes = [];
  const left = rows[0].cells.map((c) => c.trim()).filter((c, k) => c && !used.has(k));
  if (left.length) notes.push(`Columns left out: ${left.join(', ')}.`);
  const registers = [];
  const problems = [];
  let cur = null;
  for (const row of rows.slice(1)) {
    const get = (k) => (col[k] >= 0 && row.cells[col[k]] !== undefined ? row.cells[col[k]].trim() : '');
    const what = `line ${row.line}`;
    try {
      const nm = get('name'), off = get('offset');
      if (nm && off) {
        cur = { name: ident(nm), offset: number(off, `${what}: offset`), size: 4, access: 'rw', reset: 0n, description: get('description'), fields: [], line: row.line };
        if (cur.name !== nm) notes.push(`${what}: "${nm}" is named ${cur.name}.`);
        if (get('bytes')) cur.size = Number(number(get('bytes'), `${what}: size`));
        if (get('bits')) { const b = Number(number(get('bits'), `${what}: width`)); if (b % 8) throw new Error(`${what}: a width of ${b} bits is not whole bytes`); cur.size = b / 8; }
        if (get('reset') && !/^[-–xX?]+$/.test(get('reset'))) cur.reset = number(get('reset'), `${what}: reset`);
        if (get('access')) { cur.access = accessOf(get('access'), `${what}: ${cur.name}`, notes); cur.accessGiven = true; }
        if (get('fields')) cur.fields.push(...fieldsOf(get('fields'), `${what}: ${cur.name}`, notes));
        registers.push(cur);
        if (!get('field')) continue;
      } else if (nm && !off && !get('field')) {
        throw new Error(`${what}: ${nm} has no offset`);
      }
      if (get('field')) {
        if (!cur) throw new Error(`${what}: field ${get('field')} comes before any register`);
        const bits = get('fieldBits');
        const [f] = fieldsOf(`${ident(get('field'), 'f')}${bits ? `[${bits.replace(/[[\]]/g, '')}]` : ''}`, `${what}: ${cur.name}`, notes);
        // On a field's own row the description and the access are the field's.
        if (!(nm && off)) { f.description = get('description'); if (get('access')) f.access = accessOf(get('access'), `${what}: ${cur.name}.${f.name}`, notes); }
        if (!bits && cur.fields.length) { const top = Math.max(...cur.fields.map((x) => x.msb)); f.msb = f.lsb = top + 1; }
        cur.fields.push(f);
      }
    } catch (e) {
      problems.push(e.message);
    }
  }
  for (const r of registers) {
    try { finishRegister(r, `line ${r.line}: ${r.name}`, notes); } catch (e) { problems.push(e.message); }
    delete r.line;
  }
  if (problems.length) throw new Error(problems.join('\n'));
  return wrap(ident(name, 'registers'), registers, notes);
}

/** A register table by the file it came from (its name names the block). */
function parseAny(text, fileName = '') {
  const base = String(fileName).replace(/^.*[\\/]/, '').replace(/\.[^.]*$/, '') || 'registers';
  return parse(text, base);
}

// ---------------------------------------------------------------- a stub

/**
 * The registers of a stub (32 bits each) from a block: { registers, notes }.
 * A read-only register, and the read-only fields of one, keep their reset
 * value (writeMask); an 8-byte register becomes two, a smaller one is one
 * 32-bit register at its offset when that is a multiple of 4.
 */
function toStub(block) {
  const notes = [];
  const out = [];
  const add = (name, offset, reset, ro, description) => {
    const r = { name, address: hex(offset) };
    if (reset) r.reset = hex(reset);
    const mask = 0xffffffffn & ~BigInt(ro);
    if (mask !== 0xffffffffn) r.writeMask = hex(mask);
    if (description) r.description = description;
    out.push(r);
  };
  for (const r of block.registers) {
    const ro = r.access === 'ro' ? (1n << BigInt(r.size * 8)) - 1n : r.readOnlyBits || 0n;
    const fields = r.fields.length ? ` Fields: ${r.fields.map((f) => `${f.name}[${f.msb === f.lsb ? f.lsb : f.msb + ':' + f.lsb}]`).join(', ')}.` : '';
    const d = ((r.description ? r.description.replace(/[.;]?\s*$/, '.') : '') + fields).trim();
    if (r.offset % 4n) { notes.push(`${r.name} at ${hex(r.offset)} is not on a multiple of 4: a stub's registers are 32 bits wide; it is left out.`); continue; }
    if (r.size === 8) {
      add(r.name + '_lo', r.offset, r.reset & 0xffffffffn, ro & 0xffffffffn, d);
      add(r.name + '_hi', r.offset + 4n, r.reset >> 32n, ro >> 32n, d ? `Upper half of ${r.name}.` : '');
      notes.push(`${r.name} is 64 bits: the stub has ${r.name}_lo and ${r.name}_hi.`);
    } else {
      if (r.size < 4) notes.push(`${r.name} is ${r.size * 8} bits: in the stub it is a 32-bit register.`);
      add(r.name, r.offset, r.reset, ro, d);
    }
    if (r.access === 'wo') notes.push(`${r.name} is write-only: the stub reads back what was written.`);
  }
  const names = new Set();
  for (const r of out) {
    // A stub's names are case-sensitive Lua keys, but two that differ only in case confuse people.
    if (names.has(r.name)) throw new Error(`two registers of the stub would be called ${r.name}`);
    names.add(r.name);
  }
  return { registers: out, notes };
}

/** A new stub module for the platform: at address, of the block's size, on the router. */
function stubModule(block, { address, router, port = 'initiator_socket' }) {
  const { registers, notes } = toStub(block);
  return {
    def: {
      type: 'generic_lua_model',
      ports: { target_socket: { address: typeof address === 'string' ? address : hex(address), size: hex(block.range), bind: `${router}.${port}` } },
      stub: { registers },
    },
    notes,
  };
}

/**
 * The registers of a table in place of those a stub has: a register that keeps its name keeps its reactions.
 * Returns { registers, kept: [names], lost: [names of registers with reactions that are gone] }.
 */
function mergeStub(existing, fresh) {
  const old = new Map((existing || []).map((r) => [r.name, r]));
  const kept = [];
  const registers = fresh.map((r) => {
    const was = old.get(r.name);
    if (!was || !was.reactions) return r;
    kept.push(r.name);
    return Object.assign({}, r, { reactions: was.reactions });
  });
  const names = new Set(fresh.map((r) => r.name));
  const lost = [...old.values()].filter((r) => r.reactions && r.reactions.length && !names.has(r.name)).map((r) => r.name);
  return { registers, kept, lost };
}

/** One register a line, as the platform file has a stub's registers. */
function renderRegisters(registers, ind, step) {
  return '[\n' + registers.map((x) => `${ind}${step}${JSON.stringify(x).replace(/([,:])"/g, '$1 "').replace(/^\{/, '{ ').replace(/\}$/, ' }')}`).join(',\n') + `\n${ind}]`;
}

/** An example table to start from. */
function template() {
  return [
    'name,offset,reset,access,fields,description',
    'ID,0x00,0x12345678,ro,,Identification',
    'CTRL,0x04,0x0,rw,EN[0]; MODE[3:1]; IRQ_EN[8],Control',
    'STATUS,0x08,0x1,ro,READY[0]; BUSY[1]; ERR[7:4],Status',
    'DATA,0x0c,0x0,rw,,Data',
    'IRQ_STATUS,0x10,0x0,w1c,DONE[0]; ERR[1],Interrupt status; write 1 to clear',
    '',
  ].join('\n');
}

module.exports = { number, parse, parseAny, toStub, stubModule, mergeStub, renderRegisters, template, hex };

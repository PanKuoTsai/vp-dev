'use strict';
// A performance platform from a table, and back. The table is what a
// spreadsheet holds: a row for each master, bus, memory, cache and address
// translation, a column for each thing to say about them. Saved as CSV (or
// pasted, tab-separated), it becomes the platform file; an existing platform
// can be written out as such a table to start from. So the figures of a chip
// can be kept, reviewed and changed where they are usually kept.
// No VS Code dependency.

const qos = require('../analysis/qos');

const KINDS = {
  master: 'traffic_gen', initiator: 'traffic_gen', traffic: 'traffic_gen',
  bus: 'at_bus',
  memory: 'memory', ddr: 'memory', dram: 'memory',
  cache: 'at_cache',
  translation: 'at_smmu', smmu: 'at_smmu', iommu: 'at_smmu',
};
const KIND_OF_TYPE = { traffic_gen: 'master', at_bus: 'bus', dram_ctrl: 'memory', dramsys_ctrl: 'memory', at_cache: 'cache', at_smmu: 'translation' };
// Columns that are not parameters of the model, by their normalised name.
const TO = ['to', 'connects_to', 'bus', 'behind', 'on'];
const SPECIAL = new Set(['kind', 'name', ...TO, 'address', 'size', 'description', 'bus_qos', 'needs_mbps', 'duration_us', 'model', 'relative_addresses']);
const norm = (s) => String(s).trim().toLowerCase().replace(/[\s-]+/g, '_');
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Rows of cells from CSV or tab-separated text: quotes may hold the separator, "" is a quote; '#' lines and empty ones are left out. */
function cells(text) {
  const t = String(text).replace(/^\uFEFF/, '');
  const firstLine = t.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith('#')) || '';
  const sep = firstLine.includes('\t') ? '\t' : firstLine.includes(';') && !firstLine.includes(',') ? ';' : ',';
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let start = 1;
  const endCell = () => { row.push(cell.trim()); cell = ''; };
  const endRow = () => {
    endCell();
    if (row.some((c) => c !== '') && !row[0].startsWith('#')) rows.push({ line: start, cells: row });
    row = [];
    start = line + 1;
  };
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (quoted) {
      if (ch === '"' && t[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else { if (ch === '\n') line++; cell += ch; }
    } else if (ch === '"' && cell.trim() === '') quoted = true;
    else if (ch === sep) endCell();
    else if (ch === '\n') { endRow(); line++; } else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) endRow();
  return rows;
}

/** "2G", "512M", "64K", "0x8000_0000", "4096" as a number of bytes (BigInt); null when it is none of these. */
function bytes(text) {
  const t = String(text).trim().replace(/_/g, '');
  let m = /^(0x[0-9a-f]+|\d+)$/i.exec(t);
  if (m) return BigInt(m[1]);
  m = /^(\d+(?:\.\d+)?)\s*([KMGT])i?B?$/i.exec(t);
  if (!m) return null;
  const unit = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m[2].toUpperCase()];
  const v = Number(m[1]) * unit;
  return Number.isInteger(v) ? BigInt(v) : null;
}
const hex = (n) => `0x${BigInt(n).toString(16)}`;

/** A cell as a parameter's value: a number, true or false, a share ("70%"), a size for *_bytes ("64K"), else the text. */
function value(key, text) {
  const t = String(text).trim();
  if (/^(true|yes)$/i.test(t)) return true;
  if (/^(false|no)$/i.test(t)) return false;
  if (/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(t)) return Number(t);
  if (/^\d+(\.\d+)?%$/.test(t)) return Number((Number(t.slice(0, -1)) / 100).toPrecision(12));
  // A number written in hex stays as it is written; a size with a unit becomes bytes.
  if (/^0x[0-9a-f]+$/i.test(t)) return t;
  if (/_bytes$/.test(key)) { const b = bytes(t); if (b !== null) return Number(b); }
  if (/^(address|.*_address)$/.test(key)) { const b = bytes(t); if (b !== null) return hex(b); }
  return t;
}

/**
 * The platform a table describes.
 * opts: name (of the platform; default 'platform'), durationUs (what a master runs for when its row gives no
 *   duration_us, count, replay or job: default 500).
 * The columns: kind (master, bus, memory, cache, translation; empty: master), name, to (what it is connected to: a
 * master to a bus, a cache or a translation; a cache or a translation to the bus behind it; a memory to its bus; a bus
 * to the bus, or the buses separated by spaces, in front of it), address and size (of a master's traffic; of a memory
 * or of a bus behind a bus: its range), description, bus_qos (a master's settings on its bus: "priority=3 min_mbps=6000",
 * or for a bus further on "mau0: min_mbps=6000; sysbus: priority=3"), needs_mbps (min_required_mbps), duration_us,
 * model (of a memory: dram_ctrl or dramsys_ctrl); every other column is a parameter of the model by its name.
 * Returns { doc, notes: [text] }. Throws an Error whose message lists every problem with its line.
 */
function fromTable(text, opts = {}) {
  const rows = cells(text);
  if (rows.length < 2) throw new Error('the table needs a header row and at least one row');
  const asWritten = rows[0].cells.map((c) => c.trim());
  const head = asWritten.map(norm);
  const col = (names) => head.findIndex((h) => names.includes(h));
  const iKind = col(['kind']);
  const iName = col(['name']);
  const iTo = col(TO);
  if (iName < 0) throw new Error('the table has no "name" column');
  if (iTo < 0) throw new Error('the table has no "to" column (what each row is connected to)');
  const problems = [];
  const notes = [];
  const items = [];
  for (const r of rows.slice(1)) {
    const get = (i) => (i >= 0 && r.cells[i] !== undefined ? r.cells[i] : '');
    const at = `line ${r.line}`;
    const kindText = norm(get(iKind)) || 'master';
    const type = KINDS[kindText];
    const name = get(iName);
    if (!type) { problems.push(`${at}: kind "${get(iKind)}" is not master, bus, memory, cache or translation`); continue; }
    if (!NAME.test(name)) { problems.push(`${at}: the name "${name}" must be letters, digits and _ and not begin with a digit`); continue; }
    if (items.some((x) => x.name === name)) { problems.push(`${at}: the name ${name} is used twice`); continue; }
    const item = { line: r.line, at, kind: KIND_OF_TYPE[type] || 'memory', type, name, to: get(iTo).split(/[\s;]+/).filter(Boolean), params: {}, extra: {} };
    head.forEach((h, i) => {
      const c = get(i);
      if (c === '' || h === '') return;
      // A parameter keeps the name as it is written (tCL is not tcl).
      if (SPECIAL.has(h)) item.extra[TO.includes(h) ? 'to' : h] = c; else item.params[asWritten[i]] = value(asWritten[i], c);
    });
    items.push(item);
  }
  const by = new Map(items.map((x) => [x.name, x]));
  const modules = {};
  const masters = new Map(); // bus name -> [{ name, settings }] gathered from the masters' qos cells
  const range = (it, need) => {
    const a = it.extra.address !== undefined ? bytes(it.extra.address) : null;
    const s = it.extra.size !== undefined ? bytes(it.extra.size) : null;
    if (it.extra.address !== undefined && a === null) problems.push(`${it.at}: address "${it.extra.address}" is not a number (0x8000_0000, 2G)`);
    if (it.extra.size !== undefined && s === null) problems.push(`${it.at}: size "${it.extra.size}" is not a number (0x4000_0000, 1G)`);
    if (need && (a === null || s === null)) problems.push(`${it.at}: ${it.name} needs an address and a size (${need})`);
    const keep = (text, n) => (/^0x[0-9a-f]+$/i.test(String(text).trim()) ? String(text).trim() : hex(n));
    const out = {};
    if (a !== null) out.address = keep(it.extra.address, a);
    if (s !== null) out.size = keep(it.extra.size, s);
    return out;
  };
  // The first bus a master's accesses reach, through caches and translations.
  const busOf = (name, seen = new Set()) => {
    const it = by.get(name);
    if (!it || seen.has(name)) return null;
    if (it.kind === 'bus') return name;
    return it.kind === 'cache' || it.kind === 'translation' ? busOf(it.to[0], seen.add(name)) : null;
  };
  for (const it of items) {
    const m = { type: it.type };
    if (it.kind === 'memory') {
      m.type = it.extra.model ? String(it.extra.model) : 'dram_ctrl';
      if (!['dram_ctrl', 'dramsys_ctrl'].includes(m.type)) problems.push(`${it.at}: model "${m.type}" is not dram_ctrl or dramsys_ctrl`);
    }
    if (m.type !== 'dramsys_ctrl') m.dylib = 'perf';
    if (it.extra.description) m.description = it.extra.description;
    const p = Object.assign({}, it.params);
    const target = (kinds, what) => {
      if (it.to.length !== 1) { problems.push(`${it.at}: ${it.name} needs one name in "to": ${what}`); return null; }
      const t = by.get(it.to[0]);
      if (!t) { problems.push(`${it.at}: "to" names ${it.to[0]}, which is not a row of the table`); return null; }
      if (!kinds.includes(t.kind)) { problems.push(`${it.at}: ${it.name} cannot be connected to ${t.name} (a ${t.kind}): ${what}`); return null; }
      return t;
    };
    if (it.kind === 'master') {
      const t = target(['bus', 'cache', 'translation'], 'the bus, cache or translation the master sends its accesses to');
      Object.assign(p, range(it));
      if (it.extra.needs_mbps !== undefined) p.min_required_mbps = value('needs_mbps', it.extra.needs_mbps);
      if (it.extra.duration_us !== undefined) p.duration_ns = Math.round(Number(it.extra.duration_us) * 1000);
      else if (p.duration_ns === undefined && p.count === undefined && p.replay === undefined && p.job_bytes === undefined) p.duration_ns = Math.round((opts.durationUs || 500) * 1000);
      if (p.duration_ns !== undefined && !(p.duration_ns > 0)) problems.push(`${it.at}: the duration must be a number above 0`);
      // count defaults to 1000 accesses: a master that runs for a time must have it at 0.
      if (p.duration_ns !== undefined && p.count === undefined && p.job_bytes === undefined) p.count = 0;
      if (t) m.ports = { initiator_socket: { bind: `${t.name}.target_socket` } };
      if (it.extra.bus_qos) {
        const first = t ? busOf(t.name) : null;
        const text = /:/.test(it.extra.bus_qos) ? it.extra.bus_qos : `${first || '?'}: ${it.extra.bus_qos}`;
        const parsed = qos.parseMasters(text);
        for (const e of parsed.errors) problems.push(`${it.at}: bus_qos of ${it.name}: ${e}`);
        for (const e of parsed.entries) {
          if (!by.has(e.name) || by.get(e.name).kind !== 'bus') { problems.push(`${it.at}: bus_qos of ${it.name} names ${e.name}, which is not a bus of the table`); continue; }
          if (!masters.has(e.name)) masters.set(e.name, []);
          masters.get(e.name).push({ name: it.name, settings: e.settings });
        }
      }
    } else if (it.kind === 'cache' || it.kind === 'translation') {
      const t = target(['bus', 'cache', 'translation'], 'the bus behind it');
      if (t) m.ports = { initiator_socket: { bind: `${t.name}.target_socket` } };
    } else if (it.kind === 'memory') {
      const t = target(['bus', 'cache', 'translation'], 'the bus the memory is on');
      const r = range(it, 'where it is in the address map');
      if (t) m.ports = { target_socket: Object.assign(r, { bind: `${t.name}.initiator_socket` }) };
    } else if (it.to.length) {
      // A bus behind one bus, or behind several (a controller with a port for each).
      const parents = it.to.map((n) => {
        const t = by.get(n);
        if (!t) problems.push(`${it.at}: "to" names ${n}, which is not a row of the table`);
        else if (t.kind !== 'bus') problems.push(`${it.at}: the bus ${it.name} can only be behind a bus, and ${n} is a ${t.kind}`);
        return t && t.kind === 'bus' ? `${n}.initiator_socket` : null;
      }).filter(Boolean);
      const r = range(it, 'the range of addresses the buses in front send to it');
      const rel = it.extra.relative_addresses === undefined ? false : value('relative_addresses', it.extra.relative_addresses);
      if (parents.length) m.ports = { target_socket: Object.assign(r, { relative_addresses: rel, bind: parents.length === 1 ? parents[0] : parents }) };
    }
    if (Object.keys(p).length) m.params = p;
    modules[it.name] = m;
  }
  for (const [bus, list] of masters) {
    const m = modules[bus];
    m.params = m.params || {};
    const had = m.params.masters ? qos.parseMasters(String(m.params.masters)).entries : [];
    for (const e of list) {
      const old = had.find((x) => x.name === e.name);
      if (old) Object.assign(old.settings, e.settings); else had.push(e);
    }
    m.params.masters = qos.formatMasters(had);
  }
  if (!items.some((x) => x.kind === 'master')) problems.push('the table has no master');
  if (!items.some((x) => x.kind === 'memory')) problems.push('the table has no memory');
  // A master that says nothing about when it ends was given a duration.
  const given = items.filter((x) => x.kind === 'master' && x.extra.duration_us === undefined && modules[x.name] && modules[x.name].params && modules[x.name].params.duration_ns === Math.round((opts.durationUs || 500) * 1000) && x.params.duration_ns === undefined);
  if (given.length) notes.push(`${given.length === items.filter((x) => x.kind === 'master').length ? 'Every master' : given.map((x) => x.name).join(', ')} runs for ${opts.durationUs || 500} µs: the table gives no duration_us.`);
  if (problems.length) throw new Error(problems.join('\n'));
  const name = opts.name || 'platform';
  modules.stats = { type: 'perf_stats', dylib: 'perf', params: { output: `${name}.perf.json` } };
  const doc = { schemaVersion: '0.2', name, description: opts.description || `Made from ${opts.source || 'a table'}: change the table and make the platform again, or edit this file and keep it.`,
    platform: { moduletype: 'Container', params: { quantum_ns: 1000 } }, modules };
  return { doc, notes };
}

const quote = (v) => { const s = v === undefined || v === null ? '' : String(v); return /[",\n;]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

/**
 * A platform's performance models as a table (CSV text). modulesOf: core.modulesOf.
 * QoS settings are written with the master they are for when that master is in the table (and its own bus is not
 * named again); what is left stays with the bus, in its "masters" column. Returns { text, rows, left: [modules of
 * other types, not in the table] }.
 */
function toTable(doc, modulesOf) {
  const mods = modulesOf(doc);
  const rows = [];
  const left = [];
  const busOfMaster = new Map();
  const names = Object.keys(mods);
  const bindOf = (m, port) => { const b = ((m.ports || {})[port] || {}).bind; return b === undefined ? [] : (Array.isArray(b) ? b : [b]).map((x) => String(x).replace(/\.[^.]+$/, '')); };
  const firstBus = (name, seen = new Set()) => {
    const m = mods[name];
    if (!m || seen.has(name)) return null;
    if (m.type === 'at_bus') return name;
    return m.type === 'at_cache' || m.type === 'at_smmu' ? firstBus(bindOf(m, 'initiator_socket')[0], seen.add(name)) : null;
  };
  const qosOf = new Map(); // master -> ["bus: k=v", ...]
  const keep = new Map(); // bus -> entries that stay with it
  for (const n of names) {
    const m = mods[n];
    if (m.type !== 'at_bus' || !(m.params || {}).masters) continue;
    const stay = [];
    for (const e of qos.parseMasters(String(m.params.masters)).entries) {
      if (mods[e.name] && mods[e.name].type === 'traffic_gen') { if (!qosOf.has(e.name)) qosOf.set(e.name, []); qosOf.get(e.name).push({ bus: n, settings: e.settings }); } else stay.push(e);
    }
    keep.set(n, stay);
  }
  for (const n of names) {
    const m = mods[n];
    const kind = KIND_OF_TYPE[m.type];
    if (!kind) { if (m.type !== 'perf_stats') left.push(n); continue; }
    const row = { kind, name: n };
    const p = Object.assign({}, m.params || {});
    if (kind === 'master') {
      row.to = bindOf(m, 'initiator_socket')[0] || '';
      busOfMaster.set(n, firstBus(row.to));
      for (const k of ['address', 'size']) if (p[k] !== undefined) { row[k] = p[k]; delete p[k]; }
      if (p.min_required_mbps !== undefined) { row.needs_mbps = p.min_required_mbps; delete p.min_required_mbps; }
      if (typeof p.duration_ns === 'number' && p.duration_ns > 0 && (p.count === 0 || p.job_bytes !== undefined)) { row.duration_us = p.duration_ns / 1000; delete p.duration_ns; if (p.count === 0) delete p.count; }
      const q = qosOf.get(n);
      if (q) {
        const text = (e) => Object.entries(e.settings).map(([k, v]) => `${k}=${v}`).join(' ');
        row.bus_qos = q.length === 1 && q[0].bus === busOfMaster.get(n) ? text(q[0]) : q.map((e) => `${e.bus}: ${text(e)}`).join('; ');
      }
    } else if (kind === 'cache' || kind === 'translation') row.to = bindOf(m, 'initiator_socket')[0] || '';
    else {
      const port = (m.ports || {}).target_socket || {};
      row.to = bindOf(m, 'target_socket').join(' ');
      if (port.address !== undefined) row.address = port.address;
      if (port.size !== undefined) row.size = port.size;
      if (kind === 'bus' && row.to && port.relative_addresses !== false) row.relative_addresses = port.relative_addresses === undefined ? true : port.relative_addresses;
      if (kind === 'memory' && m.type !== 'dram_ctrl') row.model = m.type;
      if (kind === 'bus') { delete p.masters; if ((keep.get(n) || []).length) p.masters = qos.formatMasters(keep.get(n)); }
    }
    if (m.description) row.description = m.description;
    rows.push({ row, params: p });
  }
  // The columns: what every kind has first, then each kind's own in the order they appear, the description last.
  const first = ['kind', 'name', 'to', 'address', 'size', 'needs_mbps', 'bus_qos', 'duration_us', 'model', 'relative_addresses'];
  const used = first.filter((c) => rows.some((r) => r.row[c] !== undefined));
  const params = [];
  for (const r of rows) for (const k of Object.keys(r.params)) if (!params.includes(k)) params.push(k);
  const cols = [...used, ...params, ...(rows.some((r) => r.row.description) ? ['description'] : [])];
  const lines = [cols.join(',')];
  for (const r of rows) lines.push(cols.map((c) => quote(r.row[c] !== undefined ? r.row[c] : r.params[c])).join(','));
  return { text: lines.join('\n') + '\n', rows: rows.length, left };
}

/** A table to begin with: a few masters on one bus and one memory, with the columns most used. */
function template() {
  return [
    '# One row for each master, bus, memory, cache and translation. Every column that is not kind, name, to, address, size,',
    '# needs_mbps, bus_qos, duration_us, model or description is a parameter of the model by its name; leave a cell empty for the default.',
    'kind,name,to,address,size,rate_mbps,needs_mbps,burst_bytes,read_ratio,pattern,max_outstanding,bus_qos,clock_mhz,data_bytes,latency_cycles,arbitration,banks,tCL,tRCD,tRP,description',
    'master,display,bus,0x0,32M,6000,6000,64,100%,sequential,16,min_mbps=6000,,,,,,,,,Display: reads its frame buffer',
    'master,cpu,bus,0x1000_0000,256M,,,64,70%,random,8,priority=3,,,,,,,,,CPU: as fast as it can',
    'master,dma,bus,0x800_0000,64M,3000,3000,256,0%,sequential,4,,,,,,,,,,DMA: 256-byte writes',
    'bus,bus,,,,,,,,,,,1000,16,2,priority,,,,,The bus between the masters and the memory',
    'memory,ddr,bus,0x0,1G,,,,,,,,1600,8,,,16,22,22,22,One DDR4-3200 channel',
    '',
  ].join('\n');
}

module.exports = { cells, bytes, value, fromTable, toTable, template };

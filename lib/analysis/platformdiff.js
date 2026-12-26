'use strict';
// Two platforms side by side: what the one has that the other has not, which
// parameters and connections differ, and (for performance platforms) what
// that does to the figures. For choosing between two architectures: two
// boards, two bus topologies, two memory configurations.
// No VS Code dependency.

const qos = require('./qos');

const text = (v) => (v === undefined ? '–' : typeof v === 'string' ? v : JSON.stringify(v));
/** Two parameter values that mean the same: numbers written differently (0x80, 128), the same text. */
function same(a, b) {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const n = (v) => (typeof v === 'number' ? v : typeof v === 'string' && /^(0x[0-9a-f]+|-?\d+(\.\d+)?)$/i.test(v.trim()) ? Number(v.trim()) : NaN);
  const x = n(a);
  const y = n(b);
  if (!Number.isNaN(x) && !Number.isNaN(y)) return x === y;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A bus's QoS text as "master key=value" lines, sorted: the order of the masters does not matter. */
function qosLines(textValue) {
  const out = [];
  for (const e of qos.parseMasters(String(textValue || '')).entries) for (const [k, v] of Object.entries(e.settings)) out.push(`${e.name} ${k}=${v}`);
  return out.sort();
}

/** What a port says: where it is bound (a list, sorted), and its range. */
function portOf(p) {
  if (!p || typeof p !== 'object') return { bind: [], address: undefined, size: undefined, relative: undefined };
  const b = p.bind === undefined ? [] : (Array.isArray(p.bind) ? p.bind : [p.bind]).map((x) => (typeof x === 'string' ? x : JSON.stringify(x)));
  return { bind: b.slice().sort(), address: p.address, size: p.size, relative: p.relative_addresses };
}

/**
 * The differences between two platforms. modulesOf: core.modulesOf (modules of subsystems by their full path).
 * Returns { onlyA: [{ name, type }], onlyB: [...], changed: [{ name, type (or "typeA → typeB"),
 *   params: [{ name, a, b }], ports: [{ name, what ('bound to' | 'address' | 'size' | 'addresses'), a, b }] }],
 *   same (modules that are the same in both), total }.
 * A bus's QoS ("masters") is compared setting by setting: [{ name: 'masters: display min_mbps', a, b }].
 * Descriptions, and where a perf_stats writes, are not differences.
 */
function diff(docA, docB, modulesOf) {
  const A = modulesOf(docA);
  const B = modulesOf(docB);
  const onlyA = [];
  const onlyB = [];
  const changed = [];
  let sameCount = 0;
  for (const [name, a] of Object.entries(A)) {
    const b = B[name];
    if (!b) { onlyA.push({ name, type: a.type }); continue; }
    const params = [];
    const pa = a.params || {};
    const pb = b.params || {};
    for (const k of [...new Set([...Object.keys(pa), ...Object.keys(pb)])]) {
      if (a.type === 'perf_stats' && k === 'output') continue;
      if (k === 'masters') {
        const la = qosLines(pa[k]);
        const lb = qosLines(pb[k]);
        const keys = [...new Set([...la, ...lb].map((l) => l.slice(0, l.indexOf('='))))];
        for (const key of keys) {
          const va = (la.find((l) => l.startsWith(`${key}=`)) || '').split('=')[1];
          const vb = (lb.find((l) => l.startsWith(`${key}=`)) || '').split('=')[1];
          if (va !== vb) params.push({ name: `masters: ${key}`, a: va, b: vb });
        }
        continue;
      }
      if (!same(pa[k], pb[k])) params.push({ name: k, a: pa[k], b: pb[k] });
    }
    const ports = [];
    const qa = a.ports || {};
    const qb = b.ports || {};
    for (const k of [...new Set([...Object.keys(qa), ...Object.keys(qb)])]) {
      const x = portOf(qa[k]);
      const y = portOf(qb[k]);
      if (JSON.stringify(x.bind) !== JSON.stringify(y.bind)) ports.push({ name: k, what: 'bound to', a: x.bind.join(', ') || undefined, b: y.bind.join(', ') || undefined });
      if (!same(x.address, y.address) && (x.address !== undefined || y.address !== undefined)) ports.push({ name: k, what: 'address', a: x.address, b: y.address });
      if (!same(x.size, y.size) && (x.size !== undefined || y.size !== undefined)) ports.push({ name: k, what: 'size', a: x.size, b: y.size });
      if ((x.relative === false) !== (y.relative === false)) ports.push({ name: k, what: 'addresses', a: x.relative === false ? 'passed on unchanged' : 'relative to its range', b: y.relative === false ? 'passed on unchanged' : 'relative to its range' });
    }
    if (a.type !== b.type || params.length || ports.length) changed.push({ name, type: a.type === b.type ? a.type : `${a.type} → ${b.type}`, params, ports });
    else sameCount++;
  }
  for (const [name, b] of Object.entries(B)) if (!A[name]) onlyB.push({ name, type: b.type });
  return { onlyA, onlyB, changed, same: sameCount, total: new Set([...Object.keys(A), ...Object.keys(B)]).size };
}

/** The differences in a line. */
function describe(d, names = ['A', 'B']) {
  if (!d.onlyA.length && !d.onlyB.length && !d.changed.length) return `${names[0]} and ${names[1]} are the same platform (${d.same} modules).`;
  const parts = [];
  if (d.changed.length) parts.push(`${d.changed.length} module${d.changed.length === 1 ? '' : 's'} set differently`);
  if (d.onlyA.length) parts.push(`${d.onlyA.length} only in ${names[0]}`);
  if (d.onlyB.length) parts.push(`${d.onlyB.length} only in ${names[1]}`);
  return `${parts.join(', ')}; ${d.same} the same.`;
}

/** The differences as Markdown (sections under "## The platforms"). */
function markdown(d, names = ['A', 'B']) {
  const [A, B] = names;
  const out = ['## The platforms', '', describe(d, names), ''];
  if (d.onlyA.length || d.onlyB.length) {
    out.push(`| Only in ${A} | Only in ${B} |`, '|---|---|');
    for (let i = 0; i < Math.max(d.onlyA.length, d.onlyB.length); i++) {
      const cell = (x) => (x ? `\`${x.name}\` (${x.type})` : '');
      out.push(`| ${cell(d.onlyA[i])} | ${cell(d.onlyB[i])} |`);
    }
    out.push('');
  }
  if (d.changed.length) {
    out.push(`| Module | What | ${A} | ${B} |`, '|---|---|---|---|');
    const cell = (v) => text(v).replace(/\|/g, '/');
    // Modules changed in the same way (the four channels of a memory) are listed once, together.
    const groups = new Map();
    for (const c of d.changed) {
      const rows = [];
      if (c.type.includes(' → ')) rows.push(['type', c.type.split(' → ')[0], c.type.split(' → ')[1]]);
      for (const p of c.params) rows.push([p.name, cell(p.a), cell(p.b)]);
      for (const p of c.ports) rows.push([`${p.name} ${p.what}`, cell(p.a), cell(p.b)]);
      const key = JSON.stringify(rows);
      if (!groups.has(key)) groups.set(key, { names: [], rows });
      groups.get(key).names.push(c.name);
    }
    for (const g of groups.values()) g.rows.forEach((r, i) => out.push(`| ${i ? '' : g.names.map((n) => `\`${n}\``).join(', ')} | ${r[0]} | ${r[1]} | ${r[2]} |`));
    out.push('');
  }
  return out.join('\n');
}

module.exports = { same, diff, describe, markdown };

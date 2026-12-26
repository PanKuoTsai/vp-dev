'use strict';
/**
 * Fault injection: faults put into a running simulation at its probes (sim
 * agent 0.17.0, fault.set). A bus fault makes accesses to a device fail,
 * changes their data or loses writes; a signal fault holds a signal at a
 * level. A fault needs the probe where it is injected, so the simulation is
 * started with its probes in place (Start Simulation does, vp-run --probes).
 *
 * A fault, in a faults file ("*.faults.json": {faults: [...]}) and for the agent:
 *   point    the probe: "uart_0.target_socket", "uart_0.irq" (left out: any bus probe)
 *   action   "error" | "flip" | "drop" | "stuck"
 *   access   "r" | "w" | "rw" (default; "drop" is always "w")
 *   from, to | size   the addresses (left out: the whole device)
 *   mask     for "flip": the bits to change (the first 8 bytes of the data, little-endian)
 *   level    for "stuck": true or false
 *   fromNs, untilNs   only between these simulated times
 *   skip     leave the first N matching accesses alone
 *   count    apply at most N times (left out or 0: every time)
 */

const MIN_AGENT = '0.17.0';
const ACTIONS = ['error', 'flip', 'drop', 'stuck'];
const KEYS = ['id', 'point', 'action', 'access', 'from', 'to', 'size', 'mask', 'level', 'fromNs', 'untilNs', 'skip', 'count', 'description'];
const BUS_ONLY = ['access', 'from', 'to', 'size', 'mask', 'fromNs', 'untilNs', 'skip', 'count'];

/** A number of a faults file: a non-negative integer or "0x…" / decimal text. BigInt, or null. */
function num(v) {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^(0x[0-9a-f]+|\d+)$/i.test(v.trim())) return BigInt(v.trim());
  return null;
}
const hex = (n) => '0x' + n.toString(16);

/**
 * What is wrong with a list of faults: [text]. probes: [{name, kind}] of the
 * running simulation (trace.getStatus), or null when it is not known yet.
 */
function check(list, probes = null) {
  const out = [];
  if (!Array.isArray(list)) return ['"faults" must be a list'];
  const kindOf = new Map((probes || []).map((p) => [p.name, p.kind]));
  const held = new Set();
  const ids = new Set();
  list.forEach((f, k) => {
    const at = `fault ${k + 1}`;
    const add = (t) => out.push(`${at}: ${t}`);
    if (!f || typeof f !== 'object' || Array.isArray(f)) { add('must be an object'); return; }
    for (const key of Object.keys(f)) if (!KEYS.includes(key)) add(`"${key}" is not a setting of a fault`);
    if (!ACTIONS.includes(f.action)) { add(`"action" must be one of ${ACTIONS.join(', ')}`); return; }
    if (f.id !== undefined) {
      if (!(Number.isInteger(f.id) && f.id > 0)) add('"id" must be a whole number above 0');
      else if (ids.has(f.id)) add(`the id ${f.id} is used twice`);
      ids.add(f.id);
    }
    if (f.point !== undefined && f.point !== null && typeof f.point !== 'string') add('"point" must be the name of a probe');
    const kind = typeof f.point === 'string' ? kindOf.get(f.point) : undefined;
    if (probes && typeof f.point === 'string' && kind === undefined) {
      add(`no probe named ${f.point} (the simulation has: ${probes.map((p) => p.name).join(', ') || 'none'})`);
    }
    if (f.action === 'stuck') {
      if (typeof f.point !== 'string') add('"stuck" needs "point": the signal to hold');
      else if (kind !== undefined && kind !== 'signal') add(`${f.point} is not a signal probe; "stuck" holds a signal`);
      if (typeof f.level !== 'boolean') add('"stuck" needs "level": true or false');
      for (const key of BUS_ONLY) if (f[key] !== undefined) add(`"${key}" does not apply to a stuck signal`);
      if (typeof f.point === 'string') {
        if (held.has(f.point)) add(`${f.point} is held by another fault already`);
        held.add(f.point);
      }
      return;
    }
    if (kind === 'signal') add(`${f.point} is a signal probe: it takes "stuck" only`);
    if (f.level !== undefined) add('"level" is for "stuck"');
    if (f.access !== undefined && !['r', 'w', 'rw'].includes(f.access)) add('"access" must be "r", "w" or "rw"');
    if (f.action === 'drop' && f.access !== undefined && f.access !== 'w') add('"drop" loses writes: "access" must be "w"');
    const n = {};
    for (const key of ['from', 'to', 'size', 'mask', 'fromNs', 'untilNs', 'skip', 'count']) {
      if (f[key] === undefined) continue;
      n[key] = num(f[key]);
      if (n[key] === null) add(`"${key}" must be a number such as 4096 or "0x1000"`);
    }
    if (f.to !== undefined && f.size !== undefined) add('give "to" or "size", not both');
    if ((f.to !== undefined || f.size !== undefined) && f.from === undefined) add('"to" and "size" need "from"');
    if (n.size === 0n) add('"size" must be above 0');
    if (n.from !== undefined && n.from !== null && n.to !== undefined && n.to !== null && n.to < n.from) add('"to" is below "from"');
    if (f.action === 'flip') {
      if (f.mask === undefined) add('"flip" needs "mask": the bits to change');
      else if (n.mask === 0n) add('"mask" must not be 0');
      else if (n.mask !== null && n.mask > 0xffffffffffffffffn) add('"mask" has more than 64 bits');
    } else if (f.mask !== undefined) add('"mask" is for "flip"');
    if (n.fromNs !== undefined && n.fromNs !== null && n.untilNs !== undefined && n.untilNs !== null && n.untilNs < n.fromNs) add('"untilNs" is before "fromNs"');
  });
  return out;
}

/** The faults as fault.set takes them: without descriptions, numbers as text (64 bits survive). */
function toAgent(list) {
  return list.map((f) => {
    const o = {};
    for (const key of KEYS) {
      if (key === 'description' || f[key] === undefined || f[key] === null) continue;
      const n = ['from', 'to', 'size', 'mask'].includes(key) ? num(f[key]) : null;
      o[key] = n !== null ? hex(n) : ['fromNs', 'untilNs', 'skip', 'count'].includes(key) ? Number(num(f[key])) : f[key];
    }
    return o;
  });
}

const ns = (v) => {
  const n = Number(v);
  for (const [unit, k] of Object.entries({ s: 1e9, ms: 1e6, 'µs': 1e3 })) if (n >= k) return `${+(n / k).toFixed(3)} ${unit}`;
  return `${n} ns`;
};

/** A fault in words: "uart_0.target_socket: reads of 0x0–0x3 fail, once". */
function describe(f) {
  const where = f.point || 'any device';
  if (f.action === 'stuck') return `${where}: held ${f.level ? 'high' : 'low'}`;
  const acc = f.action === 'drop' ? 'writes' : f.access === 'r' ? 'reads' : f.access === 'w' ? 'writes' : 'accesses';
  const from = f.from === undefined ? null : num(f.from);
  let to = f.to !== undefined ? num(f.to) : f.size !== undefined && from !== null ? from + num(f.size) - 1n : from;
  // The agent reports the whole address space when no range was given.
  const all = from === null || (from === 0n && to === 0xffffffffffffffffn);
  if (to === null) to = from;
  const range = all ? '' : from === to ? ` of ${hex(from)}` : ` of ${hex(from)}–${hex(to)}`;
  const what = f.action === 'error' ? 'fail' : f.action === 'drop' ? 'are lost' : `have the bits ${hex(num(f.mask))} flipped`;
  const extra = [];
  const skip = f.skip === undefined ? 0 : Number(num(f.skip));
  const count = f.count === undefined ? 0 : Number(num(f.count));
  if (skip) extra.push(`after the first ${skip}`);
  if (count) extra.push(count === 1 ? 'once' : `${count} times`);
  const fromNs = f.fromNs === undefined ? 0 : Number(num(f.fromNs));
  if (fromNs && f.untilNs !== undefined) extra.push(`between ${ns(fromNs)} and ${ns(num(f.untilNs))}`);
  else if (fromNs) extra.push(`from ${ns(fromNs)} on`);
  else if (f.untilNs !== undefined) extra.push(`until ${ns(num(f.untilNs))}`);
  return `${where}: ${acc}${range} ${what}${extra.length ? ', ' + extra.join(', ') : ''}`;
}

/** How often a fault of fault.list has been applied: "applied 3 of 5 seen", "not hit yet". */
function hits(f) {
  if (f.action === 'stuck') return f.applied ? `kept ${f.applied} change${f.applied === 1 ? '' : 's'} back` : 'no change kept back yet';
  return f.seen ? `applied ${f.applied} of ${f.seen} seen` : 'not hit yet';
}

/** The faults of a file's text. Throws Error with what is wrong. */
function parseFile(text, probes = null) {
  let doc;
  try { doc = JSON.parse(text); } catch (e) { throw new Error(`not valid JSON: ${e.message}`); }
  const list = Array.isArray(doc) ? doc : doc && doc.faults;
  const problems = check(list, probes);
  if (problems.length) throw new Error(problems.join('; '));
  return list;
}

/** Whether the sim agent can inject faults (its method list, agent.getInfo). */
const supported = (methods) => Array.isArray(methods) && methods.includes('fault.set');

/**
 * Bytes read from memory (hex, in memory order) with the bits of mask flipped,
 * the bytes taken as a little-endian number: what to write back.
 */
function flipHex(dataHex, mask) {
  const m = num(mask);
  if (m === null) throw new Error('the mask must be a number such as "0x80"');
  const bytes = dataHex.match(/../g) || [];
  return bytes.map((b, i) => (parseInt(b, 16) ^ Number((m >> BigInt(8 * i)) & 0xffn)).toString(16).padStart(2, '0')).join('');
}

/** A faults file to start from. */
function template(point = 'uart_0.target_socket') {
  return JSON.stringify({
    faults: [
      { description: 'The first read of the device fails once.', point, action: 'error', access: 'r', count: 1 },
    ],
  }, null, 2) + '\n';
}

module.exports = { MIN_AGENT, ACTIONS, num, check, toAgent, describe, hits, parseFile, supported, flipHex, template };

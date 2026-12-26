'use strict';
/**
 * Stub devices: a device described in the platform file, with no C++ and no
 * build. QBox's generic_lua_model does the work: registers behind a target
 * socket, and reactions to reads, writes and signals (change the register,
 * write a word somewhere, drive a signal).
 *
 * In the platform a module of type generic_lua_model has "stub":
 *   registers: [{name, address, reset?, writeMask?, description?,
 *                reactions?: [{on, if?, set?, mask?, then?: [action]}]}]
 *   signals:   [{name, onTrue?: [action], onFalse?: [action]}]
 *   atStart:   [action]
 *   movers:    [{name, from, to, bytes?, fromList?, toList?, fromHigh?, toHigh?,
 *                mbps?, setupNs?, chunkBytes?, onDone?: [action], onError?: [action]}]
 *   action:    {write: address, data, afterNs?}, {signal: name, level, afterNs?}
 *              or {copy: mover, afterNs?}
 *
 * A mover copies a block of memory, as a DMA engine does: from, to and bytes
 * are numbers, or the names of registers of the stub read when the copy
 * starts. With fromList or toList that side is a table of blocks at the
 * address given (scatter-gather): entries of 16 bytes, {u64 address, u32
 * length, u32 flags (bit 0: the last one)}. The generator adds a stub_copy
 * module (QBox's VP Studio branch) for each and wires it to the stub with
 * signals.
 *
 * What QBox needs besides (a container with a reg_router, and a memory that
 * holds the register values) is added by the generator when the module has no
 * "args" of its own.
 */

const TYPE = 'generic_lua_model';
const HOOKS = { pre_read: 'on_pre_read', pre_write: 'on_pre_write', post_read: 'on_post_read', post_write: 'on_post_write' };
const REGS = 'vp_stub_regs';
const MEMORY = 'vp_stub_memory';
/** Ports the model always has; every other port is a signal named in the stub. */
const OWN_PORTS = new Set(['target_socket', 'initiator_socket', 'reset']);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MOVER_TYPE = 'stub_copy';
/** The signals between a stub and its mover, and the mover's module name. */
const startSignal = (m) => `vp_copy_${m}`;
const doneSignal = (m) => `vp_copied_${m}`;
const errorSignal = (m) => `vp_copy_failed_${m}`;
const moverModule = (stubName, m) => `vp_stub_copy_${stubName.replace(/\./g, '_')}_${m}`;

const isStub = (mod) => !!mod && mod.type === TYPE;
const stubOf = (mod) => (mod && mod.stub && typeof mod.stub === 'object' ? mod.stub : {});
const list = (v) => (Array.isArray(v) ? v : []);

/** Every action of a stub, with where it is: {action, where}. */
function actions(stub) {
  const out = [];
  list(stub.atStart).forEach((a, k) => out.push({ action: a, where: `atStart[${k}]`, start: true }));
  for (const r of list(stub.registers)) {
    list(r.reactions).forEach((re, k) => list(re.then).forEach((a, j) => out.push({ action: a, where: `register ${r.name}, reaction ${k + 1}, then[${j}]` })));
  }
  for (const s of list(stub.signals)) {
    for (const key of ['onTrue', 'onFalse']) list(s[key]).forEach((a, j) => out.push({ action: a, where: `signal ${s.name}, ${key}[${j}]` }));
  }
  for (const m of list(stub.movers)) {
    for (const key of ['onDone', 'onError']) list(m[key]).forEach((a, j) => out.push({ action: a, where: `mover ${m.name}, ${key}[${j}]` }));
  }
  return out;
}

/** Names of the signals the stub drives (ports that appear because an action names them). */
function outputs(stub) {
  const names = [];
  for (const { action } of actions(stub)) if (action && typeof action.signal === 'string' && !names.includes(action.signal)) names.push(action.signal);
  return names;
}
/** Names of the signals the stub listens to. */
const inputs = (stub) => list(stub.signals).map((s) => s.name).filter((n) => typeof n === 'string');

/**
 * Problems of the stubs of a platform: [{severity, message, module}].
 * modules: {name: module} (core.modulesOf); evalInt(v) gives a BigInt or null.
 */
function check(modules, evalInt) {
  const out = [];
  for (const [name, mod] of Object.entries(modules)) {
    const add = (severity, message) => out.push({ severity, message: `${name}: ${message}`, module: name });
    if (mod.stub !== undefined && !isStub(mod)) {
      add('warning', `"stub" is only read for modules of type ${TYPE}; this one is ${mod.type}`);
      continue;
    }
    if (!isStub(mod)) continue;
    const stub = stubOf(mod);
    const regs = list(stub.registers);
    if (!regs.length && !list(stub.signals).length && !list(stub.atStart).length && !list(stub.movers).length) {
      add('warning', 'the stub has no registers, signals or start actions, so it does nothing');
    }
    if (mod.count !== undefined) add('error', 'a stub cannot be replicated with count; write one module for each');
    const port = (mod.ports || {}).target_socket;
    const size = port ? evalInt(port.size) : null;
    if (regs.length && !port) add('error', 'the stub has registers but no target_socket port, so nothing can reach them');
    const names = new Map();
    const at = new Map();
    for (const r of regs) {
      const label = `register ${r.name}`;
      if (typeof r.name !== 'string' || !NAME.test(r.name)) { add('error', `a register needs a name of letters, digits and _ (${JSON.stringify(r.name)})`); continue; }
      if (names.has(r.name)) add('error', `two registers are named ${r.name}`);
      names.set(r.name, r);
      const a = evalInt(r.address);
      if (a === null) { add('error', `${label}: the address must be a number (the offset inside the stub)`); continue; }
      if (a % 4n) add('error', `${label}: address ${'0x' + a.toString(16)} is not a multiple of 4 (registers are 32 bits wide)`);
      if (at.has(a)) add('error', `${label} and register ${at.get(a)} are both at ${'0x' + a.toString(16)}`);
      at.set(a, r.name);
      if (size !== null && a + 4n > size) add('error', `${label}: address ${'0x' + a.toString(16)} is outside the stub's ${'0x' + size.toString(16)} bytes`);
      for (const key of ['reset', 'writeMask']) {
        if (r[key] === undefined) continue;
        const v = evalInt(r[key]);
        if (v === null || v < 0n || v > 0xffffffffn) add('error', `${label}: ${key} must be a 32-bit number`);
      }
      const seen = new Set();
      list(r.reactions).forEach((re, k) => {
        const where = `${label}, reaction ${k + 1}`;
        if (!HOOKS[re.on]) { add('error', `${where}: "on" must be one of ${Object.keys(HOOKS).join(', ')}`); return; }
        for (const key of ['if', 'set', 'mask']) {
          if (re[key] === undefined) continue;
          const v = evalInt(re[key]);
          if (v === null || v < 0n || v > 0xffffffffn) add('error', `${where}: ${key} must be a 32-bit number`);
        }
        if (re.mask !== undefined && re.set === undefined) add('warning', `${where}: "mask" has no effect without "set"`);
        if (re.set === undefined && !list(re.then).length) add('warning', `${where} does nothing: give it "set" or "then"`);
        // QBox keeps one condition for each register and hook of one table entry; VP Studio writes
        // an entry for each reaction, so the same hook and condition twice would run twice.
        const key = `${re.on}|${re.if === undefined ? '' : String(evalInt(re.if))}`;
        if (seen.has(key)) add('warning', `${where}: another reaction of this register has the same "on" and "if"; put their "then" together`);
        seen.add(key);
      });
    }
    const sigs = new Set();
    for (const s of list(stub.signals)) {
      if (typeof s.name !== 'string' || !NAME.test(s.name)) { add('error', `a signal needs a name of letters, digits and _ (${JSON.stringify(s.name)})`); continue; }
      if (sigs.has(s.name) || OWN_PORTS.has(s.name)) add('error', `the signal name ${s.name} is used twice or is a port of the model`);
      sigs.add(s.name);
      if (!list(s.onTrue).length && !list(s.onFalse).length) add('error', `signal ${s.name} needs onTrue or onFalse with at least one action (QBox stops without)`);
    }
    const movers = new Set();
    const started = new Set();
    for (const m of list(stub.movers)) {
      if (typeof m.name !== 'string' || !NAME.test(m.name)) { add('error', `a mover needs a name of letters, digits and _ (${JSON.stringify(m.name)})`); continue; }
      if (movers.has(m.name)) add('error', `two movers are named ${m.name}`);
      movers.add(m.name);
      const listed = m.fromList === true || m.toList === true;
      for (const key of ['fromList', 'toList']) if (m[key] !== undefined && typeof m[key] !== 'boolean') add('error', `mover ${m.name}: ${key} must be true or false`);
      for (const key of ['from', 'to', 'bytes']) {
        // With a list the list says how many bytes; "bytes" is then only a limit.
        if (m[key] === undefined && key === 'bytes' && listed) continue;
        if (m[key] === undefined) add('error', `mover ${m.name}: "${key}" is missing (a number, or the name of a register of the stub)`);
        else if (!names.has(m[key]) && evalInt(m[key]) === null) add('error', `mover ${m.name}: "${key}" is neither a number nor a register of the stub (${JSON.stringify(m[key])})`);
      }
      for (const key of ['fromHigh', 'toHigh']) {
        if (m[key] === undefined) continue;
        const low = key === 'fromHigh' ? 'from' : 'to';
        if (!names.has(m[key])) add('error', `mover ${m.name}: "${key}" must be the name of a register of the stub`);
        else if (!names.has(m[low])) add('error', `mover ${m.name}: "${key}" only makes sense when "${low}" is a register too`);
      }
      for (const key of ['mbps', 'setupNs']) if (m[key] !== undefined && !(typeof m[key] === 'number' && m[key] >= 0)) add('error', `mover ${m.name}: ${key} must be a number, 0 or more`);
      if (m.chunkBytes !== undefined && !(Number.isInteger(m.chunkBytes) && m.chunkBytes > 0)) add('error', `mover ${m.name}: chunkBytes must be a whole number above 0`);
      if (!(mod.ports || {}).initiator_socket) add('error', `mover ${m.name} moves memory, but the stub's initiator_socket is not bound to a router`);
      if (port && evalInt(port.address) === null) add('error', `mover ${m.name}: the address of the stub's target_socket must be a number VP Studio can work out`);
      if (!list(m.onDone).length) add('warning', `mover ${m.name} has no onDone: the software cannot tell when the copy has finished`);
    }
    for (const { action, where } of actions(stub)) {
      const isWrite = action && action.write !== undefined;
      const isSignal = action && action.signal !== undefined;
      const isCopy = action && action.copy !== undefined;
      if ((isWrite ? 1 : 0) + (isSignal ? 1 : 0) + (isCopy ? 1 : 0) !== 1) { add('error', `${where}: an action is one of {write, data}, {signal, level} and {copy}`); continue; }
      if (isCopy) {
        if (!movers.has(action.copy)) add('error', `${where}: "copy" names the mover to start; the stub has no mover ${JSON.stringify(action.copy)}`);
        started.add(action.copy);
      } else if (isWrite) {
        if (evalInt(action.write) === null) add('error', `${where}: "write" is the address to write to, a number`);
        const d = evalInt(action.data);
        if (d === null || d < 0n || d > 0xffffffffn) add('error', `${where}: "data" must be a 32-bit number`);
        if (!(mod.ports || {}).initiator_socket) add('error', `${where} writes to memory, but the stub's initiator_socket is not bound to a router`);
      } else {
        if (typeof action.signal !== 'string' || !NAME.test(action.signal)) add('error', `${where}: "signal" is the name of the signal to drive`);
        else if (sigs.has(action.signal) || OWN_PORTS.has(action.signal)) add('error', `${where}: ${action.signal} is already a signal the stub listens to, or a port of the model`);
        if (typeof action.level !== 'boolean') add('error', `${where}: "level" must be true or false`);
      }
      if (action.afterNs !== undefined && !(typeof action.afterNs === 'number' && action.afterNs >= 0)) add('error', `${where}: afterNs must be a number of nanoseconds, 0 or more`);
    }
    for (const m of movers) if (!started.has(m)) add('warning', `mover ${m} is never started: no action has {"copy": "${m}"}`);
    for (const s of [...sigs, ...outputs(stub)]) if (/^vp_cop(y|ied)_/.test(s)) add('error', `the signal name ${s} is taken: names that begin with vp_copy_ and vp_copied_ are the mover's`);
    const outs = outputs(stub);
    for (const p of Object.keys(mod.ports || {})) {
      if (OWN_PORTS.has(p) || outs.includes(p)) continue;
      if (sigs.has(p)) add('error', `port ${p} is a signal the stub listens to: bind the signal that drives it to ${name}.${p} instead`);
      else add('error', `port ${p} is not a port of the stub: no action drives a signal of that name`);
    }
    for (const o of outs) {
      if (!(mod.ports || {})[o]) add('warning', `the stub drives the signal ${o}, but no port ${o} binds it to anything`);
    }
  }
  return out;
}

/** One action as Lua tables (a copy takes two: its start signal up, then down). value(v) writes a platform value as Lua. */
function actionLua(a, value) {
  if (a.copy !== undefined) {
    const n = JSON.stringify(startSignal(a.copy));
    const t = a.afterNs || 0;
    return `{ name = ${n}, output = true${t ? `, after_ns = ${t}` : ''} }, { name = ${n}, output = false, after_ns = ${t + 1} }`;
  }
  const f = a.write !== undefined
    ? [`address = ${value(a.write)}`, `data = ${value(a.data)}`]
    : [`name = ${JSON.stringify(a.signal)}`, `output = ${a.level ? 'true' : 'false'}`];
  if (a.afterNs) f.push(`after_ns = ${a.afterNs}`);
  return `{ ${f.join(', ')} }`;
}

/**
 * The Lua lines of a stub inside its module table (without indentation).
 * A register is written once for each reaction: QBox takes one condition and
 * one new value for each hook of an entry, and joins entries of the same name.
 * A register without reactions gets one that changes nothing, because QBox
 * drops a register that has none.
 */
function luaLines(stub, value, fullName = '') {
  const out = [];
  for (const a of list(stub.atStart)) out.push(actionLua(a, value) + ';');
  const regs = list(stub.registers);
  if (regs.length) {
    out.push('registers = {');
    for (const r of regs) {
      const head = [`name = ${JSON.stringify(r.name)}`, `address = ${value(r.address)}`];
      if (r.writeMask !== undefined) head.push(`reg_mask = ${value(r.writeMask)}`);
      if (r.reset !== undefined) head.push(`default = ${value(r.reset)}`);
      const reactions = list(r.reactions).length ? r.reactions : [null];
      for (const re of reactions) {
        // { mask = 0 } alone changes nothing; it is there so that the table is not empty.
        if (!re) { out.push(`    { ${head.join(', ')}, on_post_read = { { mask = 0 } } };`); continue; }
        const first = [];
        if (re.set !== undefined) first.push(`value = ${value(re.set)}`, `mask = ${re.mask !== undefined ? value(re.mask) : '0xffffffff'}`);
        if (re.if !== undefined) first.push(`if_val = ${value(re.if)}`);
        const items = [...(first.length ? [`{ ${first.join(', ')} }`] : []), ...list(re.then).map((a) => actionLua(a, value))];
        if (!items.length) items.push('{ mask = 0 }');
        out.push(`    { ${head.join(', ')}, ${HOOKS[re.on]} = { ${items.join(', ')} } };`);
      }
    }
    out.push('};');
  }
  // A mover tells the stub it is done, or failed, with a signal: the actions of onDone and onError hang on those.
  const sigs = list(stub.signals).slice();
  for (const m of list(stub.movers)) {
    if (list(m.onDone).length) sigs.push({ name: doneSignal(m.name), onTrue: m.onDone });
    if (list(m.onError).length) sigs.push({ name: errorSignal(m.name), onTrue: m.onError });
    // The start signal exists in the model only when an action drives it.
    if (actions(stub).some(({ action }) => action && action.copy === m.name)) out.push(`${startSignal(m.name)} = {bind = "&platform.${moverModule(fullName, m.name)}.start"};`);
  }
  if (sigs.length) {
    out.push('signals = {');
    for (const s of sigs) {
      const f = [`name = ${JSON.stringify(s.name)}`];
      if (list(s.onTrue).length) f.push(`on_true = { ${s.onTrue.map((a) => actionLua(a, value)).join(', ')} }`);
      if (list(s.onFalse).length) f.push(`on_false = { ${s.onFalse.map((a) => actionLua(a, value)).join(', ')} }`);
      out.push(`    { ${f.join(', ')} };`);
    }
    out.push('};');
  }
  return out;
}

/**
 * What the generator adds for the stubs that have no "args": the names of the
 * container and of the memory, and the Lua that creates them after the platform
 * table. ends: for each such stub, the address after its last byte (BigInt), or
 * null when it cannot be worked out. Null when no stub needs it.
 */
function infrastructure(modules, ends) {
  const need = Object.entries(modules).filter(([, m]) => isStub(m) && m.args === undefined).map(([n]) => n);
  if (!need.length) return null;
  for (const n of [REGS, MEMORY]) {
    if (Object.keys(modules).some((m) => m === n || m.startsWith(n + '.'))) {
      throw new Error(`cannot add ${n} for the stub ${need[0]}: the platform already has a module with that name`);
    }
  }
  let size = 1n << 32n;
  for (const n of need) {
    const end = ends[n];
    if (end === null || end === undefined) throw new Error(`${n}: the address and size of the stub's target_socket must be numbers VP Studio can work out`);
    while (size < end) size <<= 1n;
  }
  const s = '0x' + size.toString(16);
  return {
    stubs: need,
    args: [REGS, MEMORY],
    lua: [
      `platform[${JSON.stringify(REGS)}] = { moduletype = "Container"; reg_router = { moduletype = "reg_router"; target_socket = {address = 0, size = ${s}} } }`,
      `platform[${JSON.stringify(MEMORY)}] = { moduletype = "gs_memory"; target_socket = {address = 0, size = ${s}, bind = "&${REGS}.reg_router.initiator_socket"} }`,
    ],
  };
}

/**
 * The Lua of the movers of the stubs, to follow the platform table: a
 * stub_copy module for each. stubs: [{ name (full path), stub, base (BigInt:
 * the address of the stub's target_socket, or null), bus (what its
 * initiator_socket is bound to, a full path such as "router.target_socket"),
 * evalInt }]. Throws when a mover cannot be placed.
 */
function moversLua(stubs) {
  const out = [];
  const hex = (v) => '0x' + v.toString(16);
  for (const s of stubs) {
    const regs = new Map(list(s.stub.registers).map((r) => [r.name, r]));
    for (const m of list(s.stub.movers)) {
      if (!s.bus) throw new Error(`${s.name}: the mover ${m.name} needs the stub's initiator_socket bound to a router`);
      const f = [`moduletype = "${MOVER_TYPE}"`];
      const operand = (key, fixed, reg, high, highKey) => {
        const v = m[key];
        if (regs.has(v)) {
          const off = s.evalInt(regs.get(v).address);
          if (s.base === null || off === null) throw new Error(`${s.name}: the address of register ${v} cannot be worked out for the mover ${m.name}`);
          f.push(`${reg} = ${hex(s.base + off)}`);
          if (high && regs.has(m[highKey])) f.push(`${high} = ${hex(s.base + s.evalInt(regs.get(m[highKey]).address))}`);
        } else {
          const n = s.evalInt(v);
          if (n === null) throw new Error(`${s.name}: mover ${m.name}: "${key}" is neither a number nor a register`);
          f.push(`${fixed} = ${hex(n)}`);
        }
      };
      operand('from', 'src', 'src_reg', 'src_hi_reg', 'fromHigh');
      operand('to', 'dst', 'dst_reg', 'dst_hi_reg', 'toHigh');
      if (m.bytes !== undefined) operand('bytes', 'bytes', 'bytes_reg');
      if (m.fromList === true) f.push('src_list = true');
      if (m.toList === true) f.push('dst_list = true');
      if (m.mbps !== undefined) f.push(`mbps = ${m.mbps}`);
      if (m.setupNs !== undefined) f.push(`setup_ns = ${m.setupNs}`);
      if (m.chunkBytes !== undefined) f.push(`chunk_bytes = ${m.chunkBytes}`);
      f.push(`initiator_socket = {bind = "&${s.bus}"}`);
      if (list(m.onDone).length) f.push(`done = {bind = "&${s.name}.${doneSignal(m.name)}"}`);
      if (list(m.onError).length) f.push(`error = {bind = "&${s.name}.${errorSignal(m.name)}"}`);
      out.push(`platform[${JSON.stringify(moverModule(s.name, m.name))}] = { ${f.join('; ')} }`);
    }
  }
  return out;
}

/** Whether a platform's stubs have movers (they need stub_copy.so of QBox's VP Studio branch). */
const hasMovers = (modules) => Object.values(modules).some((m) => isStub(m) && list(stubOf(m).movers).length > 0);

/** The registers of a stub as a register description (the Peripheral Registers view). */
function registerSpec(name, mod, evalInt) {
  const regs = [];
  for (const r of list(stubOf(mod).registers)) {
    const a = evalInt(r.address);
    if (a === null || typeof r.name !== 'string') continue;
    const mask = r.writeMask === undefined ? 0xffffffffn : evalInt(r.writeMask);
    const reset = r.reset === undefined ? null : evalInt(r.reset);
    regs.push({
      name: r.name,
      offset: Number(a),
      size: 4,
      access: mask === 0n ? 'ro' : 'rw',
      ...(reset !== null ? { reset: Number(reset) } : {}),
      description: r.description || describe(r),
    });
  }
  return { type: TYPE, name, description: mod.description || 'Stub device', registers: regs };
}

const HOOK_TEXT = { pre_read: 'before a read', pre_write: 'before a write', post_read: 'after a read', post_write: 'after a write' };
const show = (v) => (typeof v === 'number' ? '0x' + v.toString(16) : String(v));
/** Nanoseconds in the largest unit that gives a whole or short number: 20000000 -> "20 ms". */
function duration(ns) {
  for (const [unit, n] of Object.entries({ s: 1e9, ms: 1e6, 'µs': 1e3 })) if (ns >= n) return `${+(ns / n).toFixed(3)} ${unit}`;
  return `${ns} ns`;
}
function actionText(a) {
  const when = a.afterNs ? ` after ${duration(a.afterNs)}` : '';
  if (a.copy !== undefined) return `start the copy ${a.copy}${when}`;
  return a.write !== undefined ? `write ${show(a.data)} to ${show(a.write)}${when}` : `drive ${a.signal} ${a.level ? 'high' : 'low'}${when}`;
}
/** One reaction in words: "after a write of 0x1: set bits 0x1 to 0x1; drive irq high". */
function reactionText(re) {
  const what = [];
  if (re.set !== undefined) what.push(re.mask !== undefined ? `set bits ${show(re.mask)} to ${show(re.set)}` : `set it to ${show(re.set)}`);
  for (const a of list(re.then)) what.push(actionText(a));
  const cond = re.if === undefined ? '' : re.on === 'pre_read' ? ` while it holds ${show(re.if)}` : ` of ${show(re.if)}`;
  return `${HOOK_TEXT[re.on] || re.on}${cond}: ${what.join('; ') || 'nothing'}`;
}
const describe = (r) => list(r.reactions).map(reactionText).join('. ');

/** What a stub does, as rows for a table: [{kind, name, at, text}]. */
function summary(mod) {
  const stub = stubOf(mod);
  const rows = [];
  for (const r of list(stub.registers)) {
    const bits = [];
    if (r.reset !== undefined) bits.push(`reset ${show(r.reset)}`);
    if (r.writeMask !== undefined) bits.push(Number(r.writeMask) === 0 || r.writeMask === '0x0' ? 'read only' : `writable bits ${show(r.writeMask)}`);
    const text = [...bits, ...list(r.reactions).map(reactionText)].join('. ');
    rows.push({ kind: 'register', name: r.name, at: show(r.address), text: text || 'keeps what is written' });
  }
  for (const s of list(stub.signals)) {
    const parts = [];
    if (list(s.onTrue).length) parts.push('when high: ' + s.onTrue.map(actionText).join('; '));
    if (list(s.onFalse).length) parts.push('when low: ' + s.onFalse.map(actionText).join('; '));
    rows.push({ kind: 'signal in', name: s.name, at: '', text: parts.join('. ') });
  }
  for (const m of list(stub.movers)) {
    const speed = m.mbps ? ` at ${m.mbps} MB/s` : ', taking no time';
    const side = (v, list) => (list ? `the blocks listed at ${show(v)}` : show(v));
    const amount = m.bytes !== undefined ? `${m.fromList || m.toList ? 'at most ' : ''}${show(m.bytes)} bytes` : 'the bytes';
    const parts = [`copies ${amount} from ${side(m.from, m.fromList)} to ${side(m.to, m.toList)}${speed}${m.setupNs ? `, ${duration(m.setupNs)} after it is started` : ''}`];
    if (list(m.onDone).length) parts.push('when done: ' + m.onDone.map(actionText).join('; '));
    if (list(m.onError).length) parts.push('when it fails: ' + m.onError.map(actionText).join('; '));
    rows.push({ kind: 'mover', name: m.name, at: '', text: parts.join('. ') });
  }
  for (const a of list(stub.atStart)) rows.push({ kind: 'at start', name: '', at: '', text: actionText(a) });
  return rows;
}

/** The stub a new module starts with: an identification register and a control register. */
function starter() {
  return {
    registers: [
      { name: 'id', address: '0x0', reset: '0x53545542', writeMask: '0x0', description: 'Reads as STUB in ASCII.' },
      { name: 'ctrl', address: '0x4', description: 'Keeps what is written.' },
      { name: 'status', address: '0x8', description: 'Bit 0 reads as 1 (ready).', reactions: [{ on: 'pre_read', set: '0x1', mask: '0x1' }] },
    ],
  };
}

module.exports = { MOVER_TYPE, moversLua, hasMovers, moverModule, TYPE, HOOKS, REGS, MEMORY, OWN_PORTS, isStub, stubOf, actions, outputs, inputs, check, luaLines, infrastructure, registerSpec, reactionText, actionText, summary, starter };

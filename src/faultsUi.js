'use strict';
// Fault injection: the "Faults…" command. Faults are set at the probes of the
// running simulation through the sim agent (fault.set); see lib/sim/faults.js.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const faults = require('../lib/sim/faults');
const shared = require('./shared');
const common = require('./common');
const agentUi = require('./agentUi');

const KIND = { bus: 'Devices', memory: 'Memories', signal: 'Signals' };

async function ready() {
  if (!shared.agent) {
    vscode.window.showWarningMessage('Not connected to a simulation. Start one with "VP Studio: Start Simulation".');
    return null;
  }
  if (!faults.supported(shared.agentMethods)) {
    agentUi.rebuildAgent(`This sim agent cannot inject faults (that needs agent ${faults.MIN_AGENT}).`, { error: false });
    return null;
  }
  const st = await shared.agent.request('trace.getStatus');
  return st.probes || [];
}

/** The faults as the agent has them, to be sent back changed. */
async function current() {
  return (await shared.agent.request('fault.list')).faults;
}
const asSet = (f) => {
  const o = { id: f.id, action: f.action };
  if (f.point) o.point = f.point;
  if (f.action === 'stuck') { o.level = f.level; return o; }
  o.access = f.access; o.from = f.from; o.to = f.to;
  if (f.mask !== undefined) o.mask = f.mask;
  if (f.fromNs) o.fromNs = f.fromNs;
  if (f.untilNs !== undefined) o.untilNs = f.untilNs;
  if (f.skip) o.skip = f.skip;
  if (f.count) o.count = f.count;
  return o;
};
async function send(list) {
  const r = await shared.agent.request('fault.set', { faults: list });
  common.outputChannel().appendLine(r.faults.length ? `faults: ${r.faults.map((f) => faults.describe(f)).join('; ')}` : 'faults: none');
  return r.faults;
}

async function ask(title, prompt, opts = {}) {
  return vscode.window.showInputBox({ title, prompt, value: opts.value || '', placeHolder: opts.placeHolder, ignoreFocusOut: true, validateInput: opts.validate });
}
const numberOrEmpty = (what) => (t) => (t.trim() === '' || faults.num(t.trim()) !== null ? null : `${what}: a number such as 4096 or 0x1000`);

/** Asks for one fault. Undefined when the user backs out. */
async function askFault(probes) {
  if (!probes.length) {
    vscode.window.showInformationMessage(common.cfg().get('probes.insertAll') === false
      ? 'This simulation has no probes, and a fault is injected at a probe: "vpStudio.probes.insertAll" is off. Turn it on and start again.'
      : 'This simulation has no probes, and a fault is injected at a probe: the platform has no bus-mapped port or signal a probe fits in.');
    return undefined;
  }
  const title = 'Add a Fault';
  const items = [];
  for (const kind of ['bus', 'memory', 'signal']) {
    const list = probes.filter((p) => p.kind === kind);
    if (!list.length) continue;
    items.push({ label: KIND[kind], kind: vscode.QuickPickItemKind.Separator });
    for (const p of list) {
      items.push({
        label: p.name, probe: p,
        description: kind === 'signal' ? 'hold the signal high or low' : 'accesses fail, data bits flip, or writes are lost',
        detail: kind === 'memory' ? 'While a fault is set on a memory, CPUs lose direct access (DMI) to it and the simulation runs much slower. For a single upset use "Flip bits in memory…" instead.' : undefined,
      });
    }
  }
  const where = await vscode.window.showQuickPick(items, { title, placeHolder: 'Where the fault is injected (a probe of the running simulation)' });
  if (!where) return undefined;
  const f = { point: where.probe.name };
  if (where.probe.kind === 'signal') {
    const level = await vscode.window.showQuickPick([
      { label: 'Held low', description: 'the destination never sees the signal rise', level: false },
      { label: 'Held high', description: 'the destination sees it stay active', level: true },
    ], { title, placeHolder: `${f.point}: the level to hold it at, until the fault is removed` });
    if (!level) return undefined;
    return Object.assign(f, { action: 'stuck', level: level.level });
  }
  const action = await vscode.window.showQuickPick([
    { label: 'Accesses fail', description: 'the device does not see them; a CPU takes an external abort', action: 'error' },
    { label: 'Data bits flip', description: 'what a read returns, or what a write hands to the device', action: 'flip' },
    { label: 'Writes are lost', description: 'answered as done, the device does not see them', action: 'drop' },
  ], { title, placeHolder: `${f.point}: what happens to the accesses` });
  if (!action) return undefined;
  f.action = action.action;
  if (f.action !== 'drop') {
    const access = await vscode.window.showQuickPick([
      { label: 'Reads', access: 'r' }, { label: 'Writes', access: 'w' }, { label: 'Reads and writes', access: 'rw' },
    ], { title, placeHolder: 'Which accesses' });
    if (!access) return undefined;
    f.access = access.access;
  }
  const from = await ask(title, 'First address, as the CPU sees it (empty: the whole device)', { placeHolder: '0x10000000', validate: numberOrEmpty('The address') });
  if (from === undefined) return undefined;
  if (from.trim()) {
    f.from = from.trim();
    const size = await ask(title, 'How many bytes from that address', { value: '4', validate: (t) => (faults.num(t.trim()) > 0n ? null : 'A number of bytes above 0') });
    if (size === undefined) return undefined;
    f.size = size.trim();
  }
  if (f.action === 'flip') {
    const mask = await ask(title, 'The bits to flip (a mask over the first 8 bytes of the data, little-endian)', { value: '0x1', validate: (t) => (faults.num(t.trim()) > 0n ? null : 'A mask above 0, such as 0x80') });
    if (mask === undefined) return undefined;
    f.mask = mask.trim();
  }
  const count = await ask(title, 'How many times (empty: every time until the fault is removed)', { value: '1', validate: numberOrEmpty('The number of times') });
  if (count === undefined) return undefined;
  if (count.trim() && faults.num(count.trim()) > 0n) f.count = Number(faults.num(count.trim()));
  return f;
}

/** One upset in memory: read the word through the agent, flip the bits, write it back. */
async function flipInMemory() {
  const title = 'Flip Bits in Memory';
  if (!shared.agentMethods.includes('mem.write')) { vscode.window.showWarningMessage('This sim agent cannot write memory.'); return; }
  const address = await ask(title, 'Physical address of the word', { placeHolder: '0x80001000', validate: (t) => (faults.num(t.trim()) !== null ? null : 'An address such as 0x80001000') });
  if (address === undefined) return;
  const mask = await ask(title, 'The bits to flip in the 4-byte word there (little-endian)', { value: '0x1', validate: (t) => (faults.num(t.trim()) > 0n && faults.num(t.trim()) <= 0xffffffffn ? null : 'A mask of up to 32 bits, such as 0x80') });
  if (mask === undefined) return;
  const a = '0x' + faults.num(address.trim()).toString(16);
  try {
    const before = (await shared.agent.request('mem.read', { address: a, size: 4, bus: 0 })).data;
    const after = faults.flipHex(before, mask.trim());
    await shared.agent.request('mem.write', { address: a, data: after, bus: 0 });
    const word = (h) => '0x' + h.match(/../g).reverse().join('');
    const text = `Memory at ${a}: ${word(before)} is now ${word(after)}.`;
    common.outputChannel().appendLine(`faults: ${text}`);
    vscode.window.showInformationMessage(text);
  } catch (e) {
    vscode.window.showErrorMessage(`Could not change the memory at ${a}: ${e.message}`);
  }
}

async function loadFile(probes) {
  const folder = shared.runningPlatform ? vscode.Uri.file(path.dirname(shared.runningPlatform.fsPath)) : undefined;
  const picked = await vscode.window.showOpenDialog({ title: 'Load Faults', canSelectMany: false, defaultUri: folder, filters: { 'Faults (*.faults.json)': ['json'] } });
  if (!picked || !picked.length) return;
  let list;
  try {
    list = faults.parseFile(fs.readFileSync(picked[0].fsPath, 'utf8'), probes);
  } catch (e) {
    vscode.window.showErrorMessage(`${path.basename(picked[0].fsPath)}: ${e.message}`);
    return;
  }
  const set = await send(faults.toAgent(list));
  vscode.window.showInformationMessage(`${set.length} fault${set.length === 1 ? '' : 's'} set from ${path.basename(picked[0].fsPath)} (the faults that were set before are replaced).`);
}

/** Faults…: the faults of the running simulation, and what can be done with them. */
async function cmdFaults() {
  try {
    const probes = await ready();
    if (!probes) return;
    const list = await current();
    /** @type {any[]} */
    const items = [
      { label: '$(add) Add a fault…', run: 'add' },
      { label: '$(symbol-numeric) Flip bits in memory…', description: 'one upset, now', run: 'flip' },
      { label: '$(folder-opened) Load faults from a file…', description: '*.faults.json', run: 'load' },
    ];
    if (list.length) {
      items.push({ label: '$(clear-all) Remove all faults', run: 'clear' });
      items.push({ label: 'Set now (pick one to remove it)', kind: vscode.QuickPickItemKind.Separator });
      // How often it has been applied goes on a line of its own: next to a long description it is cut off.
      for (const f of list) items.push({ label: `$(bug) ${faults.describe(f)}`, detail: faults.hits(f), run: 'remove', id: f.id });
    }
    const pick = await vscode.window.showQuickPick(items, { title: 'Faults', placeHolder: list.length ? `${list.length} fault${list.length === 1 ? '' : 's'} set in the running simulation` : 'No fault is set in the running simulation' });
    if (!pick) return;
    if (pick.run === 'flip') return flipInMemory();
    if (pick.run === 'load') return loadFile(probes);
    if (pick.run === 'clear') {
      await shared.agent.request('fault.clear');
      common.outputChannel().appendLine('faults: none');
      vscode.window.showInformationMessage('All faults are removed.');
      return;
    }
    if (pick.run === 'remove') {
      await send(list.filter((f) => f.id !== pick.id).map(asSet));
      vscode.window.showInformationMessage('The fault is removed.');
      return;
    }
    const f = await askFault(probes);
    if (!f) return;
    const problems = faults.check([f], probes);
    if (problems.length) { vscode.window.showErrorMessage(problems.join('; ').replace(/^fault 1: /, '')); return; }
    const set = await send(list.map(asSet).concat(faults.toAgent([f])));
    vscode.window.showInformationMessage(`Fault set: ${faults.describe(set[set.length - 1])}.`);
  } catch (e) {
    vscode.window.showErrorMessage(`Faults: ${e.message}`);
  }
}

exports.cmdFaults = cmdFaults;

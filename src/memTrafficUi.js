'use strict';
// Memory traffic: record what the guest software asks of the memory behind
// its caches (the sim agent's cache model), save it and turn it into a replay
// file for a traffic_gen of a performance platform.
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const core = require('../lib/platform/core');
const memtraffic = require('../lib/analysis/memtraffic');
const shared = require('./shared');
const common = require('./common');
const agentUi = require('./agentUi');

const KEY = 'vpStudio.memTraffic.convert';

/** The agent's status of the model, or undefined after saying why it cannot be used. */
async function status() {
  if (!shared.agent) { vscode.window.showErrorMessage('No simulation is connected. Start one with "VP Studio: Start Simulation" first.'); return undefined; }
  if (!shared.agentMethods.includes('memtrace.getStatus')) {
    agentUi.rebuildAgent(`This sim agent has no memory traffic model (that needs agent ${memtraffic.MIN_AGENT}).`);
    return undefined;
  }
  const st = await shared.agent.request('memtrace.getStatus');
  if (!st.active) {
    const off = vscode.workspace.getConfiguration('vpStudio').get('memTraffic.model') === false;
    vscode.window.showErrorMessage(`The memory traffic model is off: ${st.problem || (off ? 'the setting vpStudio.memTraffic.model is off' : 'the simulation was not started with it')}. ${off ? 'Turn the setting on and start' : 'Start'} the simulation again.`);
    return undefined;
  }
  return st;
}

/** A first level of that size for data and for code (sim agent 0.19.0; an older agent has no cache for code), and the shared last level. */
function both(st, l1, llc) {
  return st.l1iBytes !== undefined ? { l1Bytes: l1, l1iBytes: l1, llcBytes: llc } : { l1Bytes: l1, llcBytes: llc };
}

/** The caches to model: the ones in use, a preset or sizes typed in. Returns the geometry to set, {} to keep, undefined when cancelled. */
async function pickCaches(st) {
  const now = `${memtraffic.size(st.l1Bytes)} + ${memtraffic.size(st.llcBytes)}`;
  const preset = (l1, llc) => ({ custom: false, label: `${memtraffic.size(l1)} for each CPU, ${llc ? `${memtraffic.size(llc)} shared` : 'no shared cache'}`, geometry: both(st, l1, llc) });
  const pick = await vscode.window.showQuickPick([
    { custom: false, label: `As now: ${memtraffic.describeGeometry(st)}`, geometry: {} },
    preset(32768, 524288), preset(32768, 1048576), preset(65536, 2097152), preset(65536, 4194304), preset(65536, 8388608), preset(32768, 0),
    { label: 'Other sizes…', custom: true, geometry: {} },
  ], { title: 'Memory traffic: the caches between the software and the memory', placeHolder: 'What the caches do not hold reaches the memory, and is recorded' });
  if (!pick) return undefined;
  if (!pick.custom) return pick.geometry;
  const text = await vscode.window.showInputBox({
    title: 'Memory traffic: cache sizes', prompt: 'First-level cache of each CPU (for data, and as much for code), shared last-level cache; 0 for none. For example 64k,2M', value: now.replace(/ \+ /, ',').replace(/ /g, '').replace(/iB/g, ''),
    validateInput: (v) => {
      const p = v.split(',');
      if (p.length !== 2) return 'Two sizes, separated by a comma';
      try { return memtraffic.geometryProblem({ l1Bytes: memtraffic.parseSize(p[0]), llcBytes: memtraffic.parseSize(p[1]) }) || null; } catch (e) { return e.message; }
    },
  });
  if (text === undefined) return undefined;
  const p = text.split(',');
  return both(st, memtraffic.parseSize(p[0]), memtraffic.parseSize(p[1]));
}

async function cmdRecord() {
  const st = await status();
  if (!st) return;
  const g = await pickCaches(st);
  if (!g) return;
  await shared.agent.request('memtrace.setEnabled', { enabled: false });
  if (Object.keys(g).length) await shared.agent.request('memtrace.configure', g);
  await shared.agent.request('memtrace.clear');
  await shared.agent.request('memtrace.setEnabled', { enabled: true });
  if (shared.memTrafficStatusMessage) shared.memTrafficStatusMessage.dispose();
  shared.memTrafficStatusMessage = vscode.window.setStatusBarMessage('$(record) Recording memory traffic');
  const next = await vscode.window.showInformationMessage(
    `Recording the memory traffic${st.idleFree === false ? '' : ' (the simulation is several times slower while it records)'}. Run the part of interest, then save. The newest ${Number(st.capacity).toLocaleString('en-US')} accesses to the memory are kept.`, 'Stop and Save');
  if (next) await cmdSave();
}

async function cmdSave() {
  const st = await status();
  if (!st) return;
  const after = await shared.agent.request('memtrace.setEnabled', { enabled: false });
  simulationStopped();
  if (shared.runningRemote) {
    vscode.window.showErrorMessage('The memory traffic of a simulation on a remote host cannot be saved yet: the agent writes the file on that host.');
    return;
  }
  if (!after.records) { vscode.window.showWarningMessage('Nothing was recorded: start with "Memory Traffic: Start Recording…" and let the software run before saving.'); return; }
  const uri = shared.runningPlatform;
  const dir = uri ? path.join(path.dirname(uri.fsPath), 'traces') : path.join(os.tmpdir(), 'vp-studio-traces');
  fs.mkdirSync(dir, { recursive: true });
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
  const file = path.join(dir, `${uri ? path.basename(uri.fsPath, common.SUFFIX) : 'simulation'}-${stamp}.memtraffic`);
  await shared.agent.request('memtrace.save', { path: file }, { timeoutMs: 120000 });
  await convert(file, uri);
}

async function cmdConvert(arg) {
  let file = arg && arg.fsPath;
  if (!file) {
    const picked = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Memory traffic recording to convert', filters: { 'Memory traffic': ['memtraffic'] } });
    if (!picked || !picked.length) return;
    file = picked[0].fsPath;
  }
  const ed = vscode.window.activeTextEditor;
  await convert(file, shared.runningPlatform || (ed && ed.document.fileName.endsWith(common.SUFFIX) ? ed.document.uri : undefined));
}

/** The RAM of the platform the recording came from, when it can be told; [] otherwise. */
function regionsOf(uri) {
  try {
    if (!uri) return [];
    return memtraffic.ramRegions(core.analyze(JSON.parse(fs.readFileSync(uri.fsPath, 'utf8'))));
  } catch (e) { return []; }
}

/** Ask how to turn the recording into a replay file, write it with a summary and show the summary. */
async function convert(file, platformUri) {
  const last = shared.extContext.globalState.get(KEY) || {};
  const mips = await vscode.window.showInputBox({
    title: 'Memory traffic → replay file (1/2): how fast the processor is',
    prompt: 'Million instructions a second for each CPU. Time in the replay file is counted in executed instructions at this speed.',
    value: String(last.mips || 1000), validateInput: (v) => (Number(v) > 0 ? null : 'A number above 0'),
  });
  if (mips === undefined) return;
  const where = await vscode.window.showInputBox({
    title: 'Memory traffic → replay file (2/2): where the addresses go',
    prompt: 'Address in the performance platform that the start of the guest\'s RAM becomes, then (optional) the size to wrap at. For example 0x0,0x20000000',
    value: last.where || '0x0',
    validateInput: (v) => {
      const p = v.split(',').map((x) => x.trim());
      if (p.length > 2 || !p[0]) return 'An address, or an address and a size separated by a comma';
      try { p.forEach((x) => BigInt(x)); return null; } catch (e) { return 'Numbers such as 0x40000000'; }
    },
  });
  if (where === undefined) return;
  const [base, span] = where.split(',').map((x) => x.trim());
  await shared.extContext.globalState.update(KEY, { mips: Number(mips), where });
  const replayFile = file.replace(/\.memtraffic$/, '') + '.replay.csv';
  const mdFile = file.replace(/\.memtraffic$/, '') + '.md';
  let result;
  try {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Memory traffic' }, async (progress) => {
      progress.report({ message: 'reading' });
      const trace = memtraffic.parse(fs.readFileSync(file));
      await new Promise((r) => setImmediate(r));
      progress.report({ message: 'writing the replay file' });
      const opts = { mips: Number(mips), base, span: span || 0, regions: regionsOf(platformUri), title: path.basename(file) };
      result = trace.count ? memtraffic.toReplay(trace, opts) : null;
      if (result) fs.writeFileSync(replayFile, result.text);
      fs.writeFileSync(mdFile, memtraffic.markdown(memtraffic.summary(trace, opts), result, { replay: path.basename(replayFile) }));
    });
  } catch (e) {
    vscode.window.showErrorMessage(`Memory traffic: ${e.message}`);
    return;
  }
  common.showMarkdown(mdFile);
  if (!result) { vscode.window.showWarningMessage('The recording is empty: nothing reached the memory while it recorded.'); return; }
  const act = await vscode.window.showInformationMessage(
    `Memory traffic: ${result.lines.toLocaleString('en-US')} accesses written to ${path.basename(replayFile)} (${result.mbps.toFixed(0)} MB/s on average). Give the file to a traffic_gen of a performance platform as its "replay".`, 'Copy the Path', 'Reveal the File');
  if (act === 'Copy the Path') vscode.env.clipboard.writeText(replayFile);
  else if (act === 'Reveal the File') vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(replayFile));
}

/** The simulation stopped, or the recording did: take the recording message off the status bar. */
function simulationStopped() {
  if (shared.memTrafficStatusMessage) { shared.memTrafficStatusMessage.dispose(); shared.memTrafficStatusMessage = undefined; }
}

exports.cmdRecord = cmdRecord;
exports.cmdSave = cmdSave;
exports.cmdConvert = cmdConvert;
exports.simulationStopped = simulationStopped;

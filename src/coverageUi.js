'use strict';
// Code coverage: record which guest code runs (the sim agent notes the blocks
// QEMU translates while it records), save it and report it against an ELF
// file: functions, and source lines when readelf prints a line table.
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const elfsym = require('../lib/analysis/elfsym');
const coverage = require('../lib/analysis/coverage');
const shared = require('./shared');
const common = require('./common');
const agentUi = require('./agentUi');
const profileUi = require('./profileUi');

const KEY = 'vpStudio.coverageSymbols';
const PROGRAM_KEY = 'vpStudio.coverageProgram';

/** The agent's coverage status, or undefined after saying why it cannot be used. */
async function status() {
  if (!shared.agent) { vscode.window.showErrorMessage('No simulation is connected. Start one with "VP Studio: Start Simulation" first.'); return undefined; }
  if (!shared.agentMethods.includes('cov.getStatus')) {
    agentUi.rebuildAgent(`This sim agent cannot record code coverage (that needs agent ${coverage.MIN_AGENT}).`);
    return undefined;
  }
  const st = await shared.agent.request('cov.getStatus');
  if (!st.active) {
    const off = vscode.workspace.getConfiguration('vpStudio').get('coverage.ready') === false;
    vscode.window.showErrorMessage(`Code coverage is off: ${st.problem || (off ? 'the setting vpStudio.coverage.ready is off' : 'the simulation was not started with it')}. ${off ? 'Turn the setting on and start' : 'Start'} the simulation again.`);
    return undefined;
  }
  return st;
}

/** What to record: everything, or one program of the guest (its ELF file). Returns { program, signature } or undefined when cancelled. */
async function pickWhat() {
  const last = shared.extContext.workspaceState.get(PROGRAM_KEY);
  const items = [{ label: 'Everything that runs', description: 'the kernel, or bare-metal software', all: true, file: '', choose: false }];
  if (last && fs.existsSync(last)) items.push({ label: `Only ${path.basename(last)}`, description: last, all: false, file: last, choose: false });
  items.push({ label: 'Only one program of the guest…', description: 'its ELF file (a program, or a shared library)', all: false, file: '', choose: true });
  const pick = await vscode.window.showQuickPick(items, { title: 'Code coverage: what to record' });
  if (!pick) return undefined;
  if (pick.all) return { program: null, signature: null };
  let file = pick.file;
  if (pick.choose) {
    const f = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'The program\'s ELF file (as it is in the guest)' });
    if (!f || !f.length) return undefined;
    file = f[0].fsPath;
  }
  try {
    const signature = coverage.programSignature(file);
    await shared.extContext.workspaceState.update(PROGRAM_KEY, file);
    return { program: file, signature };
  } catch (e) {
    vscode.window.showErrorMessage(`Code coverage: ${e.message}.`);
    return undefined;
  }
}

async function cmdRecord() {
  const st = await status();
  if (!st) return;
  const what = await pickWhat();
  if (!what) return;
  if (what.program && st.program === undefined) {
    agentUi.rebuildAgent(`Recording one program needs sim agent ${coverage.PROGRAM_AGENT} or later.`);
    return;
  }
  // A position independent program, and branches, came with sim agent 0.24.0 (its status has "relative").
  const newer = st.relative !== undefined;
  if (what.signature && what.signature.relative && !newer) {
    agentUi.rebuildAgent(`${path.basename(what.program)} is position independent: recording it needs sim agent ${coverage.PIE_AGENT} or later (or link it with -no-pie).`);
    return;
  }
  let branches = false;
  if (newer) {
    const how = await vscode.window.showQuickPick([
      { label: 'Which code ran', description: 'no slowdown', branches: false },
      { label: 'Which code ran, and which way each conditional branch went', description: 'slower while it records', branches: true },
    ], { title: 'Code coverage: how much to record' });
    if (!how) return;
    branches = how.branches;
  }
  shared.coverageProgram = what.program || undefined;
  await shared.agent.request('cov.setEnabled', { enabled: false });
  await shared.agent.request('cov.clear');
  await shared.agent.request('cov.setEnabled', Object.assign({ enabled: true }, what.signature ? { program: what.signature } : {}, branches ? { branches: true } : {}));
  if (shared.coverageStatusMessage) shared.coverageStatusMessage.dispose();
  shared.coverageStatusMessage = vscode.window.setStatusBarMessage('$(record) Recording code coverage');
  const next = await vscode.window.showInformationMessage(
    `Recording which code ${what.program ? `of ${path.basename(what.program)} ` : ''}runs${branches ? ' and which way its branches go' : ''}${st.complete === false ? ' (only code that runs for the first time is seen: this QBox cannot retranslate what ran before)' : ''}. Run the part of interest, then save.`, 'Stop and Save');
  if (next) await cmdSave();
}

async function cmdSave() {
  const st = await status();
  if (!st) return;
  const after = await shared.agent.request('cov.setEnabled', { enabled: false });
  simulationStopped();
  if (!after.blocks) { vscode.window.showWarningMessage('Nothing was recorded: start with "Code Coverage: Start Recording" and let the software run before saving.'); return; }
  const uri = shared.runningPlatform;
  const dir = uri ? path.join(path.dirname(uri.fsPath), 'traces') : path.join(os.tmpdir(), 'vp-studio-traces');
  fs.mkdirSync(dir, { recursive: true });
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
  const file = path.join(dir, `${uri ? path.basename(uri.fsPath, common.SUFFIX) : 'simulation'}-${stamp}.vpcov`);
  try {
    await common.saveFromAgent(file, (p) => shared.agent.request('cov.save', { path: p }, { timeoutMs: 120000 }));
  } catch (e) { vscode.window.showErrorMessage(`The coverage was not saved: ${e.message}`); return; }
  await report(file, true);
}

async function cmdReport(arg) {
  let file = arg && arg.fsPath;
  if (!file) {
    const picked = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Coverage recording to report', filters: { 'Code coverage': ['vpcov'] } });
    if (!picked || !picked.length) return;
    file = picked[0].fsPath;
  }
  await report(file, false);
}

/** The ELF file to report against: the running platform's symbol file, the last one used, or one the user picks. */
async function symbolFile(live) {
  const last = shared.extContext.globalState.get(KEY);
  const items = [];
  if (live) {
    const sym = profileUi.loadProfileSymbols();
    if (sym && sym.symbols) items.push({ label: path.basename(sym.file), description: `${sym.file} (the platform's debug symbols)`, file: sym.file });
  }
  if (last && fs.existsSync(last) && !items.some((i) => i.file === last)) items.push({ label: path.basename(last), description: last, file: last });
  items.push({ label: 'Choose…', description: 'the ELF file of the software that ran (vmlinux, or a bare-metal program)', choose: true });
  const pick = items.length === 1 ? items[0] : await vscode.window.showQuickPick(items, { title: 'Code coverage: the program to report against' });
  if (!pick) return null;
  if (!pick.choose) return pick.file;
  const f = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'ELF file with a symbol table (vmlinux, or the program)' });
  return f && f.length ? f[0].fsPath : null;
}

/** Report a saved recording against an ELF file the user names, and show the report. */
async function report(file, live) {
  // A recording of one program is reported against that program, at the addresses it was linked at.
  const program = live ? shared.coverageProgram : undefined;
  const elf = program || await symbolFile(live);
  if (!elf) return;
  // What the recording was reported against, and how far its addresses were moved, is kept next to it.
  const side = `${file}.json`;
  let known = {};
  try { known = JSON.parse(fs.readFileSync(side, 'utf8')); } catch (e) { /* first report */ }
  let outcome;
  try {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Code coverage', cancellable: true }, async (progress, token) => {
      progress.report({ message: 'reading symbols' });
      const sym = !program && live && shared.profileSymbols && shared.profileSymbols.file === elf && shared.profileSymbols.symbols ? shared.profileSymbols.symbols : elfsym.readSymbols(elf);
      // A kernel with KASLR runs at other addresses than its file's: the running kernel tells where.
      let offset = 0n;
      if (program) offset = 0n;
      else if (live) offset = await profileUi.findKernelOffset(sym);
      else if (known.symbolFile === elf && known.offset) offset = BigInt(known.offset);
      const abort = new AbortController();
      token.onCancellationRequested(() => abort.abort());
      progress.report({ message: 'which functions and lines ran (a kernel\'s line table takes a minute or two; Cancel leaves the lines out)' });
      const readelf = vscode.workspace.getConfiguration('vpStudio').get('coverage.readelf') || 'readelf';
      outcome = await coverage.writeReport(file, elf, { offset, functions: sym.functions, readelf, signal: abort.signal });
      fs.writeFileSync(side, JSON.stringify({ symbolFile: elf, offset: `0x${offset.toString(16)}` }, null, 2) + '\n');
      shared.extContext.globalState.update(KEY, elf);
    });
  } catch (e) {
    vscode.window.showErrorMessage(`Code coverage: ${e.message}`);
    return;
  }
  common.showMarkdown(outcome.files.md);
  const t = outcome.result.total;
  const act = await vscode.window.showInformationMessage(
    `Code coverage: ${t.entered.toLocaleString('en-US')} of ${t.functions.toLocaleString('en-US')} functions of ${path.basename(elf)} ran (${(t.ratio * 100).toFixed(1)}% of their code)`
    + `${outcome.result.branches ? `, ${outcome.result.branches.seen.toLocaleString('en-US')} of ${outcome.result.branches.outcomes.toLocaleString('en-US')} branch outcomes` : ''}`
    + `${outcome.lines ? `, ${outcome.lines.covered.toLocaleString('en-US')} of ${outcome.lines.total.toLocaleString('en-US')} source lines` : '; no source lines (no line table, or readelf is not installed)'}.`,
    ...(outcome.files.lcov ? ['Reveal the LCOV File'] : []), 'Open the CSV');
  if (act === 'Reveal the LCOV File') vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(outcome.files.lcov));
  else if (act === 'Open the CSV') vscode.window.showTextDocument(vscode.Uri.file(outcome.files.csv));
}

/** The simulation stopped, or the recording did: take the recording message off the status bar. */
function simulationStopped() {
  if (shared.coverageStatusMessage) { shared.coverageStatusMessage.dispose(); shared.coverageStatusMessage = undefined; }
}

exports.cmdRecord = cmdRecord;
exports.cmdSave = cmdSave;
exports.cmdReport = cmdReport;
exports.simulationStopped = simulationStopped;

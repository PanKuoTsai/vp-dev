'use strict';
// Modeling wizard: model descriptions, their diagnostics, New Model and Import IP-XACT.
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const jsonedit = require('../lib/platform/jsonedit');
const modelgen = require('../lib/generate/modelgen');
const models = require('../lib/generate/models');
const registers = require('../lib/analysis/registers');
const ipxact = require('../lib/generate/ipxact');
const regtable = require('../lib/generate/regtable');
const shared = require('./shared');
const common = require('./common');
const catalogUi = require('./catalogUi');
const qboxUi = require('./qboxUi');

const MODEL_SUFFIX = '.model.json';
const isModel = (doc) => !!doc && doc.fileName.endsWith(MODEL_SUFFIX);

/** Problems of a model description, placed on the JSON property they are about. */
function refreshModelDiagnostics(textDoc) {
  if (!isModel(textDoc)) return;
  const text = textDoc.getText();
  let spec;
  try { spec = JSON.parse(text); } catch (e) { shared.modelDiagnostics.delete(textDoc.uri); return; }
  const { problems } = modelgen.check(spec);
  let root;
  try { root = jsonedit.scan(text); } catch (e) { root = null; }
  const sev = { error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning };
  shared.modelDiagnostics.set(textDoc.uri, problems.map((p) => {
    // "registers[2].offset" -> ["registers", 2, "offset"]; fall back to the closest found.
    const keys = String(p.path || '').split(/[.[\]]/).filter(Boolean).map((k) => (/^\d+$/.test(k) ? Number(k) : k));
    let node = null;
    for (let n = keys.length; n > 0 && root && !node; n--) node = jsonedit.find(root, keys.slice(0, n));
    const at = node ? node.start : 0;
    const d = new vscode.Diagnostic(textDoc.lineAt(textDoc.positionAt(at).line).range, p.message, sev[p.severity]);
    d.source = 'VP Studio';
    return d;
  }));
}

async function pickModel(arg) {
  if (arg instanceof vscode.Uri) return arg;
  const ed = vscode.window.activeTextEditor;
  if (ed && isModel(ed.document)) return ed.document.uri;
  const found = await vscode.workspace.findFiles('**/*' + MODEL_SUFFIX, '**/node_modules/**', 50);
  if (!found.length) { vscode.window.showWarningMessage('No *.model.json in this workspace. Run "VP Studio: New Model…" first.'); return undefined; }
  if (found.length === 1) return found[0];
  const sel = await vscode.window.showQuickPick(found.map((u) => ({ label: vscode.workspace.asRelativePath(u), u })), { placeHolder: 'Which model?' });
  return sel && sel.u;
}

/** Write the model's C++ (generated files every time, starter files once). */
async function generateModel(uri, quiet) {
  const textDoc = await vscode.workspace.openTextDocument(uri);
  let spec;
  try { spec = JSON.parse(textDoc.getText()); } catch (e) {
    if (!quiet) vscode.window.showErrorMessage(`${path.basename(uri.fsPath)} is not valid JSON: ${e.message}`);
    return undefined;
  }
  try {
    const r = models.writeFiles(uri.fsPath, spec);
    if (!quiet || r.written.length) {
      vscode.window.setStatusBarMessage(`VP Studio: ${r.written.length ? 'wrote ' + r.written.join(', ') : 'model code is up to date'}`, 8000);
    }
    return r;
  } catch (e) {
    if (!quiet) vscode.window.showErrorMessage(`Model code not generated: ${e.message.split('\n')[0]}${e.message.includes('\n') ? ' (see the Problems panel)' : ''}`);
    return undefined;
  }
}

async function cmdNewModel() {
  const folder = (vscode.workspace.workspaceFolders || [])[0];
  if (!folder) { vscode.window.showWarningMessage('Open a folder first.'); return; }
  const name = await vscode.window.showInputBox({
    title: 'New Model', prompt: 'Name of the module type (also the C++ class name)', value: 'my_device',
    validateInput: (v) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.trim()) ? undefined : 'Use letters, digits and _, not starting with a digit.'),
  });
  if (!name) return;
  const n = name.trim();
  const kind = await vscode.window.showQuickPick([
    { label: 'Registers only', description: 'a register map to add behaviour to', starter: '' },
    { label: 'DMA engine', description: 'copies memory through its own bus socket; works as generated', starter: 'dma' },
    { label: 'Timer', description: 'counts down and raises an interrupt; works as generated', starter: 'timer' },
    ...require('../lib/generate/starters').KINDS.map((k) => Object.assign({ starter: k }, require('../lib/generate/starters').LABELS[k])),
  ], { title: `New Model ${n}: what to start from` });
  if (!kind) return;
  const cat = catalogUi.catalog();
  if (cat && cat.modules && cat.modules[n] && !cat.modules[n].model) {
    vscode.window.showErrorMessage(`${n} is already a QBox module type; choose another name.`);
    return;
  }
  const def = vscode.Uri.joinPath(folder.uri, 'models', n);
  const picked = await vscode.window.showOpenDialog({
    canSelectFolders: true, canSelectFiles: false, canSelectMany: false, defaultUri: folder.uri,
    openLabel: 'Create Here', title: `Folder to create the model folder ${n} in (default: models/)`,
  });
  const dir = picked && picked[0] ? vscode.Uri.joinPath(picked[0], n) : def;
  const spec = path.join(dir.fsPath, n + MODEL_SUFFIX);
  if (fs.existsSync(spec)) { vscode.window.showErrorMessage(`${vscode.workspace.asRelativePath(spec)} already exists.`); return; }
  await fs.promises.mkdir(dir.fsPath, { recursive: true });
  await fs.promises.writeFile(spec, JSON.stringify(modelgen.template(n, kind.starter || undefined), null, 2) + '\n', 'utf8');
  models.writeFiles(spec, modelgen.template(n, kind.starter || undefined));
  await vscode.window.showTextDocument(vscode.Uri.file(spec), { preview: false });
  vscode.window.showTextDocument(vscode.Uri.file(path.join(dir.fsPath, 'include', n + '.h')), { preview: false, viewColumn: vscode.ViewColumn.Beside, preserveFocus: true });
  vscode.window.showInformationMessage(`Created model ${n}. Edit the registers, parameters and ports in ${n}.model.json (saving regenerates ${n}_regs.h), add behaviour in ${n}.h, then run "Build Model".`, 'Build Model')
    .then((p) => p && qboxUi.cmdBuildModel(vscode.Uri.file(spec)));
}

/**
 * Import IP-XACT… (G-10): the register map of an IP-XACT component becomes a
 * new model, the registers of an existing model, or a register description
 * (*.registers.json) of a platform module type for the Peripheral Registers view.
 */
async function cmdImportIpxact(arg) {
  const folder = (vscode.workspace.workspaceFolders || [])[0];
  if (!folder) { vscode.window.showWarningMessage('Open a folder first.'); return; }
  let file = arg instanceof vscode.Uri ? arg.fsPath : undefined;
  if (!file) {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false, defaultUri: folder.uri, openLabel: 'Import', title: 'IP-XACT component to import',
      filters: { 'IP-XACT': ['xml', 'ipxact', 'spirit'], 'All files': ['*'] },
    });
    if (!picked || !picked[0]) return;
    file = picked[0].fsPath;
  }
  const doc = ipxact.parse(await fs.promises.readFile(file, 'utf8'));
  const usable = doc.blocks.filter((b) => b.registers.length);
  if (!usable.length) {
    throw new Error(`${path.basename(file)} has no address block with registers${doc.notes.length ? ': ' + doc.notes.join(' ') : ''}`);
  }
  let block = usable[0];
  if (usable.length > 1) {
    const sel = await vscode.window.showQuickPick(usable.map((b) => ({ label: b.key, description: ipxact.blockSummary(b), detail: b.description || undefined, b })),
      { title: `Import IP-XACT: ${doc.vlnv.name || path.basename(file)}`, placeHolder: 'Which address block?' });
    if (!sel) return;
    block = sel.b;
  }
  return importBlock(folder, doc, block, file, 'IP-XACT');
}

/**
 * Registers read from a file (an IP-XACT address block, a register table) into one of: a stub in a platform, a
 * new model, the registers of a model, the register description of a module type.
 */
async function importBlock(folder, doc, block, file, kind) {
  const modelFiles = await vscode.workspace.findFiles('**/*' + MODEL_SUFFIX, '**/node_modules/**', 100);
  /** @type {{label: string, detail: string, kind: string}[]} */
  const choices = [
    { label: 'A stub in a platform', detail: 'A device without code: its registers keep what is written, read-only ones their reset value. Add reactions in the platform file afterwards.', kind: 'stub' },
    { label: 'Replace the registers of a stub…', detail: 'A stub the platform already has: registers that keep their name keep their reactions.', kind: 'restub' },
  ];
  choices.push(
    { label: 'New model', detail: 'Create a modeling-wizard model with these registers; add behaviour, parameters and ports, then Build Model.', kind: 'new' },
  );
  if (modelFiles.length) choices.push({ label: 'Replace the registers of a model…', detail: 'Keep its parameters, ports and your C++; regenerate the register code.', kind: 'update' });
  choices.push({ label: 'Register description for a module type…', detail: 'For a module that already exists (a QBox or QEMU device): the Peripheral Registers view then shows its registers.', kind: 'desc' });
  /** @type {any} */
  const what = await vscode.window.showQuickPick(choices, { title: `Import ${block.key} (${ipxact.blockSummary(block)})`, placeHolder: 'Import as' });
  if (!what) return;

  const report = () => {
    const out = common.outputChannel();
    out.appendLine(`Imported ${kind} ${file}${kind === 'IP-XACT' ? ` (${doc.standard}), address block ${block.key}` : ''}: ${ipxact.blockSummary(block)}`);
    for (const n of doc.notes.concat(block.notes)) out.appendLine(`  note: ${n}`);
    const count = doc.notes.length + block.notes.length;
    return count ? ` ${count} note${count === 1 ? '' : 's'} on what was not imported as-is: see the VP Studio output.` : '';
  };

  if (what.kind === 'stub' || what.kind === 'restub') {
    await importStub(doc, block, what.kind === 'restub', report);
    return;
  }

  if (what.kind === 'new') {
    const cat = catalogUi.catalog();
    const name = await vscode.window.showInputBox({
      title: `Import ${kind}: new model`, prompt: 'Name of the module type (also the C++ class name)', value: ipxact.modelNameFor(doc, block),
      validateInput: (v) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.trim())) return 'Use letters, digits and _, not starting with a digit.';
        if (modelgen.RESERVED.has(v.trim())) return `${v.trim()} cannot be used as a name.`;
        if (cat && cat.modules && cat.modules[v.trim()] && !cat.modules[v.trim()].model) return `${v.trim()} is already a QBox module type.`;
        return undefined;
      },
    });
    if (!name) return;
    const n = name.trim();
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false, defaultUri: folder.uri,
      openLabel: 'Create Here', title: `Folder to create the model folder ${n} in (default: models/)`,
    });
    const dir = picked && picked[0] ? path.join(picked[0].fsPath, n) : path.join(folder.uri.fsPath, 'models', n);
    const specFile = path.join(dir, n + MODEL_SUFFIX);
    if (fs.existsSync(specFile)) throw new Error(`${vscode.workspace.asRelativePath(specFile)} already exists; use "Replace the registers of a model…"`);
    const { spec, problems } = ipxact.toModel(doc, block, { name: n });
    const errors = problems.filter((p) => p.severity === 'error');
    if (errors.length) throw new Error(errors.map((e) => e.message).join(' '));
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(specFile, JSON.stringify(spec, null, 2) + '\n', 'utf8');
    models.writeFiles(specFile, spec);
    await vscode.window.showTextDocument(vscode.Uri.file(specFile), { preview: false });
    vscode.window.showInformationMessage(`Created model ${n} with ${spec.registers.length} registers from ${path.basename(file)}. Add parameters and signal ports in ${n}.model.json, behaviour in ${n}.h, then run "Build Model".${report()}`, 'Build Model')
      .then((p) => p && qboxUi.cmdBuildModel(vscode.Uri.file(specFile)));
    return;
  }

  if (what.kind === 'update') {
    let target = modelFiles[0];
    if (modelFiles.length > 1) {
      const sel = await vscode.window.showQuickPick(modelFiles.map((u) => ({ label: vscode.workspace.asRelativePath(u), u })), { placeHolder: 'Replace the registers of which model?' });
      if (!sel) return;
      target = sel.u;
    }
    const existing = JSON.parse(await fs.promises.readFile(target.fsPath, 'utf8'));
    const old = (existing.registers || []).length;
    const ok = await vscode.window.showWarningMessage(`Replace the ${old} register${old === 1 ? '' : 's'} of ${existing.name} with the ${block.registers.length} of ${block.key}? Parameters, ports and the files you edit (${existing.name}.h, .cc) stay; hooks for registers that no longer exist will not compile until you remove them.`,
      { modal: true }, 'Replace');
    if (ok !== 'Replace') return;
    const { spec, problems } = ipxact.toModel(doc, block, { existing });
    const errors = problems.filter((p) => p.severity === 'error');
    if (errors.length) throw new Error(errors.map((e) => e.message).join(' '));
    await fs.promises.writeFile(target.fsPath, JSON.stringify(spec, null, 2) + '\n', 'utf8');
    models.writeFiles(target.fsPath, spec);
    await vscode.window.showTextDocument(target, { preview: false });
    vscode.window.showInformationMessage(`${existing.name} now has the ${spec.registers.length} registers of ${block.key}; ${existing.name}_regs.h is regenerated.${report()}`, 'Build Model')
      .then((p) => p && qboxUi.cmdBuildModel(target));
    return;
  }

  // A register description of an existing module type.
  const cat = catalogUi.catalog();
  const types = Object.entries((cat && cat.modules) || {})
    .filter(([, m]) => !m.isContainer && ((m.introspection && m.introspection.ports) || []).some((p) => p.kind === 'tlm_target'))
    .map(([t, m]) => ({ label: t, description: m.model ? 'model' : (m.source || '').split('/').slice(0, 2).join('/'), t, m }));
  const ty = await vscode.window.showQuickPick(types, { title: `Registers of ${block.key} describe which module type?`, placeHolder: 'Module type (with a bus target port)', matchOnDescription: true });
  if (!ty) return;
  const ports = ty.m.introspection.ports.filter((p) => p.kind === 'tlm_target');
  let port = ports[0].name;
  if (ports.length > 1) {
    const sel = await vscode.window.showQuickPick(ports.map((p) => ({ label: p.name })), { placeHolder: `Which bus port of ${ty.t} has these registers?` });
    if (!sel) return;
    port = sel.label;
  }
  const out = path.join(folder.uri.fsPath, 'registers', `${ty.t}${port === 'target_socket' ? '' : '.' + port}.registers.json`);
  if (fs.existsSync(out)) {
    const ok = await vscode.window.showWarningMessage(`${vscode.workspace.asRelativePath(out)} exists. Replace it?`, { modal: true }, 'Replace');
    if (ok !== 'Replace') return;
  }
  const desc = ipxact.toDescription(doc, block, { types: [ty.t], port });
  registers.expand(desc, path.basename(out)); // throws on a description the view could not use
  await fs.promises.mkdir(path.dirname(out), { recursive: true });
  await fs.promises.writeFile(out, JSON.stringify(desc, null, 2) + '\n', 'utf8');
  await catalogUi.refreshModelCatalogs();
  await vscode.window.showTextDocument(vscode.Uri.file(out), { preview: false });
  vscode.window.showInformationMessage(`Wrote ${vscode.workspace.asRelativePath(out)}: the Peripheral Registers view shows these ${desc.registers.length} registers for every ${ty.t} on a bus.${report()}`);
}

/** The block's registers as a stub of a platform: a new module on a router, or in place of a stub's registers. */
async function importStub(doc, block, replace, report) {
  const platformFiles = require('./platformFiles');
  const platformEdit = require('./platformEdit');
  const platformView = require('./platformView');
  const core = require('../lib/platform/core');
  const modules = require('../lib/platform/modules');
  const stubLib = require('../lib/platform/stub');
  const uri = await platformFiles.pickPlatform();
  if (!uri) return;
  const loaded = await platformFiles.load(uri);
  if (!loaded) return;
  const analysis = core.analyze(loaded.data);
  const converted = regtable.toStub(block);
  const say = (text) => {
    const out = common.outputChannel();
    for (const n of converted.notes) out.appendLine(`  note: ${n}`);
    vscode.window.showInformationMessage(text + (converted.notes.length ? ` ${converted.notes.length} note${converted.notes.length === 1 ? '' : 's'} on the stub: see the VP Studio output.` : '') + report());
  };
  if (replace) {
    const stubs = analysis.instances.filter((i) => stubLib.isStub(i.mod) && i.base === i.name);
    if (!stubs.length) { vscode.window.showWarningMessage(`${path.basename(uri.fsPath)} has no stub yet: choose "A stub in a platform".`); return; }
    /** @type {any} */
    const sel = stubs.length === 1 ? { i: stubs[0] } : await vscode.window.showQuickPick(stubs.map((i) => ({ label: i.name, description: `${(i.mod.stub.registers || []).length} registers`, i })), { placeHolder: 'Replace the registers of which stub?' });
    if (!sel) return;
    const merged = regtable.mergeStub(sel.i.mod.stub.registers, converted.registers);
    const ok = await vscode.window.showWarningMessage(`Replace the ${(sel.i.mod.stub.registers || []).length} registers of ${sel.i.name} with the ${merged.registers.length} of ${block.key}?`
      + (merged.kept.length ? ` Reactions stay on: ${merged.kept.join(', ')}.` : '') + (merged.lost.length ? ` Registers with reactions that are gone: ${merged.lost.join(', ')}.` : ''), { modal: true }, 'Replace');
    if (ok !== 'Replace') return;
    await platformEdit.editPlatform(uri, (text) => jsonedit.setProperty(text, [...core.jsonPath(sel.i.base), 'stub'], 'registers', (ind) => regtable.renderRegisters(merged.registers, ind, jsonedit.stepOf(text))));
    say(`${sel.i.name} now has the ${merged.registers.length} registers of ${block.key}.`);
    return;
  }
  const routers = analysis.routers || [];
  if (!routers.length) { vscode.window.showWarningMessage(`${path.basename(uri.fsPath)} has no router to put the stub on.`); return; }
  /** @type {any} */
  const picked = routers.length === 1 ? { label: routers[0] } : await vscode.window.showQuickPick(routers.map((r) => ({ label: r })), { placeHolder: 'On which router?' });
  const router = picked && picked.label;
  if (!router) return;
  const name = await vscode.window.showInputBox({ title: `Stub with the ${converted.registers.length} registers of ${block.key}`, prompt: 'Name of the module in the platform', value: modules.suggestName(loaded.data, analysis, block.name.toLowerCase()),
    validateInput: (v) => modules.nameProblem(loaded.data, analysis, v.trim()) || undefined });
  if (!name) return;
  const taken = analysis.memoryMap.filter((m) => m.bus === router);
  const address = await vscode.window.showInputBox({ title: `Stub ${name.trim()}`, prompt: `Its address on ${router} (it takes ${regtable.hex(block.range)} bytes)`, placeHolder: '0x09100000',
    validateInput: (v) => {
      let a;
      try { a = regtable.number(v, 'address'); } catch (e) { return 'An address, like 0x09100000'; }
      const hit = taken.find((m) => a < m.start + m.size && m.start < a + block.range && !(m.priority > 0));
      return hit ? `${regtable.hex(a)} to ${regtable.hex(a + block.range - 1n)} overlaps ${hit.instance} (${regtable.hex(hit.start)}, ${regtable.hex(hit.size)} bytes)` : undefined;
    } });
  if (!address) return;
  const def = regtable.stubModule(block, { address: regtable.hex(regtable.number(address, 'address')), router }).def;
  common.pendingSelect.set(uri.toString(), name.trim());
  try {
    await platformEdit.editPlatform(uri, (text) => modules.addModuleEdit(text, name.trim(), def));
  } catch (e) {
    common.pendingSelect.delete(uri.toString());
    throw e;
  }
  if (!common.panels.get(uri.toString())) await platformView.cmdShowPlatform(uri);
  say(`Added the stub ${name.trim()} with ${converted.registers.length} registers at ${def.ports.target_socket.address} on ${router}. Its Behavior tab lists them; add reactions in the platform file.`);
}

/** Import Register Table…: a CSV or tab-separated table of registers (a file, or the clipboard). */
async function cmdImportRegisterTable(arg) {
  const folder = (vscode.workspace.workspaceFolders || [])[0];
  if (!folder) { vscode.window.showWarningMessage('Open a folder first.'); return; }
  let file = arg instanceof vscode.Uri ? arg.fsPath : undefined;
  let text;
  if (!file) {
    const src = await vscode.window.showQuickPick([
      { label: 'A file…', detail: 'CSV or tab-separated text with a header row: name, offset, and any of reset, access, size or width, fields, description.', k: 'file' },
      { label: 'The clipboard', detail: 'Rows copied out of a spreadsheet, the header row included.', k: 'clip' },
      { label: 'Start with an example table', detail: 'Opens a table to fill in; save it as .csv and import it.', k: 'example' },
    ], { title: 'Import Register Table', placeHolder: 'Where is the table?' });
    if (!src) return;
    if (src.k === 'example') {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: regtable.template(), language: 'csv' }));
      return;
    }
    if (src.k === 'clip') {
      text = await vscode.env.clipboard.readText();
      if (!text.trim()) { vscode.window.showWarningMessage('The clipboard holds no text.'); return; }
      const nm = await vscode.window.showInputBox({ title: 'Import Register Table', prompt: 'What are these the registers of? (a name for the stub or the model)', value: 'device', validateInput: (v) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.trim()) ? undefined : 'Letters, digits and _') });
      if (!nm) return;
      file = nm.trim() + '.csv';
    } else {
      const picked = await vscode.window.showOpenDialog({ canSelectMany: false, defaultUri: folder.uri, openLabel: 'Import', title: 'Register table to import', filters: { 'Register tables': ['csv', 'tsv', 'txt'], 'All files': ['*'] } });
      if (!picked || !picked[0]) return;
      file = picked[0].fsPath;
    }
  }
  if (text === undefined) text = await fs.promises.readFile(file, 'utf8');
  const { doc, block } = regtable.parseAny(text, file);
  return importBlock(folder, doc, block, file, 'register table');
}

exports.cmdImportRegisterTable = cmdImportRegisterTable;
exports.isModel = isModel;
exports.refreshModelDiagnostics = refreshModelDiagnostics;
exports.pickModel = pickModel;
exports.generateModel = generateModel;
exports.cmdNewModel = cmdNewModel;
exports.cmdImportIpxact = cmdImportIpxact;

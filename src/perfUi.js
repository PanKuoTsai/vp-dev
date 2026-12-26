'use strict';
// Performance experiments (architecture exploration): the panel, one run, sweeps.
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const models = require('../lib/generate/models');
const perf = require('../lib/analysis/perf');
const perfview = require('../lib/webview/perfview');
const shared = require('./shared');
const common = require('./common');
const catalogUi = require('./catalogUi');
const platformFiles = require('./platformFiles');
const simUi = require('./simUi');
const remoteUi = require('./remoteUi');
const perfremote = require('../lib/analysis/perfremote');
const perfcompare = require('../lib/analysis/perfcompare');
const perflimit = require('../lib/analysis/perflimit');
const core = require('../lib/platform/core');
const remote = require('../lib/sim/remote');

function showPerfPanel(title) {
  if (shared.perfPanel) {
    shared.perfPanel.title = title;
    shared.perfPanel.reveal(undefined, false);
    return;
  }
  shared.perfPanel = vscode.window.createWebviewPanel('vpStudio.perf', title, vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
  const nonce = crypto.randomBytes(16).toString('hex');
  shared.perfPanel.webview.html = perfview.render(nonce, shared.perfPanel.webview.cspSource, title);
  shared.perfPanel.onDidDispose(() => { shared.perfPanel = undefined; });
  shared.perfPanel.webview.onDidReceiveMessage((m) => perfMessage(m).catch((e) => vscode.window.showErrorMessage(`Performance: ${e.message}`)));
}

const postPerf = (m) => { if (shared.perfPanel) shared.perfPanel.webview.postMessage(m); };

function perfStatus(kind, text, running, warn) {
  perfStatus.last = { type: 'status', kind, text, running: !!running, warn: warn === undefined ? '' : warn };
  postPerf(perfStatus.last);
}

async function perfMessage(m) {
  if (m.type === 'ready') {
    if (perfStatus.last) postPerf(perfStatus.last);
    if (shared.perfShown) postPerf(shared.perfShown);
    return;
  }
  if (m.type !== 'command') return;
  if (m.command === 'stop' && shared.perfAbort) {
    shared.perfAbort.aborted = true;
    if (shared.perfAbort.onAbort) shared.perfAbort.onAbort();
  } else if (m.command === 'rerun' && shared.perfLast) {
    if (shared.perfLast.kind === 'run') await cmdPerfRun(shared.perfLast.uri);
    else await cmdPerfSweep(vscode.Uri.file(shared.perfLast.file));
  } else if (m.command === 'reveal' && shared.perfDir) {
    vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(shared.perfDir));
  } else if (m.command === 'compare') {
    await cmdPerfCompare();
  } else if (m.command === 'report') {
    await cmdPerfReport();
  } else if (m.command === 'csv' && shared.perfShown) {
    const isSweep = shared.perfShown.type === 'sweep';
    const name = isSweep ? 'results.csv' : `${path.basename(shared.perfShown.file || 'run', '.json')}.csv`;
    const to = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(shared.perfDir || os.homedir(), name)), filters: { CSV: ['csv'] } });
    if (!to) return;
    await fs.promises.writeFile(to.fsPath, isSweep ? perf.resultsCsv(shared.perfShown.results) : perf.runCsv(shared.perfShown.stats));
    vscode.window.showInformationMessage(`Wrote ${to.fsPath}`);
  }
}

/**
 * With a simulation host set ("vpStudio.remote.host"), performance runs go there: the host is checked,
 * the files the platform names are sent, and the result is { rc, batch } for perf.runSweep. undefined
 * when runs are made on this machine; throws with what is missing on the host.
 */
async function perfHost(uri, doc, name) {
  const rc = remoteUi.remoteSettings();
  if (!rc) return undefined;
  const dir = path.dirname(uri.fsPath);
  const folder = vscode.workspace.getWorkspaceFolder(uri) || (vscode.workspace.workspaceFolders || [])[0];
  const localRoot = folder ? folder.uri.fsPath : dir;
  const remoteDir = remote.mapPath(localRoot, rc.root, dir);
  if (!remoteDir) throw new Error(`${uri.fsPath} is not inside the workspace folder ${localRoot}, which "vpStudio.remote.root" mirrors on ${rc.host}`);
  const missing = await perfremote.missingOnHost(rc, doc);
  if (missing.length) throw new Error(missing.join('; '));
  const sent = await perfremote.uploadPlatformFiles(rc, doc, dir, localRoot);
  const ch = common.outputChannel();
  for (const f of sent) ch.appendLine(`sent to ${rc.host}: ${f}`);
  const jobs = Number(common.cfg().get('perf.jobs')) || undefined;
  return { rc, batch: perfremote.batch({ rc, remotePlatformDir: remoteDir, name, jobs, tarWrite: require('../lib/setup/tar').write }) };
}

/** The simulator for a performance run, or undefined after saying why not (local QBox with perf.so). */
function perfSimulator(uri, doc) {
  if (common.IS_WINDOWS) { vscode.window.showErrorMessage('VS Code on Windows has no local QBox: set a simulation host (VP Studio: Select Simulation Host…), and performance runs are made there.', 'Select Simulation Host…').then((x) => x && vscode.commands.executeCommand('vpStudio.remote.selectHost')); return undefined; }
  const { cwd, exePath } = simUi.simulatorPath(uri);
  if (!fs.existsSync(exePath)) {
    vscode.window.showErrorMessage(`Simulator executable not found: ${exePath}. Build QBox first, or set "vpStudio.executable".`, 'Build QBox')
      .then((x) => x && vscode.commands.executeCommand('vpStudio.buildQbox'));
    return undefined;
  }
  if (!fs.existsSync(path.join(path.dirname(exePath), `${perf.LIBRARY}.so`))) {
    vscode.window.showErrorMessage(`QBox's build (${path.dirname(exePath)}) has no ${perf.LIBRARY}.so, the performance models. They come with the VP Studio branch of QBox: build it with "VP Studio: Build QBox".`, 'Build QBox')
      .then((x) => x && vscode.commands.executeCommand('vpStudio.buildQbox'));
    return undefined;
  }
  const missing = doc ? perf.missingLibraries(doc, path.dirname(exePath)) : [];
  if (missing.length) {
    vscode.window.showErrorMessage(missing.map((m) => m.text).join(' '));
    return undefined;
  }
  return { cwd, exePath };
}

/** The platform, checked, for a performance run: {data} or undefined. */
async function perfPlatform(uri) {
  const loaded = await platformFiles.load(uri);
  if (!loaded) return undefined;
  if (!perf.isPerfPlatform(loaded.data)) {
    vscode.window.showErrorMessage(`${path.basename(uri.fsPath)} has no performance models (traffic_gen, at_bus, dram_ctrl, perf_stats). See templates/perf in VP Studio, or "VP Studio: Create Performance Example".`);
    return undefined;
  }
  const errors = catalogUi.analyzeWithCatalog(loaded.data).problems.filter((p) => p.severity === 'error');
  if (errors.length) {
    platformFiles.refreshDiagnostics(loaded.textDoc);
    vscode.window.showErrorMessage(`${path.basename(uri.fsPath)} has ${errors.length} error(s). First: ${errors[0].message}`);
    return undefined;
  }
  return loaded;
}

const perfTimeoutMs = () => Math.max(10, Number(common.cfg().get('perf.timeoutSeconds')) || 600) * 1000;

async function cmdPerfRun(arg) {
  if (shared.perfAbort) { vscode.window.showWarningMessage('A performance run is going on; stop it in the Performance panel first.'); return; }
  const uri = await platformFiles.pickPlatform(arg);
  if (!uri) return;
  const loaded = await perfPlatform(uri);
  if (!loaded) return;
  const name = path.basename(uri.fsPath, common.SUFFIX);
  const host = await perfHost(uri, loaded.data, name);
  const sim = host ? { exePath: host.rc.executable, cwd: host.rc.buildDir } : perfSimulator(uri, loaded.data);
  if (!sim) return;
  const outDir = path.join(path.dirname(uri.fsPath), 'perf-results');
  const outFile = path.join(outDir, `${name}.perf.json`);
  // The run before this one is kept, to compare with (Compare… in the panel).
  try { if (fs.existsSync(outFile)) fs.copyFileSync(outFile, previousOf(outFile)); } catch (e) { /* nothing to compare with, then */ }
  shared.perfLast = { kind: 'run', uri };
  shared.perfDir = outDir;
  showPerfPanel(`Performance: ${name}`);
  perfStatus('live', 'Running', true);
  const ch = common.outputChannel();
  ch.appendLine(`\n=== Performance run of ${name}${host ? ` on ${host.rc.host}` : ''} (${new Date().toLocaleString()})`);
  shared.perfAbort = { aborted: false };
  const end = await perf.outcome(() => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Performance run: ${name}`, cancellable: true }, (progress, token) => {
    token.onCancellationRequested(() => { shared.perfAbort.aborted = true; if (shared.perfAbort.onAbort) shared.perfAbort.onAbort(); });
    if (host) return perfremote.runOne({ doc: loaded.data, batch: host.batch, exe: sim.exePath, outFile, timeoutMs: perfTimeoutMs(), signal: shared.perfAbort }).then((r) => { ch.append(r.output || ''); return r; });
    return perf.runExperiment({
      doc: loaded.data, platformFile: uri.fsPath, exe: sim.exePath, cwd: sim.cwd, outFile, timeoutMs: perfTimeoutMs(), signal: shared.perfAbort,
      generateOptions: { libraries: models.libraries(catalogUi.catalog()) }, onOutput: (t) => ch.append(t),
    });
  }), shared.perfAbort);
  shared.perfAbort = undefined;
  // Stopped by the user: that is the result, whatever the simulator reported as it was stopped
  // (runExperiment calls a killed simulator a failed run).
  if (end.stopped) { perfStatus('idle', 'Stopped', false); return; }
  // The run could not be made at all (the results folder cannot be written, say): the caller
  // shows the error, and the panel must not go on saying "Running".
  if (end.error) { perfStatus('bad', 'Failed', false, end.error.message); throw end.error; }
  const r = end.value;
  if (r.stats) {
    shared.perfShown = { type: 'run', summary: perf.summary(r.stats), stats: r.stats, platform: path.basename(uri.fsPath), file: outFile };
    postPerf(shared.perfShown);
  }
  if (r.ok) {
    perfStatus('good', `Done in ${r.seconds.toFixed(1)} s`, false);
  } else {
    perfStatus('bad', 'Failed', false, r.error);
    vscode.window.showErrorMessage(`Performance run failed: ${r.error}`, 'Show Output').then((x) => x && ch.show(true));
  }
}

/** The sweep file to run: the argument, the active editor, or one picked from the workspace. */
async function pickSweep(arg) {
  if (arg instanceof vscode.Uri && arg.fsPath.endsWith(perf.SWEEP_SUFFIX)) return arg;
  const ed = vscode.window.activeTextEditor;
  if (ed && ed.document.uri.fsPath.endsWith(perf.SWEEP_SUFFIX)) {
    if (ed.document.isDirty) await ed.document.save();
    return ed.document.uri;
  }
  const found = await vscode.workspace.findFiles('**/*' + perf.SWEEP_SUFFIX, '**/node_modules/**', 100);
  if (!found.length) {
    const x = await vscode.window.showWarningMessage(`No *${perf.SWEEP_SUFFIX} file in this workspace.`, 'New Performance Sweep…');
    if (x) vscode.commands.executeCommand('vpStudio.perf.newSweep');
    return undefined;
  }
  if (found.length === 1) return found[0];
  const pick = await vscode.window.showQuickPick(found.map((u) => ({ label: path.basename(u.fsPath), description: vscode.workspace.asRelativePath(u), uri: u })), { placeHolder: 'Select a performance sweep' });
  return pick && pick.uri;
}

async function cmdPerfSweep(arg) {
  if (shared.perfAbort) { vscode.window.showWarningMessage('A performance run is going on; stop it in the Performance panel first.'); return; }
  const file = await pickSweep(arg);
  if (!file) return;
  let spec, platformFile, doc;
  try {
    ({ spec, platformFile, doc } = perf.loadSweep(file.fsPath));
  } catch (e) {
    vscode.window.showErrorMessage(`Cannot read the sweep: ${e.message}`);
    return;
  }
  const problems = perf.checkSweep(spec, doc);
  if (problems.length) { vscode.window.showErrorMessage(`${path.basename(file.fsPath)}: ${problems[0]}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ''}`); return; }
  const puri = vscode.Uri.file(platformFile);
  const loaded = await perfPlatform(puri);
  if (!loaded) return;
  const host = await perfHost(puri, doc, path.basename(file.fsPath, perf.SWEEP_SUFFIX));
  const sim = host ? { exePath: host.rc.executable, cwd: host.rc.buildDir } : perfSimulator(puri, doc);
  if (!sim) return;
  const total = perf.runCount(spec);
  const outDir = perf.resultsDir(file.fsPath);
  shared.perfLast = { kind: 'sweep', file: file.fsPath };
  shared.perfDir = outDir;
  const name = path.basename(file.fsPath, perf.SWEEP_SUFFIX);
  showPerfPanel(`Performance: ${name}`);
  perfStatus('live', `Running 0 of ${total}`, true);
  const ch = common.outputChannel();
  ch.appendLine(`\n=== Performance sweep ${name}: ${total} runs${host ? ` on ${host.rc.host}` : ''} into ${outDir}`);
  shared.perfAbort = { aborted: false };
  const end = await perf.outcome(() => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Performance sweep: ${name}`, cancellable: true }, (progress, token) => {
    token.onCancellationRequested(() => { shared.perfAbort.aborted = true; if (shared.perfAbort.onAbort) shared.perfAbort.onAbort(); });
    return perf.runSweep({
      spec, doc: loaded.data, platformFile, exe: sim.exePath, cwd: sim.cwd, outDir, specFile: file.fsPath, signal: shared.perfAbort,
      jobs: Number(common.cfg().get('perf.jobs')) || undefined,
      timeoutMs: perfTimeoutMs(),
      generateOptions: host ? {} : { libraries: models.libraries(catalogUi.catalog()) },
      batch: host ? host.batch : undefined,
      onProgress: ({ done, run }) => {
        // On a host the runs end there first (run is null: only the count), and their results come together at the end.
        if (!run) { progress.report({ message: `${done} of ${total} ended on ${host.rc.host}` }); perfStatus('live', `Running on ${host.rc.host}: ${done} of ${total} ended`, true); return; }
        progress.report({ increment: 100 / total, message: `${done} of ${total}` });
        perfStatus('live', host ? `Collecting ${done} of ${total}` : `Running ${done} of ${total}`, true);
        ch.appendLine(`run ${run.index} (${run.label}): ${run.ok ? `ok, ${run.seconds.toFixed(1)} s` : run.error}`);
      },
    });
  }), shared.perfAbort);
  shared.perfAbort = undefined;
  // A stopped sweep still gives the runs it finished (results.cancelled). Without results the sweep
  // could not be made or written (the results folder, a full disk): the caller shows the error,
  // and the panel must not go on saying "Running".
  if (end.error) {
    perfStatus(end.stopped ? 'idle' : 'bad', end.stopped ? 'Stopped' : 'Failed', false, end.stopped ? undefined : end.error.message);
    throw end.error;
  }
  const results = end.value;
  shared.perfShown = { type: 'sweep', results };
  postPerf(shared.perfShown);
  const failedRuns = results.runs.filter((r) => !r.ok).length;
  const failedChecks = results.checkResults.filter((c) => !c.ok).length;
  const warn = [failedRuns ? `${failedRuns} run(s) failed (see the table and the VP Studio output)` : '', failedChecks ? `${failedChecks} check(s) failed` : ''].filter(Boolean).join('; ');
  perfStatus(results.cancelled ? 'idle' : warn ? 'warn' : 'good', results.cancelled ? `Stopped after ${results.runs.length} of ${total}` : `${results.runs.length} runs done`, false, warn);
}

async function cmdPerfNewSweep(arg) {
  const uri = await platformFiles.pickPlatform(arg);
  if (!uri) return;
  const loaded = await platformFiles.load(uri);
  if (!loaded) return;
  if (!perf.isPerfPlatform(loaded.data)) { vscode.window.showErrorMessage(`${path.basename(uri.fsPath)} has no performance models (traffic_gen, at_bus, dram_ctrl).`); return; }
  const base = path.basename(uri.fsPath, common.SUFFIX);
  let file = path.join(path.dirname(uri.fsPath), `${base}${perf.SWEEP_SUFFIX}`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(path.dirname(uri.fsPath), `${base}-${n}${perf.SWEEP_SUFFIX}`);
  const spec = perf.sweepTemplate(loaded.data, path.basename(uri.fsPath));
  await fs.promises.writeFile(file, JSON.stringify(spec, null, 2) + '\n');
  await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
  vscode.window.showInformationMessage('Edit the parameters and values to sweep, the metrics to plot and any checks, then run "VP Studio: Run Performance Sweep".');
}

async function cmdPerfOpen(arg) {
  let file = arg instanceof vscode.Uri ? arg.fsPath : undefined;
  if (!file) {
    const pick = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { 'Performance results': ['json'] }, openLabel: 'Open Results' });
    if (!pick || !pick.length) return;
    file = pick[0].fsPath;
  }
  const j = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  shared.perfDir = path.dirname(file);
  if (j && j.format === 'vp-perf-sweep') {
    shared.perfLast = undefined;
    showPerfPanel(`Performance: ${path.basename(path.dirname(file))}`);
    shared.perfShown = { type: 'sweep', results: j };
    perfStatus('idle', 'Saved results', false);
  } else {
    const stats = perf.parseStats(JSON.stringify(j));
    shared.perfLast = undefined;
    showPerfPanel(`Performance: ${path.basename(file, '.json')}`);
    shared.perfShown = { type: 'run', summary: perf.summary(stats), stats, file };
    perfStatus('idle', 'Saved results', false);
  }
  postPerf(shared.perfShown);
}

/** Where the run before the last one of a platform is kept. */
const previousOf = (file) => file.replace(/\.perf\.json$|\.json$/, '') + '.previous.perf.json';

async function pickStats(title) {
  const pick = await vscode.window.showOpenDialog({ canSelectMany: false, title, filters: { 'Performance statistics': ['json'] }, openLabel: 'Choose', defaultUri: shared.perfDir ? vscode.Uri.file(shared.perfDir) : undefined });
  return pick && pick.length ? pick[0].fsPath : undefined;
}

/** After a report or a comparison was written: show the Markdown, offer the HTML. */
async function showWritten(files, what) {
  common.showMarkdown(files.md);
  const act = await vscode.window.showInformationMessage(`${what} written to ${path.basename(files.md)} and ${path.basename(files.html)}.`, 'Open the HTML', 'Reveal the Files');
  if (act === 'Open the HTML') vscode.env.openExternal(vscode.Uri.file(files.html));
  else if (act === 'Reveal the Files') vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(files.html));
}

/** Compare Performance Results…: two runs (of a platform before and after a change, or two runs of a sweep). */
async function cmdPerfCompare() {
  const shown = shared.perfShown;
  let fileA;
  let fileB;
  if (shown && shown.type === 'sweep' && shared.perfDir) {
    const runs = shown.results.runs.filter((r) => r.ok);
    if (runs.length < 2) { vscode.window.showWarningMessage('The sweep has fewer than two runs that finished.'); return; }
    /** @type {(skip?: any) => any[]} */
    const items = (skip) => runs.filter((r) => r !== skip).map((r) => ({ label: r.label, description: `run ${r.index}${r.verdict === 'fail' ? ' — FAIL' : ''}`, run: r }));
    const a = await vscode.window.showQuickPick(items(), { title: 'Compare (1/2): the run to compare against' });
    if (!a) return;
    const b = await vscode.window.showQuickPick(items(a.run), { title: `Compare (2/2): the run to compare with "${a.label}"` });
    if (!b) return;
    fileA = path.join(shared.perfDir, a.run.file || `run-${a.run.index}.json`);
    fileB = path.join(shared.perfDir, b.run.file || `run-${b.run.index}.json`);
  } else if (shown && shown.type === 'run' && shown.file) {
    const prev = previousOf(shown.file);
    const items = [];
    if (fs.existsSync(prev) && prev !== shown.file) items.push({ label: 'With the run before this one', description: path.basename(prev), id: 'prev' });
    items.push({ label: 'With an earlier result…', description: 'the run shown is the one after', id: 'before' });
    items.push({ label: 'With a later result…', description: 'the run shown is the one before', id: 'after' });
    items.push({ label: 'Two other results…', id: 'both' });
    const how = await vscode.window.showQuickPick(items, { title: `Compare ${path.basename(shown.file)}` });
    if (!how) return;
    if (how.id === 'prev') { fileA = prev; fileB = shown.file; }
    else if (how.id === 'before') { fileA = await pickStats('The run before'); fileB = shown.file; }
    else if (how.id === 'after') { fileA = shown.file; fileB = await pickStats('The run after'); }
  }
  if (!fileA && !fileB) {
    fileA = await pickStats('Compare (1/2): the run before');
    if (!fileA) return;
    fileB = await pickStats('Compare (2/2): the run after');
  }
  if (!fileA || !fileB) return;
  const a = perfcompare.load(fileA);
  const b = perfcompare.load(fileB);
  if (a.name === b.name) { a.name = `${a.name} (before)`; b.name = `${b.name} (after)`; }
  else if (fileA === previousOf(fileB)) { a.name = 'before'; b.name = 'after'; }
  const cmp = perfcompare.compare(a.stats, b.stats, { nameA: a.name, nameB: b.name });
  const stem = path.join(path.dirname(fileB), `${perfcompare.slug(a.name)}-vs-${perfcompare.slug(b.name)}.compare`);
  const files = perfcompare.write(stem, perfcompare.compareMarkdown(cmp, { files: [path.basename(fileA), path.basename(fileB)] }), `${a.name} and ${b.name}`);
  await showWritten(files, cmp.regressions.length ? `${cmp.regressions.join(', ')} no longer ${cmp.regressions.length === 1 ? 'gets what it needs' : 'get what they need'}. Comparison` : 'Comparison');
}

/** Performance Report: what the panel shows (or a results file) as Markdown and HTML. */
async function cmdPerfReport() {
  let shown = shared.perfShown;
  if (!shown) {
    const file = await pickStats('The results to report: a run\'s statistics, or a sweep\'s results.json');
    if (!file) return;
    const j = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    shown = j && j.format === 'vp-perf-sweep' ? { type: 'sweep', results: j, dir: path.dirname(file) } : { type: 'run', stats: perf.parseStats(JSON.stringify(j)), file };
  }
  let files;
  if (shown.type === 'sweep') {
    const dir = shown.dir || shared.perfDir;
    if (!dir) return;
    const name = path.basename(dir);
    files = perfcompare.write(path.join(dir, 'report'), perfcompare.sweepMarkdown(shown.results, { name }), name);
  } else {
    if (!shown.file) return;
    const name = path.basename(shown.file).replace(/\.perf\.json$|\.json$/, '');
    let created;
    try { created = fs.statSync(shown.file).mtime.toISOString().replace(/\..*/, 'Z'); } catch (e) { created = undefined; }
    files = perfcompare.write(shown.file.replace(/\.perf\.json$|\.json$/, '') + '.report', perfcompare.runMarkdown(shown.stats, { name, platform: shown.platform, created }), name);
  }
  await showWritten(files, 'Report');
}

/** Find a Limit…: how far one parameter can go before a master no longer gets what it needs. */
async function cmdPerfFindLimit(arg) {
  if (shared.perfAbort) { vscode.window.showWarningMessage('A performance run is going on; stop it in the Performance panel first.'); return; }
  const uri = await platformFiles.pickPlatform(arg);
  if (!uri) return;
  const loaded = await perfPlatform(uri);
  if (!loaded) return;
  const name = path.basename(uri.fsPath, common.SUFFIX);
  const state = shared.extContext.workspaceState;
  const last = (state.get('vpStudio.perfLimit') || {})[name] || {};
  const cands = perflimit.candidates(loaded.data, core.modulesOf);
  /** @type {any[]} */
  const items = cands.map((c) => ({ label: c.param, description: `${c.value} now`, detail: c.type, c }));
  items.sort((a, b) => (a.label === last.param ? -1 : b.label === last.param ? 1 : 0));
  items.push({ label: '$(edit) Another parameter…', description: 'MODULE.PARAM, or a QoS setting such as mau0.masters.display.min_mbps', other: true });
  const pick = await vscode.window.showQuickPick(items, { title: `Find a limit in ${name}: which parameter`, matchOnDescription: true, matchOnDetail: true });
  if (!pick) return;
  let param = pick.c ? pick.c.param : undefined;
  if (!param) {
    param = await vscode.window.showInputBox({ title: 'Find a limit: the parameter', prompt: 'MODULE.PARAM', value: last.param || '' });
    if (!param) return;
  }
  const now = pick.c ? pick.c.value : undefined;
  const guess = last.param === param && last.range ? last.range : now > 0 ? `${Number.isInteger(now) ? Math.max(1, Math.floor(now / 8)) : now / 8}..${now * 8}` : '1..64';
  const range = await vscode.window.showInputBox({
    title: `Find a limit of ${param}: the range to search`,
    prompt: 'LOW..HIGH, optionally :STEP. The search finds the last value at which every master still gets what it needs.',
    value: guess,
    validateInput: (v) => { try { perflimit.parseSpec(`${param}=${v}`); return null; } catch (e) { return e.message; } },
  });
  if (range === undefined) return;
  const also = await vscode.window.showInputBox({
    title: `Find a limit of ${param}: also required (optional)`,
    prompt: 'Leave empty, or checks separated by commas: METRIC>=NUMBER or METRIC<=NUMBER, e.g. initiators.cpu.bandwidthMBps>=8000',
    value: last.param === param ? last.checks || '' : '',
    validateInput: (v) => { try { v.split(',').map((x) => x.trim()).filter(Boolean).forEach(perflimit.parseCheck); return null; } catch (e) { return e.message; } },
  });
  if (also === undefined) return;
  const spec = perflimit.parseSpec(`${param}=${range}`);
  const checks = also.split(',').map((x) => x.trim()).filter(Boolean).map(perflimit.parseCheck);
  const problems = perf.checkSweep({ platform: path.basename(uri.fsPath), sweep: [{ param, values: [spec.low, spec.high] }] }, loaded.data);
  if (problems.length) { vscode.window.showErrorMessage(`Find a limit: ${problems[0]}`); return; }
  await state.update('vpStudio.perfLimit', Object.assign({}, state.get('vpStudio.perfLimit'), { [name]: { param, range, checks: also } }));
  const host = await perfHost(uri, loaded.data, name);
  const sim = host ? { exePath: host.rc.executable, cwd: host.rc.buildDir } : perfSimulator(uri, loaded.data);
  if (!sim) return;
  const outDir = path.join(path.dirname(uri.fsPath), 'perf-results', `${name}-limit-${perfcompare.slug(param)}`);
  const ch = common.outputChannel();
  ch.appendLine(`\n=== Limit of ${param} in ${name}, ${range}${host ? ` on ${host.rc.host}` : ''} (${new Date().toLocaleString()})`);
  shared.perfAbort = { aborted: false };
  const live = new Set();
  shared.perfAbort.onAbort = () => { for (const s of live) if (s.onAbort) s.onAbort(); };
  const generateOptions = { libraries: models.libraries(catalogUi.catalog()) };
  let result;
  try {
    result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Limit of ${param}`, cancellable: true }, (progress, token) => {
      token.onCancellationRequested(() => { shared.perfAbort.aborted = true; shared.perfAbort.onAbort(); });
      return perflimit.find({
        spec, checks, current: now, signal: shared.perfAbort,
        // On a simulation host one at a time: its runs share their file names.
        jobs: host ? 1 : Math.min(3, Number(common.cfg().get('perf.jobs')) || perf.defaultJobs()),
        run: (value, index) => {
          const s = { onAbort: null };
          live.add(s);
          const outFile = path.join(outDir, `run-${value}.json`);
          const overrides = perflimit.overridesFor(param, value);
          const one = host
            ? perfremote.runOne({ doc: loaded.data, batch: host.batch, overrides, exe: sim.exePath, outFile, timeoutMs: perfTimeoutMs(), signal: s })
            : perf.runExperiment({ doc: loaded.data, platformFile: uri.fsPath, exe: sim.exePath, cwd: sim.cwd, outFile, overrides, generateOptions, timeoutMs: perfTimeoutMs(), signal: s, tag: `limit${index}`, onOutput: undefined });
          return one.then((r) => { live.delete(s); return r; }, (e) => { live.delete(s); throw e; });
        },
        onRun: (row) => {
          ch.appendLine(`${param}=${row.value}: ${row.ok ? 'holds' : row.why} (${row.seconds.toFixed(1)} s)`);
          progress.report({ message: `${param}=${row.value} ${row.ok ? 'holds' : 'does not hold'}` });
        },
      });
    });
  } catch (e) {
    shared.perfAbort = undefined;
    throw e;
  }
  shared.perfAbort = undefined;
  ch.appendLine(result.text);
  shared.perfDir = outDir;
  const files = perfcompare.write(path.join(outDir, 'limit'), perflimit.markdown(result, { name: path.basename(uri.fsPath), checks }), `Limit of ${param}`);
  common.showMarkdown(files.md);
  const open = result.outcome === 'limit' ? `Open the Run at ${result.passAt}` : undefined;
  const act = await vscode.window.showInformationMessage(result.text, ...(open ? [open] : []));
  if (act) await cmdPerfOpen(vscode.Uri.file(path.join(outDir, `run-${result.passAt}.json`)));
}

exports.cmdPerfFindLimit = (arg) => cmdPerfFindLimit(arg).catch((e) => { shared.perfAbort = undefined; vscode.window.showErrorMessage(`Find a limit: ${e.message}`); });
exports.cmdPerfCompare = () => cmdPerfCompare().catch((e) => vscode.window.showErrorMessage(`Performance: ${e.message}`));
exports.cmdPerfReport = () => cmdPerfReport().catch((e) => vscode.window.showErrorMessage(`Performance: ${e.message}`));
exports.cmdPerfRun = cmdPerfRun;
exports.cmdPerfSweep = cmdPerfSweep;
exports.cmdPerfNewSweep = cmdPerfNewSweep;
exports.cmdPerfOpen = cmdPerfOpen;

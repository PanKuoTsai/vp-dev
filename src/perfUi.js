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
const perfbaseline = require('../lib/analysis/perfbaseline');
const perfcalibrate = require('../lib/analysis/perfcalibrate');
const perfsensitivity = require('../lib/analysis/perfsensitivity');
const perfuncertainty = require('../lib/analysis/perfuncertainty');
const perfminimize = require('../lib/analysis/perfminimize');
const perfsvg = require('../lib/analysis/perfsvg');
const perfoverlay = require('../lib/analysis/perfoverlay');
const params = require('../lib/platform/params');
const platformEdit = require('./platformEdit');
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
    // The run goes into the platform's history (its figures and the platform as it was).
    if (common.cfg().get('perf.history') !== false) {
      try { require('../lib/analysis/perfhistory').record(uri.fsPath, r.stats, loaded.data, core.modulesOf); } catch (e) { ch.appendLine(`The run was not added to the history: ${e.message}`); }
    }
    // The platform view of this platform, when it is open, shows the new results over its diagram.
    const shownIn = common.panels.get(uri.toString());
    if (shownIn) require('./platformView').renderPanel(uri, shownIn).catch(() => undefined);
  }
  if (r.ok) {
    const off = baselineCheck(uri, r.stats, outFile);
    perfStatus(off && !off.ok ? 'bad' : 'good', `Done in ${r.seconds.toFixed(1)} s${off ? (off.ok ? ', matches the baseline' : ', off the baseline') : ''}`, false, off && !off.ok ? `${perfbaseline.describe(off)}: ${off.failures.slice(0, 3).join('; ')}${off.failures.length > 3 ? '; …' : ''}` : undefined);
    if (off && !off.ok) {
      vscode.window.showWarningMessage(`${name}: ${perfbaseline.describe(off)}. ${off.failures[0]}${off.failures.length > 1 ? `, and ${off.failures.length - 1} more` : ''}.`, 'Show', 'Save as the New Baseline').then((x) => {
        if (x === 'Show') common.showMarkdown(off.files.md);
        else if (x) exports.cmdPerfSaveBaseline();
      });
    }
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
    const c = perfsvg.withCharts('sweep', perfcompare.sweepMarkdown(shown.results, { name }), shown.results, 'report');
    files = perfcompare.write(path.join(dir, 'report'), c.md, name, c.images);
  } else {
    if (!shown.file) return;
    const name = path.basename(shown.file).replace(/\.perf\.json$|\.json$/, '');
    let created;
    try { created = fs.statSync(shown.file).mtime.toISOString().replace(/\..*/, 'Z'); } catch (e) { created = undefined; }
    const stem = shown.file.replace(/\.perf\.json$|\.json$/, '') + '.report';
    const c = perfsvg.withCharts('run', perfcompare.runMarkdown(shown.stats, { name, platform: shown.platform, created }), shown.stats, path.basename(stem));
    files = perfcompare.write(stem, c.md, name, c.images);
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

/**
 * A run of a platform against its baseline (<name>.perf-baseline.json next to it), when it has one:
 * perfbaseline.check's result with files (the check written next to the statistics), or undefined.
 */
function baselineCheck(uri, stats, outFile) {
  try {
    const file = perfbaseline.fileFor(uri.fsPath);
    const base = perfbaseline.load(file);
    if (!base) return undefined;
    const res = perfbaseline.check(base, stats, { strict: !!common.cfg().get('perf.baselineStrict') });
    res.files = perfcompare.write(outFile.replace(/\.perf\.json$|\.json$/, '') + '.baseline-check', perfbaseline.markdown(res, { name: path.basename(uri.fsPath), baselineFile: path.basename(file), created: base.created }), 'Against the baseline');
    return res;
  } catch (e) {
    vscode.window.showWarningMessage(`The performance baseline could not be used: ${e.message}`);
    return undefined;
  }
}

/** Save Performance Baseline: the run shown becomes what later runs of its platform are checked against. */
async function cmdPerfSaveBaseline() {
  const shown = shared.perfShown;
  const last = shared.perfLast;
  if (!shown || shown.type !== 'run' || !shown.stats || !last || last.kind !== 'run') { vscode.window.showWarningMessage('Run Performance Experiment first: the baseline is made from the run the Performance panel shows.'); return; }
  const v = perf.verdict(shown.stats);
  if (v.result === 'fail') {
    const go = await vscode.window.showWarningMessage(`In this run ${v.failed.join(', ')} ${v.failed.length === 1 ? 'does' : 'do'} not get what ${v.failed.length === 1 ? 'it needs' : 'they need'}. Keep it as the baseline anyway?`, { modal: true }, 'Keep It');
    if (!go) return;
  }
  const file = perfbaseline.fileFor(last.uri.fsPath);
  const had = fs.existsSync(file);
  // The tolerances someone set in the old baseline are kept.
  const made = perfbaseline.make(shown.stats, { platform: path.basename(last.uri.fsPath) });
  try { const old = perfbaseline.load(file); if (old && old.tolerance) made.tolerance = old.tolerance; } catch (e) { /* the old file is not a baseline: replaced */ }
  perfbaseline.save(file, made);
  const act = await vscode.window.showInformationMessage(`${had ? 'Baseline replaced' : 'Baseline saved'}: ${path.basename(file)}, ${Object.keys(made.metrics).length} figures. Every Run Performance Experiment of this platform is now checked against it; keep the file with the platform.`, 'Open It');
  if (act) vscode.window.showTextDocument(vscode.Uri.file(file));
}

/** What Calibrate and Sensitivity share: the platform checked, where its runs go, and a way to run it with overrides. */
async function perfRunner(arg, kind) {
  if (shared.perfAbort) { vscode.window.showWarningMessage('A performance run is going on; stop it in the Performance panel first.'); return undefined; }
  const uri = await platformFiles.pickPlatform(arg);
  if (!uri) return undefined;
  const loaded = await perfPlatform(uri);
  if (!loaded) return undefined;
  const name = path.basename(uri.fsPath, common.SUFFIX);
  return { uri, loaded, name, kind, cands: perflimit.candidates(loaded.data, core.modulesOf) };
}
/** Start the runs of a perfRunner: resolves { run(overrides, outFile, tag), outDir, jobs, done() } or undefined. */
async function perfRunnerStart(R, label, title) {
  const host = await perfHost(R.uri, R.loaded.data, R.name);
  const sim = host ? { exePath: host.rc.executable, cwd: host.rc.buildDir } : perfSimulator(R.uri, R.loaded.data);
  if (!sim) return undefined;
  const outDir = path.join(path.dirname(R.uri.fsPath), 'perf-results', `${R.name}-${R.kind}${label ? `-${perfcompare.slug(label)}` : ''}`);
  const ch = common.outputChannel();
  ch.appendLine(`\n=== ${title} of ${R.name}${host ? ` on ${host.rc.host}` : ''} (${new Date().toLocaleString()})`);
  shared.perfAbort = { aborted: false };
  const live = new Set();
  shared.perfAbort.onAbort = () => { for (const s of live) if (s.onAbort) s.onAbort(); };
  const generateOptions = { libraries: models.libraries(catalogUi.catalog()) };
  const run = (overrides, outFile, tag) => {
    const s = { onAbort: null };
    live.add(s);
    const one = host
      ? perfremote.runOne({ doc: R.loaded.data, batch: host.batch, overrides, exe: sim.exePath, outFile, timeoutMs: perfTimeoutMs(), signal: s })
      : perf.runExperiment({ doc: R.loaded.data, platformFile: R.uri.fsPath, exe: sim.exePath, cwd: sim.cwd, outFile, overrides, generateOptions, timeoutMs: perfTimeoutMs(), signal: s, tag, onOutput: undefined });
    return one.then((r) => { live.delete(s); return r; }, (e) => { live.delete(s); throw e; });
  };
  // On a simulation host one at a time: its runs share their file names.
  return { run, outDir, ch, signal: shared.perfAbort, jobs: host ? 1 : Number(common.cfg().get('perf.jobs')) || perf.defaultJobs(), sim, host, generateOptions };
}
/** The work of a started perfRunner under a progress notification that can cancel it; the Stop state is cleared whatever happens. */
async function perfRunnerWork(title, work) {
  let out;
  try {
    out = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (progress, token) => {
      token.onCancellationRequested(() => { shared.perfAbort.aborted = true; shared.perfAbort.onAbort(); });
      return work(progress);
    });
  } catch (e) {
    shared.perfAbort = undefined;
    throw e;
  }
  shared.perfAbort = undefined;
  return out;
}

/** Calibrate to a Measured Value…: the value of one parameter at which a figure of the model is what was measured. */
async function cmdPerfCalibrate(arg) {
  const R = await perfRunner(arg, 'calibrate');
  if (!R) return;
  const state = shared.extContext.workspaceState;
  const last = (state.get('vpStudio.perfCalibrate') || {})[R.name] || {};
  // The figures to choose from are those of the platform's last run, when there is one.
  const latest = perfoverlay.latest(R.uri.fsPath);
  let metric;
  if (latest) {
    const items = perf.listMetrics(latest.stats).map((m) => ({ label: m, description: perf.fmt(perf.metric(latest.stats, m)) + ' in the last run' }));
    items.sort((a, b) => (a.label === last.metric ? -1 : b.label === last.metric ? 1 : 0));
    const pick = await vscode.window.showQuickPick(items, { title: `Calibrate ${R.name} (1/4): the figure that was measured`, matchOnDescription: true, placeHolder: 'for example memories.ddr.bandwidthMBps' });
    if (!pick) return;
    metric = pick.label;
  } else {
    metric = await vscode.window.showInputBox({ title: `Calibrate ${R.name} (1/4): the figure that was measured`, prompt: 'A metric of the statistics, for example memories.ddr.bandwidthMBps or initiators.cpu.latencyNs.mean. (Run Performance Experiment once to choose from a list.)', value: last.metric || '' });
    if (!metric) return;
  }
  const measured = await vscode.window.showInputBox({ title: `Calibrate ${R.name} (2/4): what ${metric} was measured to be`, prompt: 'A number, in the unit of the metric (MB/s, ns, or a fraction of 1 for a rate)', value: last.metric === metric ? String(last.value) : '', validateInput: (v) => (v.trim() && isFinite(Number(v)) ? null : 'A number') });
  if (measured === undefined) return;
  /** @type {any[]} */
  const items = R.cands.map((c) => ({ label: c.param, description: `${c.value} now`, detail: c.type, c }));
  items.sort((a, b) => (a.label === last.param ? -1 : b.label === last.param ? 1 : 0));
  /** @type {any} */
  const pick = await vscode.window.showQuickPick(items, { title: `Calibrate ${R.name} (3/4): the parameter to adjust`, matchOnDescription: true, matchOnDetail: true });
  if (!pick) return;
  const param = pick.c.param;
  const now = pick.c.value;
  const range = await vscode.window.showInputBox({
    title: `Calibrate ${R.name} (4/4): the range of ${param} to search`, prompt: 'LOW..HIGH, optionally :STEP',
    value: last.param === param && last.range ? last.range : now > 0 ? `${Number.isInteger(now) ? Math.max(1, Math.floor(now / 4)) : now / 4}..${now * 4}` : '1..64',
    validateInput: (v) => { try { perflimit.parseSpec(`${param}=${v}`); return null; } catch (e) { return e.message; } },
  });
  if (range === undefined) return;
  const spec = perflimit.parseSpec(`${param}=${range}`);
  const target = { metric, value: Number(measured) };
  await state.update('vpStudio.perfCalibrate', Object.assign({}, state.get('vpStudio.perfCalibrate'), { [R.name]: { metric, value: target.value, param, range } }));
  const S = await perfRunnerStart(R, param, `Calibration of ${param} to ${metric} = ${measured}`);
  if (!S) return;
  const result = await perfRunnerWork(`Calibrating ${param}`, (progress) => perfcalibrate.calibrate({
    spec, target, current: now, signal: S.signal, jobs: Math.min(3, S.jobs),
    run: (value, index) => S.run(perflimit.overridesFor(param, value), path.join(S.outDir, `run-${value}.json`), `cal${index}`),
    onRun: (row) => {
      S.ch.appendLine(`${param}=${row.value}: ${row.ok ? `${metric} ${perf.fmt(row.metric)} (${row.error > 0 ? '+' : ''}${row.error.toFixed(1)}%)` : row.why}`);
      progress.report({ message: `${param}=${row.value}${row.ok ? `: ${perf.fmt(row.metric)}` : ''}` });
    },
  }));
  S.ch.appendLine(result.text);
  shared.perfDir = S.outDir;
  const files = perfcompare.write(path.join(S.outDir, 'calibration'), perfcalibrate.markdown(result, { name: path.basename(R.uri.fsPath) }), `Calibration of ${param}`);
  common.showMarkdown(files.md);
  const usable = (result.outcome === 'found' || result.outcome === 'closest') && result.value !== now;
  const set = usable ? `Set ${param} to ${result.value}` : undefined;
  const act = await vscode.window.showInformationMessage(result.text, ...(set ? [set] : []));
  if (act) {
    const sp = perf.splitParam(param);
    await platformEdit.editPlatform(R.uri, (t) => params.setParamEdit(t, sp.instance, sp.param, result.value));
  }
}

/** Sensitivity Analysis…: which parameters the figures depend on, each moved down and up by a share, one at a time. */
async function cmdPerfSensitivity(arg) {
  const R = await perfRunner(arg, 'sensitivity');
  if (!R) return;
  if (!R.cands.length) { vscode.window.showWarningMessage('The performance models of this platform have no numeric parameter set in the platform file.'); return; }
  const state = shared.extContext.workspaceState;
  const last = (state.get('vpStudio.perfSensitivity') || {})[R.name] || {};
  // To begin with: the buses, memories, caches and translations; the masters' own traffic is what the platform is for.
  const picked = (c) => (last.params ? last.params.includes(c.param) : c.type !== 'traffic_gen');
  const chosen = await common.pickMany(R.cands.map((c) => ({ label: c.param, description: `${c.value} now`, detail: c.type, picked: picked(c), c })),
    { title: `Sensitivity of ${R.name} (1/2): the parameters to move`, placeHolder: 'Each is moved down and up, one at a time: two runs a parameter', matchOnDescription: true, matchOnDetail: true });
  if (!chosen || !chosen.length) return;
  const pc = await vscode.window.showInputBox({ title: `Sensitivity of ${R.name} (2/2): how far to move each`, prompt: 'Percent of its value, down and up', value: String(last.percent || 20), validateInput: (v) => (Number(v) > 0 && Number(v) < 100 ? null : 'A number between 0 and 100') });
  if (pc === undefined) return;
  const percent = Number(pc);
  await state.update('vpStudio.perfSensitivity', Object.assign({}, state.get('vpStudio.perfSensitivity'), { [R.name]: { params: chosen.map((x) => x.c.param), percent } }));
  const planned = perfsensitivity.plan(chosen.map((x) => x.c), percent);
  const S = await perfRunnerStart(R, '', `Sensitivity (${planned.runs.length} runs, ${percent}%)`);
  if (!S) return;
  const results = new Map();
  let done = 0;
  await perfRunnerWork(`Sensitivity of ${R.name}`, (progress) => perfsensitivity.pool(planned.runs, S.jobs, async (run) => {
    const f = perfsensitivity.runFiles(run, S.outDir);
    const r = await S.run(f.overrides, f.outFile, `sens${run.index}`);
    results.set(run.index, r);
    done++;
    S.ch.appendLine(`[${done}/${planned.runs.length}] ${run.param ? `${run.param}=${run.value}` : 'as it is'}: ${r.ok ? 'ok' : r.error}`);
    progress.report({ message: `${done} of ${planned.runs.length} runs`, increment: 100 / planned.runs.length });
  }, S.signal));
  const a = perfsensitivity.analyze(planned, results, undefined, percent);
  shared.perfDir = S.outDir;
  const c1 = perfsvg.withCharts('sensitivity', perfsensitivity.markdown(a, { name: path.basename(R.uri.fsPath) }), a, 'sensitivity');
  const files = perfcompare.write(path.join(S.outDir, 'sensitivity'), c1.md, `Sensitivity of ${R.name}`, c1.images);
  fs.writeFileSync(path.join(S.outDir, 'sensitivity.csv'), perfsensitivity.csv(a));
  common.showMarkdown(files.md);
  const top = a.params[0];
  const many = Math.min(5, a.params.length);
  const again = many >= 2 ? `Move the Top ${many} Two at a Time` : undefined;
  const act = await vscode.window.showInformationMessage(`Sensitivity of ${R.name}: ${a.flips.length ? `${[...new Set(a.flips.map((f) => f.param))].length} parameter(s) change who gets what it needs. ` : ''}${top ? `${top.param} matters most (up to ${top.swing.toFixed(0)}% of ${top.metric}).` : ''}`, ...(again ? [again] : []), 'Open the HTML');
  if (act === 'Open the HTML') { vscode.env.openExternal(vscode.Uri.file(files.html)); return; }
  if (!act) return;
  // What two of them do together beyond what each does alone: four runs a pair.
  const pairs = perfsensitivity.planPairs(a, planned, many);
  const S2 = await perfRunnerStart(R, '', `Sensitivity, ${pairs.params.length} parameters two at a time (${pairs.runs.length} runs)`);
  if (!S2) return;
  const pr = new Map();
  let n = 0;
  await perfRunnerWork(`Sensitivity of ${R.name}: pairs`, (progress) => perfsensitivity.pool(pairs.runs, S2.jobs, async (run) => {
    const f = perfsensitivity.pairFiles(run, S2.outDir);
    pr.set(run.index, await S2.run(f.overrides, f.outFile, `pair${run.index}`));
    progress.report({ message: `${++n} of ${pairs.runs.length} runs`, increment: 100 / pairs.runs.length });
  }, S2.signal));
  const pa = perfsensitivity.analyzePairs(planned, results, pairs, pr);
  const c2 = perfsvg.withCharts('sensitivity', perfsensitivity.markdown(a, { name: path.basename(R.uri.fsPath) }) + '\n' + perfsensitivity.pairsMarkdown(pa, { percent }), a, 'sensitivity');
  const both = perfcompare.write(path.join(S2.outDir, 'sensitivity'), c2.md, `Sensitivity of ${R.name}`, c2.images);
  common.showMarkdown(both.md);
  vscode.window.showInformationMessage(pa.surprises.length ? `${pa.surprises.length} pair(s) change who gets what it needs in a way the single changes do not show: see "Parameters together".` : 'No pair changes who gets what it needs beyond what the single changes show; the report lists where two together do more or less than their sum.');
}

/** Uncertainty Analysis…: many combinations of the parameters, each drawn from its range. */
async function cmdPerfUncertainty(arg) {
  const R = await perfRunner(arg, 'uncertainty');
  if (!R) return;
  if (!R.cands.length) { vscode.window.showWarningMessage('The performance models of this platform have no numeric parameter set in the platform file.'); return; }
  const state = shared.extContext.workspaceState;
  const last = (state.get('vpStudio.perfUncertainty') || {})[R.name] || {};
  const picked = (c) => (last.params ? last.params.includes(c.param) : c.type !== 'traffic_gen');
  const chosen = await common.pickMany(R.cands.map((c) => ({ label: c.param, description: `${c.value} now`, detail: c.type, picked: picked(c), c })),
    { title: `Uncertainty of ${R.name} (1/3): the parameters that are not certain`, placeHolder: 'All of them are varied together', matchOnDescription: true, matchOnDetail: true });
  if (!chosen || !chosen.length) return;
  const cands = chosen.map((x) => x.c);
  const how = await vscode.window.showInputBox({
    title: `Uncertainty of ${R.name} (2/3): how far off each may be`,
    prompt: 'Percent of its value either way; then, after commas, ranges of their own for some: 20, bus.clock_mhz=800..1200',
    value: last.how || '20',
    validateInput: (v) => {
      try {
        const parts = v.split(',').map((x) => x.trim()).filter(Boolean);
        if (!parts.length || !(Number(parts[0]) > 0 && Number(parts[0]) < 100)) return 'Start with a percentage between 0 and 100';
        perfuncertainty.rangesFor(cands, Number(parts[0]), parts.slice(1).map(perfuncertainty.parseRange));
        return null;
      } catch (e) { return e.message; }
    },
  });
  if (how === undefined) return;
  const count = await vscode.window.showInputBox({ title: `Uncertainty of ${R.name} (3/3): how many combinations to run`, prompt: 'More runs make the shares steadier: 100 is good to about 10 points, 400 to about 5', value: String(last.runs || 100), validateInput: (v) => (Number.isInteger(Number(v)) && Number(v) >= 2 && Number(v) <= 5000 ? null : 'A whole number from 2 to 5000') });
  if (count === undefined) return;
  await state.update('vpStudio.perfUncertainty', Object.assign({}, state.get('vpStudio.perfUncertainty'), { [R.name]: { params: cands.map((c) => c.param), how, runs: Number(count) } }));
  const parts = how.split(',').map((x) => x.trim()).filter(Boolean);
  const planned = perfuncertainty.plan(perfuncertainty.rangesFor(cands, Number(parts[0]), parts.slice(1).map(perfuncertainty.parseRange)).ranges, Number(count), 1);
  const S = await perfRunnerStart(R, '', `Uncertainty (${planned.runs.length} runs)`);
  if (!S) return;
  const results = new Map();
  let done = 0;
  await perfRunnerWork(`Uncertainty of ${R.name}`, (progress) => perfsensitivity.pool(planned.runs, S.jobs, async (run) => {
    const f = perfuncertainty.runFiles(run, S.outDir);
    results.set(run.index, await S.run(f.overrides, f.outFile, `unc${run.index}`));
    done++;
    progress.report({ message: `${done} of ${planned.runs.length} runs`, increment: 100 / planned.runs.length });
  }, S.signal));
  const a = perfuncertainty.analyze(planned, results);
  S.ch.appendLine(perfuncertainty.describe(a));
  shared.perfDir = S.outDir;
  const cu = perfsvg.withCharts('uncertainty', perfuncertainty.markdown(a, { name: path.basename(R.uri.fsPath) }), a, 'uncertainty');
  const files = perfcompare.write(path.join(S.outDir, 'uncertainty'), cu.md, `Uncertainty of ${R.name}`, cu.images);
  fs.writeFileSync(path.join(S.outDir, 'uncertainty.csv'), perfuncertainty.csv(a));
  common.showMarkdown(files.md);
  vscode.window.showInformationMessage(perfuncertainty.describe(a), 'Open the HTML').then((x) => x && vscode.env.openExternal(vscode.Uri.file(files.html)));
}

/** Find the Least That Works…: several parameters where less is cheaper, each taken down as far as the platform still holds. */
async function cmdPerfMinimize(arg) {
  const R = await perfRunner(arg, 'minimum');
  if (!R) return;
  const state = shared.extContext.workspaceState;
  const last = (state.get('vpStudio.perfMinimize') || {})[R.name] || {};
  const able = R.cands.filter((c) => c.value > 0);
  if (!able.length) { vscode.window.showWarningMessage('The performance models of this platform have no numeric parameter set in the platform file.'); return; }
  const chosen = await common.pickMany(able.map((c) => ({ label: c.param, description: `${c.value} now`, detail: c.type, picked: !!(last.params && last.params.includes(c.param)), c })),
    { title: `The least that works in ${R.name} (1/3): the parameters where less is cheaper`, placeHolder: 'A clock, a width, the size of a cache, the pages of a TLB… They are taken down in this order', matchOnDescription: true, matchOnDetail: true });
  if (!chosen || !chosen.length) return;
  const cands = chosen.map((x) => x.c);
  const guess = cands.map((c) => `${c.param}=${Number.isInteger(c.value) ? Math.max(1, Math.floor(c.value / 4)) : c.value / 4}..${c.value}`).join(', ');
  const parse = (v) => {
    const specs = v.split(',').map((x) => x.trim()).filter(Boolean).map(perflimit.parseSpec);
    for (const s of specs) if (!cands.some((c) => c.param === s.param)) throw new Error(`${s.param} is not one of the chosen parameters`);
    if (new Set(specs.map((s) => s.param)).size !== specs.length) throw new Error('a parameter is named twice');
    if (!specs.length) throw new Error('give a range for at least one parameter');
    return specs;
  };
  const text = await vscode.window.showInputBox({
    title: `The least that works in ${R.name} (2/3): how low each may go`,
    prompt: 'MODULE.PARAM=LOW..HIGH, optionally :STEP, separated by commas. Each starts at the platform\'s value (or at HIGH) and is taken down towards LOW.',
    value: last.params && last.text && cands.every((c) => last.params.includes(c.param)) && cands.length === last.params.length ? last.text : guess,
    validateInput: (v) => { try { parse(v); return null; } catch (e) { return e.message; } },
  });
  if (text === undefined) return;
  const also = await vscode.window.showInputBox({
    title: `The least that works in ${R.name} (3/3): also required (optional)`,
    prompt: 'A master with no requirement of its own is not protected. Checks separated by commas: METRIC>=NUMBER or METRIC<=NUMBER, e.g. initiators.cpu.bandwidthMBps>=8000',
    value: last.checks || '',
    validateInput: (v) => { try { v.split(',').map((x) => x.trim()).filter(Boolean).forEach(perflimit.parseCheck); return null; } catch (e) { return e.message; } },
  });
  if (also === undefined) return;
  const specs = parse(text);
  const checks = also.split(',').map((x) => x.trim()).filter(Boolean).map(perflimit.parseCheck);
  const problems = perf.checkSweep({ platform: path.basename(R.uri.fsPath), sweep: specs.map((s) => ({ param: s.param, values: [s.low, s.high] })) }, R.loaded.data);
  if (problems.length) { vscode.window.showErrorMessage(`The least that works: ${problems[0]}`); return; }
  await state.update('vpStudio.perfMinimize', Object.assign({}, state.get('vpStudio.perfMinimize'), { [R.name]: { params: cands.map((c) => c.param), text, checks: also } }));
  const S = await perfRunnerStart(R, '', `The least that works: ${specs.map((s) => s.param).join(', ')}`);
  if (!S) return;
  let n = 0;
  const current = Object.fromEntries(cands.map((c) => [c.param, c.value]));
  const result = await perfRunnerWork(`The least that works in ${R.name}`, (progress) => perfminimize.minimize({
    specs, current, checks, jobs: Math.min(3, S.jobs), signal: S.signal,
    run: (values, tag) => S.run(perf.expandSweep({ sweep: Object.entries(values).map(([param, v]) => ({ param, values: [v] })) })[0].overrides, path.join(S.outDir, `run-${n++}.json`), `min-${tag}`),
    onStep: (st) => { S.ch.appendLine(`round ${st.round}: ${st.param} ${st.from} -> ${st.to} (${st.runs} runs)${st.note ? `; ${st.note}` : ''}`); progress.report({ message: `round ${st.round}: ${st.param} ${st.to}` }); },
  }));
  S.ch.appendLine(result.text);
  shared.perfDir = S.outDir;
  const files = perfcompare.write(path.join(S.outDir, 'minimum'), perfminimize.markdown(result, { name: path.basename(R.uri.fsPath), checks }), `The least that works in ${R.name}`);
  common.showMarkdown(files.md);
  const changed = specs.filter((s) => result.outcome !== 'none' && result.values[s.param] !== result.start[s.param]);
  const act = await vscode.window.showInformationMessage(result.text, ...(changed.length ? ['Set These in the Platform'] : []));
  if (act) {
    for (const s of changed) {
      const sp = perf.splitParam(s.param);
      await platformEdit.editPlatform(R.uri, (t) => params.setParamEdit(t, sp.instance, sp.param, result.values[s.param]));
    }
  }
}

/** Performance History: how a platform's figures moved from run to run, and what changed in it each time. */
async function cmdPerfHistory(arg) {
  const hist = require('../lib/analysis/perfhistory');
  const uri = await platformFiles.pickPlatform(arg);
  if (!uri) return;
  const entries = hist.read(hist.fileFor(uri.fsPath));
  if (!entries.length) { vscode.window.showInformationMessage(`No run of ${path.basename(uri.fsPath)} has been recorded yet. Every Run Performance Experiment adds one${common.cfg().get('perf.history') === false ? ' when "vpStudio.perf.history" is on' : ''}.`); return; }
  const name = path.basename(uri.fsPath, common.SUFFIX);
  const stem = path.join(path.dirname(uri.fsPath), 'perf-results', `${name}.history`);
  const rep = hist.report(entries, { name, prefix: path.basename(stem) });
  const files = perfcompare.write(stem, rep.md, `Performance history of ${name}`, rep.images);
  shared.perfDir = path.dirname(stem);
  await showWritten(files, `${entries.length} runs. History`);
}

/** Compare Two Platforms…: what differs between two platform files, and what that does to the figures. */
async function cmdPerfComparePlatforms(arg) {
  const platformdiff = require('../lib/analysis/platformdiff');
  const RB = await perfRunner(arg, 'compare');
  if (!RB) return;
  const picked = await vscode.window.showOpenDialog({ canSelectMany: false, title: `The platform to compare ${path.basename(RB.uri.fsPath)} with (the one before, or the other option)`,
    defaultUri: vscode.Uri.file(path.dirname(RB.uri.fsPath)), filters: { 'Platforms': ['json'] } });
  if (!picked || !picked.length) return;
  if (picked[0].fsPath === RB.uri.fsPath) { vscode.window.showWarningMessage('That is the same file: choose the other platform.'); return; }
  const RA = await perfRunner(picked[0], 'compare');
  if (!RA) return;
  const names = RA.name === RB.name ? [`${RA.name} (first)`, `${RB.name} (second)`] : [RA.name, RB.name];
  const d = platformdiff.diff(RA.loaded.data, RB.loaded.data, core.modulesOf);
  const SB = await perfRunnerStart(RB, '', `${names[0]} and ${names[1]}`);
  if (!SB) return;
  if (SB.host) throw new Error('two platforms are compared on this machine only: clear "vpStudio.remote.host" for it');
  const stem = path.join(path.dirname(RB.uri.fsPath), 'perf-results', `${perfcompare.slug(RA.name)}-vs-${perfcompare.slug(RB.name)}.platforms`);
  const dir = `${stem}.runs`;
  const [ra, rb] = await perfRunnerWork(`${names[0]} and ${names[1]}`, () => Promise.all([
    perf.runExperiment({ doc: RA.loaded.data, platformFile: RA.uri.fsPath, exe: SB.sim.exePath, cwd: SB.sim.cwd, outFile: path.join(dir, 'a.json'), overrides: [], generateOptions: SB.generateOptions, timeoutMs: perfTimeoutMs(), signal: SB.signal, tag: 'cmp-a', onOutput: undefined }),
    SB.run([], path.join(dir, 'b.json'), 'cmp-b')]));
  if (!ra.stats) throw new Error(`the run of ${names[0]} failed: ${ra.error}`);
  if (!rb.stats) throw new Error(`the run of ${names[1]} failed: ${rb.error}`);
  const cmp = perfcompare.compare(ra.stats, rb.stats, { nameA: names[0], nameB: names[1] });
  const md = perfcompare.compareMarkdown(cmp).replace(/^(# .*\n\n)/, `$1${platformdiff.markdown(d, names)}\n## The figures\n\n`);
  shared.perfDir = path.dirname(stem);
  const files = perfcompare.write(stem, md, `${names[0]} and ${names[1]}`);
  await showWritten(files, `${platformdiff.describe(d, names)} ${cmp.regressions.length ? `${cmp.regressions.join(', ')} ${cmp.regressions.length === 1 ? 'gets what it needs' : 'get what they need'} in ${names[0]} and not in ${names[1]}. ` : ''}Comparison`);
}

/** The study file to run: the argument, the active editor, or one chosen. */
async function pickStudy(arg) {
  const perfstudy = require('../lib/analysis/perfstudy');
  if (arg instanceof vscode.Uri && arg.fsPath.endsWith(perfstudy.SUFFIX)) return arg.fsPath;
  const ed = vscode.window.activeTextEditor;
  if (ed && ed.document.fileName.endsWith(perfstudy.SUFFIX)) { await ed.document.save(); return ed.document.fileName; }
  const found = await vscode.workspace.findFiles(`**/*${perfstudy.SUFFIX}`, '**/node_modules/**', 50);
  if (found.length === 1) return found[0].fsPath;
  if (found.length > 1) {
    const p = await vscode.window.showQuickPick(found.map((u) => ({ label: path.basename(u.fsPath), description: vscode.workspace.asRelativePath(u), file: u.fsPath })), { title: 'Evaluation study to run' });
    return p ? p.file : undefined;
  }
  const picked = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Evaluation study to run', filters: { 'Evaluation studies': ['json'] } });
  return picked && picked.length ? picked[0].fsPath : undefined;
}

/** Run Evaluation Study…: every step of a study file, into one report. */
async function cmdPerfStudy(arg) {
  const perfstudy = require('../lib/analysis/perfstudy');
  const archdoc = require('../lib/generate/archdoc');
  const file = await pickStudy(arg);
  if (!file) return;
  const loaded = perfstudy.load(file);
  const R = await perfRunner(vscode.Uri.file(loaded.platformFile), 'study');
  if (!R) return;
  const S = await perfRunnerStart(R, '', `Evaluation study ${path.basename(file)}`);
  if (!S) return;
  // The study's own folder, by its name: a platform may have several studies.
  const outDir = path.join(path.dirname(file), 'perf-results', path.basename(file, perfstudy.SUFFIX));
  const svgFile = 'architecture.svg';
  const result = await perfRunnerWork(`Evaluation study: ${path.basename(file, perfstudy.SUFFIX)}`, (progress) => perfstudy.run({
    spec: loaded.spec, doc: R.loaded.data, platformFile: loaded.platformFile, studyFile: file, outDir, signal: S.signal, candidates: R.cands, jobs: S.jobs, run: S.run,
    runSweep: async (specFile, dir) => {
      if (S.host) throw new Error('a sweep as a step of a study runs on this machine only; run the sweep by itself for the simulation host');
      const sw = perf.loadSweep(specFile);
      const problems = perf.checkSweep(sw.spec, sw.doc);
      if (problems.length) throw new Error(`${path.basename(specFile)}: ${problems[0]}`);
      return perf.runSweep({ spec: sw.spec, doc: sw.doc, platformFile: sw.platformFile, exe: S.sim.exePath, cwd: S.sim.cwd, outDir: dir, specFile, generateOptions: S.generateOptions, jobs: S.jobs, signal: S.signal, timeoutMs: perfTimeoutMs(), onProgress: undefined });
    },
    architecture: () => {
      const built = archdoc.build(R.loaded.data, catalogUi.analyzeWithCatalog(R.loaded.data), { name: path.basename(loaded.platformFile), svgFile });
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, svgFile), built.svg);
      return { md: built.md.replace(/\nNo performance run of this platform is kept with it[^\n]*\n/, '\n'), images: { [svgFile]: built.svg } };
    },
    onStep: (s) => {
      if (s.state === 'running') progress.report({ message: `step ${s.index + 1} of ${s.total}: ${s.name}` });
      else S.ch.appendLine(`[${s.index + 1}/${s.total}] ${s.name}: ${s.state === 'ok' ? 'ok' : 'DOES NOT HOLD'}; ${s.headline}`);
    },
  }));
  perfcompare.write(path.join(outDir, 'study'), result.markdown, result.title, result.images);
  shared.perfDir = outDir;
  common.showMarkdown(path.join(outDir, 'study.md'));
  const bad = result.steps.filter((s) => !s.ok && !s.optional);
  const say = result.ok ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
  const act = await say(result.ok ? `${result.title}: every required step holds (${result.steps.length} steps).` : `${result.title}: ${bad.length ? `${bad.map((s) => s.name).join(', ')} ${bad.length === 1 ? 'does' : 'do'} not hold` : 'stopped before the end'}.`, 'Open the HTML', 'Reveal the Files');
  if (act === 'Open the HTML') vscode.env.openExternal(vscode.Uri.file(path.join(outDir, 'study.html')));
  else if (act) vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path.join(outDir, 'study.md')));
}

/** New Evaluation Study: a study file for a platform, to edit. */
async function cmdPerfNewStudy(arg) {
  const perfstudy = require('../lib/analysis/perfstudy');
  const uri = await platformFiles.pickPlatform(arg);
  if (!uri) return;
  const loaded = await platformFiles.load(uri);
  if (!loaded) return;
  if (!perf.isPerfPlatform(loaded.data)) { vscode.window.showErrorMessage(`${path.basename(uri.fsPath)} has no performance models (traffic_gen, at_bus, dram_ctrl).`); return; }
  const base = path.basename(uri.fsPath, common.SUFFIX);
  const dir = path.dirname(uri.fsPath);
  let file = path.join(dir, `${base}${perfstudy.SUFFIX}`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `${base}-${n}${perfstudy.SUFFIX}`);
  const sweep = fs.existsSync(path.join(dir, `${base}${perf.SWEEP_SUFFIX}`)) ? `${base}${perf.SWEEP_SUFFIX}` : undefined;
  await fs.promises.writeFile(file, JSON.stringify(perfstudy.template(path.basename(uri.fsPath), sweep), null, 2) + '\n');
  await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
  vscode.window.showInformationMessage('Edit the steps (run, sweep, limit, sensitivity, uncertainty, architecture), then run "VP Studio: Run Evaluation Study…".');
}

/** Run with Recorded Software Traffic…: one master's assumed traffic against what guest software really did. */
async function cmdPerfWithTraffic(arg) {
  const perftraffic = require('../lib/analysis/perftraffic');
  const R = await perfRunner(arg, 'traffic');
  if (!R) return;
  const all = perftraffic.masters(R.loaded.data, core.modulesOf);
  if (!all.length) { vscode.window.showWarningMessage('The platform has no traffic_gen to give the traffic to.'); return; }
  const state = shared.extContext.workspaceState;
  const last = (state.get('vpStudio.perfTraffic') || {})[R.name] || {};
  const picked = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'The traffic: a memory traffic recording of guest software, or a replay file',
    defaultUri: last.file && fs.existsSync(last.file) ? vscode.Uri.file(last.file) : undefined, filters: { 'Recordings and replay files': ['memtraffic', 'csv'] } });
  if (!picked || !picked.length) return;
  const file = picked[0].fsPath;
  const likely = all.find((m) => m.name === last.master) || perftraffic.likelyMaster(all);
  /** @type {any[]} */
  const items = all.map((m) => ({ label: m.name, description: m.rateMBps === null ? 'as fast as it can' : `${m.rateMBps} MB/s`, detail: m.description, m }));
  items.sort((a, b) => (a.m === likely ? -1 : b.m === likely ? 1 : 0));
  /** @type {any} */
  const who = await vscode.window.showQuickPick(items, { title: `Recorded traffic in ${R.name}: the master that stands for the software's processor`, matchOnDescription: true });
  if (!who) return;
  let mips;
  if (/\.memtraffic$/i.test(file)) {
    const v = await vscode.window.showInputBox({ title: 'Recorded traffic: how fast the processor is', prompt: 'Million instructions a second for each CPU: the recording counts time in executed instructions', value: String(last.mips || 1000), validateInput: (x) => (Number(x) > 0 ? null : 'A number above 0') });
    if (v === undefined) return;
    mips = Number(v);
  }
  await state.update('vpStudio.perfTraffic', Object.assign({}, state.get('vpStudio.perfTraffic'), { [R.name]: { file, master: who.m.name, mips } }));
  const prepared = perftraffic.prepare({ file, master: who.m, others: all.filter((m) => m !== who.m), mips });
  const S = await perfRunnerStart(R, '', `Recorded traffic of ${who.m.name}: ${path.basename(file)}`);
  if (!S) return;
  fs.mkdirSync(S.outDir, { recursive: true });
  const replayFile = path.join(S.outDir, `${who.m.name}.replay.csv`);
  fs.writeFileSync(replayFile, prepared.text);
  S.ch.appendLine(`${who.m.name}: ${prepared.figures.lines} accesses, ${prepared.figures.mbps.toFixed(0)} MB/s on average. ${prepared.note}`);
  const [a, b] = await perfRunnerWork(`${R.name}: assumed and recorded traffic`, () => Promise.all([
    S.run([], path.join(S.outDir, 'assumed.json'), 'tr-a'), S.run(perftraffic.overrides(who.m.name, replayFile), path.join(S.outDir, 'recorded.json'), 'tr-b')]));
  if (!a.stats) throw new Error(`the run as it is failed: ${a.error}`);
  if (!b.stats) throw new Error(`the run with the recorded traffic failed: ${b.error}`);
  const cmp = perfcompare.compare(a.stats, b.stats, { nameA: 'assumed', nameB: 'recorded' });
  const got = (stats) => { const g = (stats.initiators || []).find((x) => (x.label || x.name.split('.').pop()) === who.m.name); return g ? g.bandwidthMBps : undefined; };
  const md = perfcompare.compareMarkdown(cmp).replace(/^# .*\n/, `# ${path.basename(R.uri.fsPath)}: assumed and recorded traffic of ${who.m.name}\n\n${perftraffic.preface(who.m, prepared, file, { assumed: got(a.stats), recorded: got(b.stats) })}`);
  shared.perfDir = S.outDir;
  const files = perfcompare.write(path.join(S.outDir, 'traffic'), md, `Assumed and recorded traffic of ${who.m.name}`);
  common.showMarkdown(files.md);
  const act = await vscode.window.showInformationMessage(cmp.regressions.length
    ? `With the recorded traffic ${cmp.regressions.join(', ')} no longer ${cmp.regressions.length === 1 ? 'gets what it needs' : 'get what they need'}.`
    : `With the recorded traffic every master that got what it needs still does. ${cmp.highlights[0] || 'Nothing changed by more than 2%.'}`, 'Open the Run with the Recorded Traffic');
  if (act) await cmdPerfOpen(vscode.Uri.file(path.join(S.outDir, 'recorded.json')));
}

/** New Performance Platform from a Table…: a CSV of masters, buses and memories becomes a platform file. */
async function cmdPerfFromTable(arg) {
  const perftable = require('../lib/generate/perftable');
  let file = arg instanceof vscode.Uri ? arg.fsPath : undefined;
  if (!file) {
    const how = await vscode.window.showQuickPick([
      { label: '$(table) Choose a table…', description: 'CSV, or tab-separated as copied from a spreadsheet', id: 'pick' },
      { label: '$(new-file) Start with an example table', description: 'three masters, a bus and a DDR channel, with the columns most used', id: 'new' },
    ], { title: 'New performance platform from a table' });
    if (!how) return;
    if (how.id === 'new') {
      const folder = (vscode.workspace.workspaceFolders || [])[0];
      const to = await vscode.window.showSaveDialog({ title: 'Where to keep the table', defaultUri: vscode.Uri.file(path.join(folder ? folder.uri.fsPath : os.homedir(), 'soc.table.csv')), filters: { 'Tables': ['csv'] } });
      if (!to) return;
      await fs.promises.writeFile(to.fsPath, perftable.template());
      await vscode.window.showTextDocument(to, { preview: false });
      vscode.window.showInformationMessage('Fill in the table (a spreadsheet opens it too), save it, and run "New Performance Platform from a Table…" on it.');
      return;
    }
    const picked = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'The table of masters, buses and memories', filters: { 'Tables': ['csv', 'tsv', 'txt'] } });
    if (!picked || !picked.length) return;
    file = picked[0].fsPath;
  }
  const out = file.replace(/(\.table)?\.[A-Za-z0-9]+$/, '') + common.SUFFIX;
  let made;
  try {
    made = perftable.fromTable(await fs.promises.readFile(file, 'utf8'), { name: path.basename(out, common.SUFFIX), source: path.basename(file) });
  } catch (e) {
    const lines = String(e.message).split('\n');
    const ch = common.outputChannel();
    ch.appendLine(`\n=== ${path.basename(file)}: the table cannot be made into a platform`);
    for (const l of lines) ch.appendLine(l);
    vscode.window.showErrorMessage(`${path.basename(file)}: ${lines[0]}${lines.length > 1 ? ` (and ${lines.length - 1} more)` : ''}`, 'Show All').then((x) => x && ch.show(true));
    return;
  }
  if (fs.existsSync(out)) {
    const go = await vscode.window.showWarningMessage(`${path.basename(out)} exists. Replace it with the platform of ${path.basename(file)}? Changes made in the platform file itself are lost.`, { modal: true }, 'Replace');
    if (!go) return;
  }
  await fs.promises.writeFile(out, JSON.stringify(made.doc, null, 2) + '\n');
  const uri = vscode.Uri.file(out);
  await vscode.window.showTextDocument(uri, { preview: false });
  const problems = catalogUi.analyzeWithCatalog(made.doc).problems;
  const errors = problems.filter((p) => p.severity === 'error').length;
  const act = await vscode.window.showInformationMessage(`${path.basename(out)}: ${Object.keys(made.doc.modules).length - 1} modules from ${path.basename(file)}${errors ? `, ${errors} error(s): see the Problems panel` : problems.length ? `, ${problems.length} warning(s)` : ', no problems'}.${made.notes.length ? ` ${made.notes.join(' ')}` : ''}`, 'Show Platform View', 'Run It');
  if (act === 'Show Platform View') vscode.commands.executeCommand('vpStudio.showPlatform', uri);
  else if (act === 'Run It') cmdPerfRun(uri);
}

/** Export Performance Platform as a Table: the platform's masters, buses and memories as a CSV to edit in a spreadsheet. */
async function cmdPerfToTable(arg) {
  const perftable = require('../lib/generate/perftable');
  const uri = await platformFiles.pickPlatform(arg);
  if (!uri) return;
  const loaded = await platformFiles.load(uri);
  if (!loaded) return;
  const t = perftable.toTable(loaded.data, core.modulesOf);
  if (!t.rows) { vscode.window.showWarningMessage(`${path.basename(uri.fsPath)} has no performance models (traffic_gen, at_bus, dram_ctrl) to write as a table.`); return; }
  const out = uri.fsPath.replace(/\.platform\.json$/, '') + '.table.csv';
  await fs.promises.writeFile(out, t.text);
  await vscode.window.showTextDocument(vscode.Uri.file(out), { preview: false });
  vscode.window.showInformationMessage(`${path.basename(out)}: ${t.rows} rows${t.left.length ? `; not in it (other kinds of modules): ${t.left.join(', ')}` : ''}. Change it (a spreadsheet opens it too) and make the platform again with "New Performance Platform from a Table…".`);
}

/** A sweep file or an evaluation study. */
const isPerfFile = (textDoc) => !!(textDoc && textDoc.uri && textDoc.uri.scheme === 'file' && require('../lib/analysis/perffiles').kindOf(textDoc.fileName));

/** The Problems panel for a sweep file or a study: names that its platform does not have, files that are not there. */
function refreshPerfFileDiagnostics(textDoc) {
  if (!isPerfFile(textDoc)) return;
  const perffiles = require('../lib/analysis/perffiles');
  const text = textDoc.getText();
  let found;
  try { found = perffiles.problems(textDoc.fileName, text, { catalog: catalogUi.catalog() }); } catch (e) { found = [{ message: e.message, severity: 'error', find: undefined }]; }
  shared.diagnostics.set(textDoc.uri, found.map((p) => {
    const at = perffiles.locate(text, p.find);
    const d = new vscode.Diagnostic(new vscode.Range(at.line, at.start, at.line, at.end), p.message, p.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error);
    d.source = 'VP Studio';
    return d;
  }));
}

const guarded = (fn, what) => (arg) => fn(arg).catch((e) => { shared.perfAbort = undefined; vscode.window.showErrorMessage(`${what}: ${e.message}`); });
exports.cmdPerfSaveBaseline = guarded(cmdPerfSaveBaseline, 'Performance baseline');
exports.cmdPerfCalibrate = guarded(cmdPerfCalibrate, 'Calibrate');
exports.cmdPerfSensitivity = guarded(cmdPerfSensitivity, 'Sensitivity');
exports.cmdPerfHistory = guarded(cmdPerfHistory, 'Performance history');
exports.isPerfFile = isPerfFile;
exports.refreshPerfFileDiagnostics = refreshPerfFileDiagnostics;
exports.cmdPerfComparePlatforms = guarded(cmdPerfComparePlatforms, 'Compare two platforms');
exports.cmdPerfStudy = guarded(cmdPerfStudy, 'Evaluation study');
exports.cmdPerfNewStudy = guarded(cmdPerfNewStudy, 'Evaluation study');
exports.cmdPerfWithTraffic = guarded(cmdPerfWithTraffic, 'Recorded traffic');
exports.cmdPerfFromTable = guarded(cmdPerfFromTable, 'Platform from a table');
exports.cmdPerfToTable = guarded(cmdPerfToTable, 'Table of the platform');
exports.cmdPerfUncertainty = guarded(cmdPerfUncertainty, 'Uncertainty');
exports.cmdPerfMinimize = guarded(cmdPerfMinimize, 'The least that works');
exports.cmdPerfFindLimit = (arg) => cmdPerfFindLimit(arg).catch((e) => { shared.perfAbort = undefined; vscode.window.showErrorMessage(`Find a limit: ${e.message}`); });
exports.cmdPerfCompare = () => cmdPerfCompare().catch((e) => vscode.window.showErrorMessage(`Performance: ${e.message}`));
exports.cmdPerfReport = () => cmdPerfReport().catch((e) => vscode.window.showErrorMessage(`Performance: ${e.message}`));
exports.cmdPerfRun = cmdPerfRun;
exports.cmdPerfSweep = cmdPerfSweep;
exports.cmdPerfNewSweep = cmdPerfNewSweep;
exports.cmdPerfOpen = cmdPerfOpen;

'use strict';
// Virtual Screen: the frame buffer of the running platform ("screen" in the platform file), read from the guest's
// memory through the sim agent and drawn in a panel; Save PNG writes what it shows.
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const screen = require('../lib/sim/screen');
const screenview = require('../lib/webview/screenview');
const shared = require('./shared');
const common = require('./common');

let view;
let timer;
let busy = false;
let rate = 500;
let last = null;      // { s, rgba, hash, at }
let frames = 0;

function cmdShowScreen() {
  if (view) { view.reveal(undefined, false); return; }
  const name = shared.runningPlatform ? path.basename(shared.runningPlatform.fsPath, common.SUFFIX) : 'simulation';
  view = vscode.window.createWebviewPanel('vpStudio.screen', `Screen: ${name}`,
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, { enableScripts: true, retainContextWhenHidden: true });
  view.webview.html = screenview.render(crypto.randomBytes(16).toString('hex'), view.webview.cspSource, `Virtual Screen: ${name}`);
  view.onDidDispose(() => { view = undefined; clearTimeout(timer); timer = undefined; });
  view.webview.onDidReceiveMessage((m) => handle(m).catch((e) => vscode.window.showErrorMessage(`Virtual Screen: ${e.message}`)));
  schedule(0);
}

function schedule(ms) {
  clearTimeout(timer);
  if (!view) return;
  timer = setTimeout(async () => {
    if (view && view.visible) await refresh(false).catch(() => {});
    if (rate > 0) schedule(rate);
  }, ms);
}

async function handle(m) {
  if (m.type === 'ready' || m.type === 'read') { last = m.type === 'ready' ? null : last; await refresh(true); if (rate > 0) schedule(rate); return; }
  if (m.type === 'rate') { rate = Number(m.ms) || 0; schedule(rate || 1e9); if (!rate) clearTimeout(timer); return; }
  if (m.type === 'save') return cmdSave();
}

function simulationStopped() {
  if (view) refresh(true).catch(() => {});
}

async function refresh(force) {
  if (!view || busy) return;
  const post = (m) => view && view.webview.postMessage(m);
  const idle = (stateText, problem) => post({ type: 'state', connected: false, state: 'idle', stateText, problem, info: last ? 'The picture is the last one read.' : '' });
  if (!shared.agent || !shared.runningDoc) { idle('Waiting for the simulation', last ? '' : 'Start a simulation (VP Studio: Start Simulation) of a platform with a "screen" to see what its software draws.'); return; }
  let s;
  try { s = screen.screenOf(shared.runningDoc); } catch (e) { idle('No screen', e.message); return; }
  if (!s) { idle('No screen', 'The running platform has no "screen". Add one to the platform file: "screen": { "address": "0x…", "width": 800, "height": 600, "format": "x8r8g8b8" }.'); return; }
  if (!(shared.agentMethods || []).includes('mem.read')) { idle('No screen', 'This sim agent cannot read memory (that needs agent 0.6.0).'); return; }
  busy = true;
  try {
    const t0 = Date.now();
    const mem = await screen.grab(s, (method, params) => shared.agent.request(method, params, { timeoutMs: 10000 }));
    const hash = crypto.createHash('sha1').update(mem).digest('hex');
    const took = Date.now() - t0;
    const what = `${s.width} × ${s.height}, ${s.format}, at ${screen.hex(s.address)}: read from the guest's memory.`;
    const info = `Read in ${took} ms${rate > 0 && took > rate ? '; that is slower than the refresh asked for' : ''}. ${frames} frame${frames === 1 ? '' : 's'} differed from the one before.`;
    const state = { connected: true, state: 'live', stateText: 'Running', what, info };
    if (!force && last && last.hash === hash) { post(Object.assign({ type: 'state' }, state)); return; }
    if (last && last.hash !== hash) frames++;
    const rgba = screen.toRgba(s, mem);
    last = { s, rgba, hash };
    post(Object.assign({ type: 'frame', width: s.width, height: s.height, rgba: rgba.toString('base64') }, state));
  } catch (e) {
    post({ type: 'state', connected: true, state: 'idle', stateText: 'Could not read', problem: `The screen's memory could not be read: ${e.message}`, info: '' });
  } finally {
    busy = false;
  }
}

async function cmdSave() {
  if (!last) { vscode.window.showWarningMessage('There is no picture yet.'); return; }
  const folder = shared.runningPlatform ? path.dirname(shared.runningPlatform.fsPath) : ((vscode.workspace.workspaceFolders || [])[0] || {}).uri && vscode.workspace.workspaceFolders[0].uri.fsPath;
  const name = shared.runningPlatform ? path.basename(shared.runningPlatform.fsPath, common.SUFFIX) : 'screen';
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(folder || '.', 'traces', `${name}-${stamp}.png`)), filters: { PNG: ['png'] }, title: 'Save the screen as a picture' });
  if (!uri) return;
  await fs.promises.mkdir(path.dirname(uri.fsPath), { recursive: true });
  await fs.promises.writeFile(uri.fsPath, screen.png(last.rgba, last.s.width, last.s.height));
  vscode.window.showInformationMessage(`Saved ${vscode.workspace.asRelativePath(uri)} (${last.s.width} × ${last.s.height}).`);
}

exports.cmdShowScreen = cmdShowScreen;
exports.simulationStopped = simulationStopped;

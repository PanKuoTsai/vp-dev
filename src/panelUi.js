'use strict';
// Virtual Panel: the lights, buttons and switches of the running platform's
// panel_io modules. The levels are CCI parameters of those modules, read and
// written through the sim agent a few times a second while the panel shows.
const vscode = require('vscode');
const path = require('path');
const crypto = require('crypto');
const panelLib = require('../lib/sim/panel');
const simagent = require('../lib/sim/simagent');
const panelview = require('../lib/webview/panelview');
const shared = require('./shared');
const common = require('./common');

const PERIOD_MS = 150;
let view;
let timer;
let busy = false;
let known = [];              // panelLib.panels of the running platform
const drive = new Map();     // panel name -> the drive value VP Studio last wrote
let failed = '';
let lookedAt;                // the platform document `known` was made from

const number = (r) => panelLib.bits(r && (r.value !== undefined ? r.value : r.valueJson));

function cmdShowPanel() {
  if (view) { view.reveal(undefined, false); return; }
  const name = shared.runningPlatform ? path.basename(shared.runningPlatform.fsPath, common.SUFFIX) : 'simulation';
  view = vscode.window.createWebviewPanel('vpStudio.panel', `Panel: ${name}`,
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, { enableScripts: true, retainContextWhenHidden: true });
  view.webview.html = panelview.render(crypto.randomBytes(16).toString('hex'), view.webview.cspSource, `Virtual Panel: ${name}`);
  view.onDidDispose(() => { view = undefined; clearInterval(timer); timer = undefined; });
  view.webview.onDidReceiveMessage((m) => handle(m).catch((e) => vscode.window.showErrorMessage(`Virtual Panel: ${e.message}`)));
  timer = setInterval(() => { if (view && view.visible) refresh().catch(() => {}); }, PERIOD_MS);
}

/** A simulation started (or its agent connected): the panels of its platform, and the levels they start with. */
async function platformStarted() {
  drive.clear();
  failed = '';
  lookedAt = shared.runningDoc;
  try { known = shared.runningDoc ? panelLib.panels(shared.runningDoc) : []; } catch (e) { known = []; }
  if (!shared.agent) return;
  for (const p of known) {
    try {
      // What the simulation drives now (a platform may set drive itself), with active-low controls released.
      let d = number(await shared.agent.request('cci.getParam', { name: panelLib.param(p, 'drive') }));
      const want = p.controls.reduce((v, c) => (c.activeLow ? panelLib.driveWith(v, c, false) : v), d);
      if (want !== d) { await shared.agent.request('cci.setParam', { name: panelLib.param(p, 'drive'), value: want }); d = want; }
      drive.set(p.name, d);
    } catch (e) { failed = e.message; }
  }
}

function simulationStopped() {
  known = [];
  lookedAt = undefined;
  drive.clear();
  if (view) refresh().catch(() => {});
}

async function refresh() {
  if (!view || busy) return;
  const post = (m) => view && view.webview.postMessage(Object.assign({ type: 'panel' }, m));
  if (!shared.agent || !shared.runningDoc) { post({ panels: [], connected: false, state: 'idle', stateText: 'Waiting for the simulation', problem: 'Start a simulation (VP Studio: Start Simulation) of a platform with a panel_io module to see its panel.' }); return; }
  if (lookedAt !== shared.runningDoc) await platformStarted();
  if (!known.length) { post({ panels: [], connected: true, state: 'idle', stateText: 'No panel', problem: `The running platform has no module of type ${panelLib.TYPE}. Add one (Add module…), bind its in_N ports to the signals to show and its out_N ports to the signals to drive.` }); return; }
  busy = true;
  try {
    const out = [];
    let problem = failed;
    for (const p of known) {
      let levels = 0;
      let edges = 0;
      try {
        levels = number(await shared.agent.request('cci.getParam', { name: panelLib.param(p, 'levels') }, { timeoutMs: 5000 }));
        edges = number(await shared.agent.request('cci.getParam', { name: panelLib.param(p, 'edges') }, { timeoutMs: 5000 }));
        // Seen: the panel starts over for these lines.
        if (edges) shared.agent.request('cci.setParam', { name: panelLib.param(p, 'edges'), value: edges }).catch(() => {});
      } catch (e) {
        problem = /not found|unknown|no such/i.test(e.message) ? `${p.name}: this QBox has no ${panelLib.TYPE} parameters to read (${e.message}). Rebuild QBox from the VP Studio branch ("VP Studio: Build QBox").` : `${p.name}: ${e.message}`;
      }
      const lights = panelLib.shown(p, levels, edges);
      const on = panelLib.driven(p, drive.get(p.name) || 0);
      out.push({
        name: p.name,
        lights: p.lights.map((l, i) => ({ name: l.name, color: l.color, description: l.description, peer: l.peer, on: lights[i].on, blinked: lights[i].blinked })),
        controls: p.controls.map((c, i) => ({ name: c.name, kind: c.kind, description: c.description, peer: c.peer, on: on[i].on })),
      });
    }
    const s = shared.agentStatus || {};
    const running = s.state === 'running';
    post({ panels: out, connected: true, problem, state: running ? 'running' : 'idle',
      stateText: running ? `Running${s.time ? `, ${simagent.formatTime(s.time.seconds)}` : ''}` : s.state ? `${s.state[0].toUpperCase()}${s.state.slice(1)}${s.time ? ` at ${simagent.formatTime(s.time.seconds)}` : ''}` : 'Connected' });
  } finally { busy = false; }
}

async function handle(m) {
  if (!m) return;
  if (m.type === 'ready') { await refresh(); return; }
  if (m.type !== 'set' || !shared.agent) return;
  const p = known.find((x) => x.name === m.panel);
  const c = p && p.controls.find((x) => x.name === m.control);
  if (!c) return;
  const next = panelLib.driveWith(drive.get(p.name) || 0, c, !!m.on);
  drive.set(p.name, next);
  await shared.agent.request('cci.setParam', { name: panelLib.param(p, 'drive'), value: next });
}

exports.cmdShowPanel = cmdShowPanel;
exports.platformStarted = platformStarted;
exports.simulationStopped = simulationStopped;

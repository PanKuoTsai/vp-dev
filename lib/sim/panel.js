'use strict';
// The virtual panel: lights that show signals of the running platform and
// buttons and switches that drive them. In the platform it is a module of type
// panel_io (a QBox component of the VP Studio branch): in_N are the signals it
// shows, out_N the ones it drives; its "panel" section names them. The levels
// are read and written as CCI parameters of that module through the sim agent
// (levels, edges, drive). Here: what a platform's panels are, the checks of
// the "panel" section, and the arithmetic on the parameter values.
// No VS Code dependency.

const core = require('../platform/core');

const TYPE = 'panel_io';
const COLORS = ['green', 'red', 'yellow', 'blue', 'white'];
const KINDS = ['button', 'switch'];
/** The parameters travel as JSON numbers: the lines beyond bit 52 would not arrive whole. */
const MOST = 52;

const isPanel = (mod) => !!mod && mod.type === TYPE;

/** "in_3" -> { input: true, index: 3 }; null for another name. */
function portOf(name) {
  const m = /^(in|out)_(\d+)$/.exec(String(name || ''));
  return m ? { input: m[1] === 'in', index: Number(m[2]) } : null;
}

/** What a port of the panel is bound to (either end may declare it): "gpio0.gpio_out_3", or ''. */
function peerOf(analysis, name, port) {
  for (const c of analysis.connections) {
    if (c.to === name && c.toPort === port) return `${c.from}.${c.fromPort}`;
    if (c.from === name && c.fromPort === port) return `${c.to}.${c.toPort}`;
  }
  return '';
}

const countOf = (inst, key) => {
  const v = inst.params && inst.params[key];
  const n = v === undefined ? 8 : Number(v);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, 64) : 8;
};

/**
 * The panels of a platform: [{ name (the instance), inputs, outputs,
 * lights: [{ name, port, bit, color, activeLow, description, peer }],
 * controls: [{ name, port, bit, kind, activeLow, description, peer }] }].
 * Without a "panel" section every bound in_N is a light and every bound out_N
 * a switch, named after what it is bound to.
 */
function panels(doc) {
  const a = core.analyze(doc);
  const out = [];
  for (const inst of a.instances) {
    if (inst.type !== TYPE) continue;
    const desc = inst.mod && inst.mod.panel;
    const p = { name: inst.name, inputs: countOf(inst, 'inputs'), outputs: countOf(inst, 'outputs'), lights: [], controls: [] };
    const item = (x, input) => {
      const port = portOf(x.port);
      if (!port || port.input !== input || port.index >= (input ? p.inputs : p.outputs) || port.index > MOST) return null;
      const peer = peerOf(a, inst.name, x.port);
      return { name: x.name || peer || x.port, port: x.port, bit: port.index, activeLow: x.activeLow === true, description: x.description || '', peer };
    };
    if (desc) {
      for (const x of desc.lights || []) { const it = item(x, true); if (it) p.lights.push(Object.assign(it, { color: COLORS.includes(x.color) ? x.color : 'green' })); }
      for (const x of desc.controls || []) { const it = item(x, false); if (it) p.controls.push(Object.assign(it, { kind: KINDS.includes(x.kind) ? x.kind : 'switch' })); }
    } else {
      for (let i = 0; i < p.inputs; i++) { const it = item({ port: `in_${i}` }, true); if (it && it.peer) p.lights.push(Object.assign(it, { color: 'green' })); }
      for (let i = 0; i < p.outputs; i++) { const it = item({ port: `out_${i}` }, false); if (it && it.peer) p.controls.push(Object.assign(it, { kind: 'switch' })); }
    }
    out.push(p);
  }
  return out;
}

/** Problems of the "panel" sections: [{ severity, message, module }]. a: { instances, connections } (core.analyze calls it). */
function check(a) {
  const out = [];
  for (const inst of a.instances) {
    const desc = inst.mod && inst.mod.panel;
    if (!desc) continue;
    const add = (severity, message) => out.push({ severity, message: `${inst.name}: ${message}`, module: inst.base || inst.name });
    if (inst.type !== TYPE) { add('warning', `"panel" is for a module of type ${TYPE}; here it does nothing`); continue; }
    const names = new Set();
    const ports = new Set();
    const each = (list, input, what) => {
      for (const x of list || []) {
        const port = portOf(x.port);
        const limit = countOf(inst, input ? 'inputs' : 'outputs');
        if (!port || port.input !== input) add('error', `${what} ${JSON.stringify(x.name || '')}: port ${JSON.stringify(x.port)} is not ${input ? 'in_N' : 'out_N'}`);
        else if (port.index >= limit) add('error', `${what} ${JSON.stringify(x.name || x.port)}: ${x.port} is beyond the panel's ${limit} ${input ? 'inputs' : 'outputs'} (set its ${input ? 'inputs' : 'outputs'} parameter)`);
        else if (port.index > MOST) add('error', `${what} ${JSON.stringify(x.name || x.port)}: the panel shows the lines up to ${input ? 'in' : 'out'}_${MOST}`);
        else if (!peerOf(a, inst.name, x.port)) add('warning', `${what} ${JSON.stringify(x.name || x.port)}: ${x.port} is not connected to anything`);
        if (x.name && names.has(x.name)) add('warning', `two items are named ${JSON.stringify(x.name)}`);
        if (x.name) names.add(x.name);
        if (port && ports.has(x.port)) add('warning', `${x.port} is listed twice`);
        ports.add(x.port);
      }
    };
    each(desc.lights, true, 'light');
    each(desc.controls, false, 'control');
  }
  return out;
}

/** A parameter value of the agent as a number (the lines are its bits). */
function bits(value) {
  const n = typeof value === 'string' ? Number(value) : value;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}
const bit = (value, i) => Math.floor(value / 2 ** i) % 2 === 1;

/**
 * What the lights show: [{ name, on, blinked }]. levels and edges are the
 * panel's parameters; a light whose line changed since the last look and is
 * back where it was has blinked.
 */
function shown(panel, levels, edges = 0) {
  const l = bits(levels);
  const e = bits(edges);
  return panel.lights.map((x) => ({ name: x.name, on: bit(l, x.bit) !== x.activeLow, blinked: bit(e, x.bit) }));
}

/** The drive value with one control on or off (on: as the person sees it; an active-low line gets the opposite level). */
function driveWith(drive, control, on) {
  const d = bits(drive);
  const level = !!on !== control.activeLow;
  const has = bit(d, control.bit);
  return has === level ? d : d + (level ? 1 : -1) * 2 ** control.bit;
}

/** The drive value a panel starts with: every active-low control released (its line high). */
function initialDrive(panel) {
  return panel.controls.reduce((d, c) => driveWith(d, c, false), 0);
}

/** Which controls are on, from the drive value: [{ name, on }]. */
function driven(panel, drive) {
  const d = bits(drive);
  return panel.controls.map((c) => ({ name: c.name, on: bit(d, c.bit) !== c.activeLow }));
}

const param = (panel, name) => `platform.${panel.name}.${name}`;

module.exports = { TYPE, COLORS, KINDS, MOST, isPanel, portOf, panels, check, shown, driveWith, initialDrive, driven, param, bits };

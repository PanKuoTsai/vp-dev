const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
const post = (m) => { if (vscode) vscode.postMessage(m); };
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
let shape = '';       // which panels, lights and controls the page shows now
const lamps = new Map();     // "panel|light" -> { lamp, level }
const controls = new Map();  // "panel|control" -> button
let enabled = false;

function item(name, peer, description) {
  const box = el('div', 'item');
  if (description) box.title = description;
  box.append(el('div', 'name', name));
  if (peer && peer !== name) box.append(el('div', 'peer', peer));
  return box;
}

function build(panels) {
  const root = $('panels');
  root.textContent = '';
  lamps.clear();
  controls.clear();
  for (const p of panels) {
    const board = el('section', 'board');
    board.setAttribute('aria-label', p.name);
    board.append(el('h2', '', p.name));
    if (p.lights.length) {
      board.append(el('h3', '', 'Lights'));
      const row = el('div', 'row');
      for (const l of p.lights) {
        const box = item(l.name, l.peer, l.description);
        const lamp = el('div', 'lamp ' + l.color);
        lamp.setAttribute('role', 'img');
        const level = el('div', 'level', 'off');
        box.prepend(lamp);
        box.append(level);
        row.append(box);
        lamps.set(p.name + '|' + l.name, { lamp, level, name: l.name });
      }
      board.append(row);
    }
    if (p.controls.length) {
      board.append(el('h3', '', 'Controls'));
      const row = el('div', 'row');
      for (const c of p.controls) {
        const box = item(c.name, c.peer, c.description);
        const b = el('button', 'ctl ' + c.kind, c.kind === 'button' ? 'Press' : 'Off');
        b.setAttribute('aria-pressed', 'false');
        b.setAttribute('aria-label', c.name + (c.kind === 'button' ? ' (button: on while held)' : ' (switch)'));
        const set = (on) => { if (!enabled || (b.getAttribute('aria-pressed') === 'true') === on) return; show(b, c.kind, on); post({ type: 'set', panel: p.name, control: c.name, on }); };
        if (c.kind === 'button') {
          b.addEventListener('pointerdown', (e) => { try { b.setPointerCapture(e.pointerId); } catch (err) { /* no such pointer: the release still comes as pointerup */ } set(true); });
          for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, () => set(false));
          b.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); set(true); } });
          b.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); set(false); } });
          b.addEventListener('blur', () => set(false));
        } else {
          b.addEventListener('click', () => set(b.getAttribute('aria-pressed') !== 'true'));
        }
        box.prepend(b);
        row.append(box);
        controls.set(p.name + '|' + c.name, { button: b, kind: c.kind });
      }
      board.append(row);
    }
    if (!p.lights.length && !p.controls.length) board.append(el('p', 'empty', 'Nothing is connected to this panel: bind its in_N and out_N ports in the platform.'));
    root.append(board);
  }
}

function show(button, kind, on) {
  button.setAttribute('aria-pressed', on ? 'true' : 'false');
  if (kind === 'switch') button.textContent = on ? 'On' : 'Off';
}

function update(m) {
  const warn = $('warn');
  warn.hidden = !m.problem;
  warn.textContent = m.problem || '';
  const st = $('pstate');
  st.className = 'status ' + (m.state === 'running' ? 'live' : 'idle');
  $('pstate-t').textContent = m.stateText || '';
  enabled = !!m.connected;
  const panels = m.panels || [];
  const now = JSON.stringify(panels.map((p) => [p.name, p.lights.map((l) => [l.name, l.color, l.peer]), p.controls.map((c) => [c.name, c.kind, c.peer])]));
  if (now !== shape) { shape = now; build(panels); }
  for (const p of panels) {
    for (const l of p.lights) {
      const x = lamps.get(p.name + '|' + l.name);
      if (!x) continue;
      x.lamp.classList.toggle('on', !!l.on);
      // It changed and came back between two looks: show that it did.
      x.lamp.classList.toggle('blink', !!l.blinked && !l.on);
      x.lamp.setAttribute('aria-label', l.name + (l.on ? ': on' : ': off'));
      x.level.textContent = l.on ? 'on' : l.blinked ? 'blinked' : 'off';
    }
    for (const c of p.controls) {
      const x = controls.get(p.name + '|' + c.name);
      if (!x) continue;
      x.button.disabled = !enabled;
      if (x.kind === 'switch' || !enabled) show(x.button, x.kind, !!c.on && enabled);
    }
  }
}

window.addEventListener('message', (e) => { if (e.data && e.data.type === 'panel') update(e.data); });
post({ type: 'ready' });

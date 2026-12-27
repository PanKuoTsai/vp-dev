const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
const post = (m) => { if (vscode) vscode.postMessage(m); };
const $ = (id) => document.getElementById(id);
const canvas = $('screen');
const ctx = canvas.getContext('2d');
let shown = false;

function bytes(b64) {
  const s = atob(b64);
  const out = new Uint8ClampedArray(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

window.addEventListener('message', (e) => {
  const m = e.data;
  if (!m) return;
  if (m.type === 'frame') {
    if (canvas.width !== m.width || canvas.height !== m.height) { canvas.width = m.width; canvas.height = m.height; }
    ctx.putImageData(new ImageData(bytes(m.rgba), m.width, m.height), 0, 0);
    shown = true;
  }
  if (m.type === 'frame' || m.type === 'state') {
    const warn = $('warn');
    warn.hidden = !m.problem;
    warn.textContent = m.problem || '';
    const st = $('sstate');
    st.className = 'status ' + (m.state || 'idle');
    $('sstate-t').textContent = m.stateText || '';
    if (m.what) $('what').textContent = m.what;
    $('info').textContent = m.info || '';
    $('save').disabled = !shown;
    $('now').disabled = !m.connected;
  }
});
$('rate').addEventListener('change', () => post({ type: 'rate', ms: Number($('rate').value) }));
$('now').addEventListener('click', () => post({ type: 'read' }));
$('save').addEventListener('click', () => post({ type: 'save' }));
$('save').disabled = true;
post({ type: 'ready' });

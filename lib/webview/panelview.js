'use strict';
// HTML of the Virtual Panel. The extension posts {type: 'panel', panels: [...]}
// with the lights and controls of every panel_io of the running platform and
// their levels (lib/sim/panel.js); the page sends back {type: 'set', panel,
// control, on} when a button is held or a switch is flipped.
// No VS Code dependency.

const { css, ICON, esc } = require('./webtheme');
const media = require('./media');

function render(nonce, cspSource, title) {
  const [name, platform] = String(title).split(/:\s*/, 2);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style nonce="${nonce}">
${css}
${media.read('panel.css')}
</style></head><body>
<div class="app">
<header class="head">
  <div class="ident">${ICON.pulse}<div class="ident-text">
    <div class="title-row"><h1>${esc(name)}</h1>${platform ? `<span class="tag mono">${esc(platform)}</span>` : ''}<span id="pstate" class="status idle" aria-live="polite"><span class="dot"></span><span id="pstate-t">Waiting for the simulation</span></span></div>
    <p class="desc">Signals of the running platform as lights, and buttons and switches that drive them. A button is on while it is held; a switch stays where it is put.</p>
  </div></div>
</header>
<div class="content">
  <p class="banner warn" id="warn" role="alert" hidden></p>
  <div id="panels"></div>
</div>
</div>
<script nonce="${nonce}">
${media.read('panel.js')}
</script></body></html>`;
}

module.exports = { render };

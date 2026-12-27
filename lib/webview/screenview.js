'use strict';
// HTML of the Virtual Screen. The extension posts {type: 'frame', width, height, rgba (base64), text} with the frame
// buffer of the running platform (lib/sim/screen.js), or {type: 'state', ...} when there is none to show; the page
// sends {type: 'rate', ms}, {type: 'save'} and {type: 'ready'}.
// No VS Code dependency.

const { css, ICON, esc } = require('./webtheme');
const media = require('./media');

function render(nonce, cspSource, title) {
  const [name, platform] = String(title).split(/:\s*/, 2);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src data:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style nonce="${nonce}">
${css}
${media.read('screen.css')}
</style></head><body>
<div class="app">
<header class="head">
  <div class="ident">${ICON.pulse}<div class="ident-text">
    <div class="title-row"><h1>${esc(name)}</h1>${platform ? `<span class="tag mono">${esc(platform)}</span>` : ''}<span id="sstate" class="status idle" aria-live="polite"><span class="dot"></span><span id="sstate-t">Waiting for the simulation</span></span></div>
    <p class="desc" id="what">The frame buffer the platform's "screen" names, read from the guest's memory.</p>
  </div></div>
  <div class="actions">
    <label>Refresh <select id="rate" aria-label="How often the screen is read">
      <option value="250">4 times a second</option><option value="500" selected>twice a second</option><option value="1000">every second</option><option value="3000">every 3 seconds</option><option value="0">only when asked</option>
    </select></label>
    <button id="now" type="button">Read Now</button>
    <button id="save" type="button" class="tinted">Save PNG…</button>
  </div>
</header>
<div class="content">
  <p class="banner warn" id="warn" role="alert" hidden></p>
  <div class="frame"><canvas id="screen" width="1" height="1" role="img" aria-label="The guest's screen"></canvas></div>
  <p class="note" id="info"></p>
</div>
</div>
<script nonce="${nonce}">
${media.read('screen.js')}
</script></body></html>`;
}

module.exports = { render };

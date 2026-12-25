'use strict';
// Writes the "VP Studio" menu of lib/menu.js into package.json (submenus and
// the vpStudio.menu* menus), in the one-entry-a-line form the file uses.
//   node dev/menus.js          rewrite package.json
//   node dev/menus.js --check  exit 1 when package.json differs
const fs = require('fs');
const path = require('path');
const menu = require('../lib/menu');

const file = path.join(__dirname, '..', 'package.json');
const text = fs.readFileSync(file, 'utf8');
const one = (o) => '{ ' + Object.entries(o).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ') + ' }';
const k = menu.contributions();

const sub = `    "submenus": [\n${k.submenus.map((s) => '      ' + one(s)).join(',\n')}\n    ],\n`;
const menus = Object.entries(k.menus).map(([id, items]) => `      ${JSON.stringify(id)}: [\n${items.map((i) => '        ' + one(i)).join(',\n')}\n      ],\n`).join('');

const cut = (t, from, to, put) => {
  const a = t.indexOf(from);
  const b = t.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`package.json: cannot find ${JSON.stringify(from)} … ${JSON.stringify(to)}`);
  return t.slice(0, a) + put + t.slice(b);
};
let out = cut(text, '    "submenus": [', '    "configurationDefaults"', sub);
out = cut(out, '      "vpStudio.menu": [', '      "editor/title": [', menus);
JSON.parse(out);
if (process.argv.includes('--check')) {
  if (out !== text) { console.error('package.json does not have the menu of lib/menu.js: run node dev/menus.js'); process.exit(1); }
} else if (out !== text) {
  fs.writeFileSync(file, out);
  console.log('package.json: menu rewritten');
}

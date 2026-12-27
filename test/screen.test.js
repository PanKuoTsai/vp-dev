'use strict';
// The virtual screen: the platform's "screen", the pixels, the PNG, the device tree node.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test, testAsync } = require('./harness');
const { catalog } = require('./helpers');
const screen = require('../lib/sim/screen');
const core = require('../lib/platform/core');
const devicetree = require('../lib/generate/devicetree');
const screenview = require('../lib/webview/screenview');

const ubuntu = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'ubuntu-aarch64.platform.json'), 'utf8'));

test('screen: what the platform says, and what is wrong with it', () => {
  const s = screen.screenOf({ screen: { address: '0xbf000000', width: 800, height: 600 } });
  assert.deepStrictEqual([s.address, s.format, s.bytes, s.stride, s.size, s.bus], [0xbf000000n, 'x8r8g8b8', 4, 3200, 1920000, 0]);
  assert.strictEqual(screen.screenOf({}), null);
  assert.throws(() => screen.screenOf({ screen: { address: 0, width: 800 } }), /screen.height is missing/);
  assert.throws(() => screen.screenOf({ screen: { address: 0, width: 800, height: 600, format: 'yuv' } }), /is not one of/);
  assert.throws(() => screen.screenOf({ screen: { address: 0, width: 800, height: 600, stride: 100 } }), /stride must be at least 3200/);
  const doc = ubuntu();
  doc.screen = { address: '0xbf000000', width: 800, height: 600 };
  assert.deepStrictEqual(core.analyze(doc, { catalog }).problems.filter((p) => /screen/.test(p.message)), []);
  doc.screen.address = '0xfff000000000';
  assert.ok(/is not inside one region/.test(core.analyze(doc, { catalog }).problems.map((p) => p.message).join(' ')));
  doc.screen.bus = 3;
  assert.ok(/screen.bus 3: the platform has 1 router/.test(core.analyze(doc, { catalog }).problems.map((p) => p.message).join(' ')));
});

testAsync('screen: a frame read in chunks, every format to RGB, a PNG that reads back, two screenshots compared', async () => {
  const s = screen.screenOf({ screen: { address: '0x1000', width: 3, height: 2, format: 'r5g6b5', stride: 8 } });
  const mem = Buffer.alloc(s.size);
  mem.writeUInt16LE(0xf800, 0); mem.writeUInt16LE(0x07e0, 2); mem.writeUInt16LE(0x001f, 4);   // red, green, blue
  mem.writeUInt16LE(0xffff, 8);                                                                // white, then black
  const asked = [];
  const got = await screen.grab(s, async (method, p) => { asked.push([method, p.address, p.size, p.bus]); return { data: mem.subarray(0, p.size).toString('hex') }; });
  assert.deepStrictEqual(asked, [['mem.read', '0x1000', 16, 0]]);
  const rgba = screen.toRgba(s, got);
  assert.deepStrictEqual([...rgba], [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
  const px = (format, bytes) => [...screen.toRgba(screen.screenOf({ screen: { address: 0, width: 1, height: 1, format } }), Buffer.from(bytes))].slice(0, 3);
  assert.deepStrictEqual(px('x8r8g8b8', [0x33, 0x22, 0x11, 0]), [0x11, 0x22, 0x33]);
  assert.deepStrictEqual(px('a8b8g8r8', [0x11, 0x22, 0x33, 0xff]), [0x11, 0x22, 0x33]);
  assert.deepStrictEqual(px('r8g8b8', [0x33, 0x22, 0x11]), [0x11, 0x22, 0x33]);
  assert.strictEqual(screen.reads(screen.screenOf({ screen: { address: 0, width: 800, height: 600 } })).length, Math.ceil(1920000 / 4096));
  const file = screen.png(rgba, 3, 2);
  const back = screen.readPng(file);
  assert.deepStrictEqual([back.width, back.height, [...back.rgb.subarray(0, 6)]], [3, 2, [255, 0, 0, 0, 255, 0]]);
  assert.deepStrictEqual(screen.compare(file, file), { same: true, pixels: 0, share: 0, first: null });
  rgba[20] = 9;
  const d = screen.compare(file, screen.png(rgba, 3, 2));
  assert.deepStrictEqual([d.same, d.pixels, d.first], [false, 1, { x: 2, y: 1 }]);
  assert.strictEqual(screen.compare(file, screen.png(rgba, 3, 2), 16).same, true);
});

test('screen: the device tree gets a simple-framebuffer and reserves its memory; the page has no inline style', () => {
  const doc = ubuntu();
  doc.screen = { address: '0xbf000000', width: 800, height: 600, format: 'r5g6b5' };
  const { dts } = devicetree.generate(doc, { topDir: '/x', fileSize: () => 1000 });
  assert.ok(/reserved-memory \{[\s\S]*framebuffer@bf000000 \{[\s\S]*no-map;/.test(dts), dts.slice(-900));
  assert.ok(/vp_screen: framebuffer@bf000000 \{\s*compatible = "simple-framebuffer";\s*reg = <0x0 0xbf000000 0x0 0xea600>;\s*width = <800>;\s*height = <600>;\s*stride = <1600>;\s*format = "r5g6b5";/.test(dts.replace(/0x00000000/g, '0x0').replace(/<0x320>/, '<800>').replace(/<0x258>/, '<600>').replace(/<0x640>/, '<1600>').replace(/0x000ea600/, '0xea600')), dts.slice(-700));
  assert.ok(!/framebuffer/.test(devicetree.generate(ubuntu(), { topDir: '/x', fileSize: () => 1000 }).dts));
  const html = screenview.render('n', 'src', 'Virtual Screen: p');
  assert.ok(!/ style="/.test(html) && /<canvas id="screen"/.test(html));
  for (const m of html.matchAll(/<script nonce="n">([\s\S]*?)<\/script>/g)) new Function(m[1]); // it compiles
});

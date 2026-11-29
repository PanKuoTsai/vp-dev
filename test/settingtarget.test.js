'use strict';
// Run with: node test/run.js settingtarget
const { test } = require('./harness');
const assert = require('assert');
const { settingTarget } = require('../lib/setup/settingtarget');

test('setting target: never a level VS Code cannot write', () => {
  // A window with no folder: only the user settings.
  assert.strictEqual(settingTarget(undefined, { hasWorkspace: false }), 'global');
  assert.strictEqual(settingTarget({ workspaceValue: 'x' }, { hasWorkspace: false }), 'global');
  // A folder value without a resource (multi-root): the workspace, not the folder.
  assert.strictEqual(settingTarget({ workspaceFolderValue: 'x' }, { hasWorkspace: true }), 'workspace');
  assert.strictEqual(settingTarget({ workspaceFolderValue: 'x' }, { hasWorkspace: true, hasResource: true }), 'folder');
});

test('setting target: where the value is set already, else the preferred level', () => {
  assert.strictEqual(settingTarget({ workspaceValue: 'x', globalValue: 'y' }, { hasWorkspace: true }), 'workspace');
  assert.strictEqual(settingTarget({ globalValue: 'y' }, { hasWorkspace: true }), 'global');
  assert.strictEqual(settingTarget({}, { hasWorkspace: true }), 'workspace');
  assert.strictEqual(settingTarget({}, { hasWorkspace: true, prefer: 'global' }), 'global');
});

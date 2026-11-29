'use strict';
// Where to write a setting so VS Code takes it: "workspace" needs a workspace
// (a window with no folder has none) and "folder" a resource (a workspace
// folder target without one throws in a multi-root workspace). No vscode here:
// the caller maps the answer to vscode.ConfigurationTarget.

/**
 * 'global', 'workspace' or 'folder' for a setting.
 * info: the setting's inspect() result (or undefined); hasWorkspace: a folder or
 * workspace is open; hasResource: the configuration was read for a resource;
 * prefer: where to write a setting nobody set yet ('workspace' or 'global').
 * A level that already has a value is written again, as that value would win.
 * @param {{workspaceFolderValue?: any, workspaceValue?: any, globalValue?: any}|undefined} info
 * @param {{hasWorkspace: boolean, hasResource?: boolean, prefer?: 'workspace'|'global'}} where
 * @returns {'global'|'workspace'|'folder'}
 */
function settingTarget(info, { hasWorkspace, hasResource = false, prefer = 'workspace' }) {
  const i = info || {};
  if (hasWorkspace && hasResource && i.workspaceFolderValue !== undefined) return 'folder';
  if (hasWorkspace && (i.workspaceValue !== undefined || i.workspaceFolderValue !== undefined)) return 'workspace';
  if (i.globalValue !== undefined) return 'global';
  return hasWorkspace && prefer === 'workspace' ? 'workspace' : 'global';
}

module.exports = { settingTarget };

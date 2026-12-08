const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('whaleDesktop', {
  getInit: () => ipcRenderer.invoke('get-init'),
  getSnapshot: () => ipcRenderer.invoke('get-snapshot'),
  getBounds: () => ipcRenderer.invoke('get-bounds'),
  setIgnoreMouse: (ignore) => ipcRenderer.send('set-ignore-mouse', Boolean(ignore)),
  moveWindow: (x, y) => ipcRenderer.send('move-window', { x, y }),
  finishDrag: (x, y) => ipcRenderer.send('finish-drag', { x, y }),
  openContextMenu: () => ipcRenderer.send('open-context-menu'),
  calibrateWeekly: (args) => ipcRenderer.invoke('calibrate-weekly', args),
  onSnapshot: (cb) => ipcRenderer.on('snapshot', (_e, snap) => cb(snap)),
  onTurnEndPop: (cb) => ipcRenderer.on('turn-end-pop', (_e, tm) => cb(tm)),
  onOpenCalibrate: (cb) => ipcRenderer.on('open-calibrate', () => cb()),
  quit: () => ipcRenderer.send('quit-app'),
});

// SPDX-License-Identifier: MPL-2.0
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('firstSendHost', {
  invoke: (method, input) => ipcRenderer.invoke('first-send:invoke', method, input),
  onEvent: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('first-send:event', listener)
    return () => ipcRenderer.removeListener('first-send:event', listener)
  },
})

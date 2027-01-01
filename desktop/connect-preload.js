// Bridge for the "where is your dashboard?" window only. The dashboard itself
// gets preload.js, which has no way to send messages to the app.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld(
  'connect',
  Object.freeze({
    state: () => ipcRenderer.invoke('connect:state'),
    useThisComputer: () => ipcRenderer.invoke('connect:here'),
    useAddress: (address) => ipcRenderer.invoke('connect:address', String(address)),
  })
);

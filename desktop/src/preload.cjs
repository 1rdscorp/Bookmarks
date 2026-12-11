// The only things the page can ask the desktop app to do.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bookmarksDesktop', {
  /** Show the folder picker; resolves to the chosen path or null. */
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  /** Open the shared sync folder in File Explorer. */
  openFolder: () => ipcRenderer.invoke('open-sync-folder'),
});

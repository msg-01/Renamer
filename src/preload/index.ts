import { contextBridge, ipcRenderer } from 'electron'
import type { RenamerApi } from '../shared/types'

/**
 * The only API the renderer can see. Nothing from Node or Electron leaks
 * through: contextIsolation is on and nodeIntegration is off in main.
 */
const api: RenamerApi = {
  getAppVersion: () => ipcRenderer.invoke('app:getVersion')
}

contextBridge.exposeInMainWorld('renamer', api)

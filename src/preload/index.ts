import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  ApplyProgress,
  ApplyRequest,
  InferPreviewRequest,
  InferRequest,
  RenamerApi,
  RevertRequest,
  ScanRequest,
  SmartRuleRequest,
  TargetCheckRequest,
} from '../shared/types';
import type { AppSettings } from '../shared/settings';

/**
 * The only API the renderer can see. Nothing from Node or Electron leaks
 * through: contextIsolation is on and nodeIntegration is off in main.
 */
const api: RenamerApi = {
  getAppVersion: () => ipcRenderer.invoke('app:getVersion'),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  scan: (request: ScanRequest) => ipcRenderer.invoke('fs:scan', request),
  cancelScan: (scanId: number) => ipcRenderer.send('scan:cancel', scanId),
  generateRule: (request: SmartRuleRequest) => ipcRenderer.invoke('rule:generate', request),
  generateRuleFromExamples: (examples: SmartRuleRequest[]) =>
    ipcRenderer.invoke('rule:generateFromExamples', examples),
  inferRule: (request: InferRequest) => ipcRenderer.invoke('rule:infer', request),
  previewInference: (request: InferPreviewRequest) =>
    ipcRenderer.invoke('rule:previewInference', request),
  apply: (request: ApplyRequest) => ipcRenderer.invoke('fs:apply', request),
  checkTargets: (request: TargetCheckRequest) =>
    ipcRenderer.invoke('fs:checkTargets', request),
  onApplyProgress: (handler: (progress: ApplyProgress) => void) => {
    const listener = (_event: unknown, progress: ApplyProgress) => handler(progress);
    ipcRenderer.on('fs:applyProgress', listener);
    return () => {
      ipcRenderer.removeListener('fs:applyProgress', listener);
    };
  },
  listRuns: (rootPath: string) => ipcRenderer.invoke('fs:listRuns', rootPath),
  previewRevert: (request: RevertRequest) => ipcRenderer.invoke('fs:previewRevert', request),
  revert: (request: RevertRequest) => ipcRenderer.invoke('fs:revert', request),
  revealPath: (targetPath: string) => ipcRenderer.invoke('shell:reveal', targetPath),
  // Feature 66: webUtils only exists in the preload, so the File object
  // crosses the bridge and the path comes back as a plain string.
  pathForFile: (file: File) => webUtils.getPathForFile(file),
  isFolder: (targetPath: string) => ipcRenderer.invoke('fs:isFolder', targetPath),
  loadSettings: () => ipcRenderer.invoke('settings:load'),
  saveSettings: (settings: AppSettings) => ipcRenderer.invoke('settings:save', settings),
};

contextBridge.exposeInMainWorld('renamer', api);

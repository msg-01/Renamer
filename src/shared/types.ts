/**
 * Contract shared between the Electron main process and the renderer.
 *
 * The renderer may ONLY call methods listed here. All filesystem work belongs
 * in the main process (see src/main/index.ts) and is reached through this
 * narrow, typed bridge exposed by src/preload/index.ts.
 */
export interface RenamerApi {
  /** Returns the application version reported by Electron. */
  getAppVersion(): Promise<string>
}

declare global {
  interface Window {
    /** Secure bridge to main-process capabilities. */
    renamer: RenamerApi
  }
}

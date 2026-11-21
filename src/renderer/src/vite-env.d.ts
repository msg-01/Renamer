/// <reference types="vite/client" />

import type { RenamerApi } from '../../shared/types';

declare global {
  interface Window {
    /** Exposed by src/preload/index.ts through contextBridge. */
    renamer: RenamerApi;
  }
}

export {};
